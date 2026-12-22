import { FitnessDb } from "../db/client.ts";
import type { CoverageGroup, LoadBasis, WorkoutLogKind } from "../db/enums.ts";
import type {
  EquipmentRecord,
  MovementHistoryRecord,
  ProgressionStateRecord
} from "../db/schema.ts";
import { availableLoads, nextLoad } from "../equipment/loads.ts";
import { getEffectiveParameters } from "../parameters/engine.ts";

export interface CatalogSetEntry {
  set_number: number;
  set_type: "warmup" | "working" | "backoff";
  load: number;
  reps: number;
  rpe: number | null;
  completed: boolean;
  pain_flag: boolean;
  pain_rating?: number | null;
}

export interface PrescribedSummary {
  load: number;
  rep_min: number;
  rep_max: number;
  rpe_target: number;
}

export interface UserOverrideSummary {
  load_changed: boolean;
  reps_changed: boolean;
  rpe_changed?: boolean;
  substituted_for: string | null;
}

/**
 * Normalizes a movement name to its canonical movement_key (§2.5):
 * lower-cased, trimmed, punctuation removed, whitespace collapsed to single spaces.
 */
export function normalizeMovementKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

/**
 * Computes top working/backoff load from completed sets (falls back to max load across
 * completed sets if no working sets exist, or 0 if none completed).
 */
export function computeTopLoad(sets: readonly CatalogSetEntry[]): number {
  const completed = sets.filter((s) => s.completed);
  if (completed.length === 0) {
    return 0;
  }
  const working = completed.filter((s) => s.set_type !== "warmup");
  const pool = working.length > 0 ? working : completed;
  return pool.reduce((max, s) => (s.load > max ? s.load : max), 0);
}

/**
 * Rounds a target load down to the next lower available load option when the user
 * entered load_options_lb for matching equipment (mirrors V14 normalization).
 */
export function roundDownToAvailableLoad(
  targetLoad: number,
  availableLoads?: readonly number[] | null
): number {
  if (!availableLoads || availableLoads.length === 0) {
    return Math.round(targetLoad * 2) / 2; // clean 0.5 lb increment when unspecified
  }
  const sorted = [...availableLoads].filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  if (sorted.length === 0) {
    return Math.round(targetLoad * 2) / 2;
  }
  let best = sorted[0]!;
  for (const option of sorted) {
    if (option <= targetLoad + 1e-9) {
      best = option;
    } else {
      break;
    }
  }
  return best;
}

/** The active equipment records a movement uses. */
export function matchOwnedEquipment(
  equipmentUsed: readonly string[],
  ownedEquipment: readonly EquipmentRecord[]
): EquipmentRecord[] {
  const used = new Set(equipmentUsed.map((e) => normalizeMovementKey(e)));
  return ownedEquipment.filter((e) => e.removed_at === null && used.has(normalizeMovementKey(e.name)));
}

/**
 * Loads a movement can be set to with the user's equipment, or null when unknown.
 * Barbell lifts return bar-plus-plates totals, never single plate sizes.
 */
export function getAvailableLoadsForEquipment(
  equipmentUsed: readonly string[],
  ownedEquipment: readonly EquipmentRecord[],
  loadBasis: LoadBasis = "total"
): number[] | null {
  const active = ownedEquipment.filter((e) => e.removed_at === null);
  return availableLoads(matchOwnedEquipment(equipmentUsed, active), loadBasis, active)?.options ?? null;
}

export interface RecordMovementHistoryInput {
  movement_name: string;
  date: string;
  log_id: number;
  log_kind: WorkoutLogKind;
  equipment_used: string[];
  load_basis: LoadBasis;
  sets: CatalogSetEntry[];
  prescribed: PrescribedSummary | null;
  user_override: UserOverrideSummary | null;
  too_easy: boolean;
  skipped: boolean;
  pain_flag_area: string | null;
  pain_rating: number | null;
  primary_groups?: CoverageGroup[];
  secondary_groups?: CoverageGroup[];
  movement_pattern?: string | null;
}

/**
 * Writes or updates a movement_history catalog record for a (log_id, movement_key) pair
 * and recomputes progression_state for that movement using live parameters (§2.5, §3.5).
 */
export async function upsertMovementHistoryAndProgression(
  db: FitnessDb,
  input: RecordMovementHistoryInput
): Promise<{ history: MovementHistoryRecord; progression: ProgressionStateRecord | null }> {
  const movement_key = normalizeMovementKey(input.movement_name);
  const top_load = computeTopLoad(input.sets);

  const existingForKey = await db.getByIndex("movement_history", "movement_key", movement_key);
  const existingForLog = existingForKey.find((r) => r.log_id === input.log_id);

  const record: MovementHistoryRecord = {
    ...(existingForLog?.id !== undefined ? { id: existingForLog.id } : {}),
    movement_key,
    movement_name: input.movement_name.trim(),
    date: input.date,
    log_id: input.log_id,
    log_kind: input.log_kind,
    equipment_used: input.equipment_used,
    load_basis: input.load_basis,
    sets: input.sets,
    top_load,
    prescribed: input.prescribed ? { ...input.prescribed } : null,
    user_override: input.user_override ? { ...input.user_override } : null,
    too_easy: input.too_easy,
    skipped: input.skipped,
    pain_flag_area: input.pain_flag_area,
    pain_rating: input.pain_rating,
    ...(input.primary_groups && input.primary_groups.length > 0
      ? {
          primary_groups: input.primary_groups,
          secondary_groups: input.secondary_groups ?? [],
          movement_pattern: input.movement_pattern ?? null
        }
      : {})
  };

  const id = await db.put("movement_history", record);
  record.id = Number(id);

  const progression = await recomputeProgressionForMovement(db, movement_key);
  return { history: record, progression };
}

/**
 * Recomputes progression_state for a single movement_key from its full movement_history
 * using the live load_step_pct and load_step_sessions_at_top parameters (§3.5, §4.2).
 */
export async function recomputeProgressionForMovement(
  db: FitnessDb,
  movementKey: string
): Promise<ProgressionStateRecord | null> {
  const [entries, params, equipment] = await Promise.all([
    db.getByIndex("movement_history", "movement_key", movementKey),
    getEffectiveParameters(db),
    db.getAll("equipment")
  ]);

  const completedEntries = entries
    .filter((e) => !e.skipped && Array.isArray(e.sets) && e.sets.some((s) => (s as CatalogSetEntry).completed))
    .sort((a, b) => {
      if (a.date !== b.date) return a.date.localeCompare(b.date);
      return (a.id ?? 0) - (b.id ?? 0);
    });

  if (completedEntries.length === 0) {
    await db.delete("progression_state", movementKey);
    return null;
  }

  const paramMap = new Map(params.map((p) => [p.definition.key, p]));
  const loadStepPct = paramMap.get("load_step_pct")?.value ?? 5;
  const sessionsAtTopRequired = paramMap.get("load_step_sessions_at_top")?.value ?? 2;

  let consecutiveSuccesses = 0;
  let consecutiveMisses = 0;
  let tooEasyCount = 0;

  for (const entry of completedEntries) {
    const sets = (entry.sets as CatalogSetEntry[]).filter(
      (s) => s.completed && s.set_type !== "warmup"
    );
    const prescribed = entry.prescribed as PrescribedSummary | null;

    if (entry.too_easy) {
      tooEasyCount += 1;
    }

    if (entry.log_kind === "calibration") {
      // Calibration seeds starting loads; progression defaults apply from the first real session (§4.2)
      consecutiveSuccesses = 0;
      consecutiveMisses = 0;
      continue;
    }

    if (prescribed && sets.length > 0) {
      const hitTop = sets.every((s) => s.reps >= prescribed.rep_max);
      const missedBottom = sets.some((s) => s.reps < prescribed.rep_min);
      if (hitTop) {
        consecutiveSuccesses += 1;
        consecutiveMisses = 0;
      } else if (missedBottom) {
        consecutiveMisses += 1;
        consecutiveSuccesses = 0;
      } else {
        consecutiveSuccesses = 0;
        consecutiveMisses = 0;
      }
    }
  }

  const latest = completedEntries[completedEntries.length - 1]!;
  const latestWorkingSets = (latest.sets as CatalogSetEntry[]).filter(
    (s) => s.completed && s.set_type !== "warmup"
  );
  const lastRepsBySet = (
    latestWorkingSets.length > 0
      ? latestWorkingSets
      : (latest.sets as CatalogSetEntry[]).filter((s) => s.completed)
  ).map((s) => s.reps);

  const eligibleForIncrease =
    latest.load_basis !== "bodyweight" &&
    latest.top_load > 0 &&
    consecutiveSuccesses >= sessionsAtTopRequired;

  let nextSuggestedLoad: number | null = latest.top_load;
  if (latest.load_basis === "bodyweight") {
    nextSuggestedLoad = 0;
  } else if (eligibleForIncrease) {
    // A 5% step smaller than the equipment's own increment moves to the next loadable weight.
    const active = equipment.filter((e) => e.removed_at === null);
    nextSuggestedLoad = nextLoad(
      latest.top_load,
      loadStepPct,
      matchOwnedEquipment(latest.equipment_used, active),
      latest.load_basis,
      active
    );
  }

  const state: ProgressionStateRecord = {
    movement_key: movementKey,
    last_load: latest.top_load,
    load_basis: latest.load_basis,
    last_reps_by_set: lastRepsBySet,
    consecutive_successes: consecutiveSuccesses,
    consecutive_misses: consecutiveMisses,
    too_easy_count: tooEasyCount,
    next_suggested_load: nextSuggestedLoad
  };

  await db.put("progression_state", state);
  return state;
}

/**
 * Returns the most recent completed movement_history entry for a movement_key
 * (used for "Last time" hints during live workout logging, §4.5).
 */
export async function getLastMovementRecord(
  db: FitnessDb,
  movementKey: string
): Promise<MovementHistoryRecord | null> {
  const entries = await db.getByIndex("movement_history", "movement_key", movementKey);
  const completed = entries
    .filter((e) => !e.skipped && Array.isArray(e.sets) && e.sets.some((s) => (s as CatalogSetEntry).completed))
    .sort((a, b) => {
      if (a.date !== b.date) return b.date.localeCompare(a.date);
      return (b.id ?? 0) - (a.id ?? 0);
    });
  return completed[0] ?? null;
}

/**
 * Computes the app-side Composite Strength Score (§2.6, §3.10, §4.3):
 * For each movement in movement_history with >= 2 completed inputs (and positive first_top_load),
 * computes (latest_top_load - first_top_load) / first_top_load * 100 and averages across
 * all qualifying movements. Returns null only when zero movements have >= 2 qualifying inputs.
 */
export async function computeCompositeStrengthScore(
  db: FitnessDb
): Promise<{ scorePct: number | null; qualifyingMovements: number }> {
  const all = await db.getAll("movement_history");
  const byKey = new Map<string, MovementHistoryRecord[]>();

  for (const row of all) {
    if (row.skipped) continue;
    const hasCompleted =
      Array.isArray(row.sets) && row.sets.some((s) => (s as CatalogSetEntry).completed);
    if (!hasCompleted || row.top_load <= 0) continue;

    const list = byKey.get(row.movement_key) ?? [];
    list.push(row);
    byKey.set(row.movement_key, list);
  }

  const pctChanges: number[] = [];
  for (const rows of byKey.values()) {
    if (rows.length < 2) continue;
    rows.sort((a, b) => {
      if (a.date !== b.date) return a.date.localeCompare(b.date);
      return (a.id ?? 0) - (b.id ?? 0);
    });
    const first = rows[0]!.top_load;
    const latest = rows[rows.length - 1]!.top_load;
    if (first > 0) {
      pctChanges.push(((latest - first) / first) * 100);
    }
  }

  if (pctChanges.length === 0) {
    return { scorePct: null, qualifyingMovements: 0 };
  }

  const mean = pctChanges.reduce((sum, v) => sum + v, 0) / pctChanges.length;
  return {
    scorePct: Math.round(mean * 10) / 10,
    qualifyingMovements: pctChanges.length
  };
}
