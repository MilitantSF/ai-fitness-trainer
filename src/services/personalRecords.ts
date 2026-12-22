/**
 * CL-62: Personal Records (PR Log).
 *
 * Records are DERIVED on every read from the logged workout stores
 * (workout_logs, logged_movements, logged_sets, logged_cardio). There is no
 * separate PR store and no IndexedDB schema change, so the PR Log always stays
 * in sync with live logging, History edits, and backup/restore.
 *
 * Field names follow src/db/schema.ts:
 *   logged_sets: set_type ("warmup" | "working" | "backoff"), reps, load,
 *                load_basis ("per_hand" | "total" | "bodyweight"), completed
 *   logged_movements: movement_key, movement_name, skipped
 *   workout_logs: date, state, started_at
 *   logged_cardio: equipment_name, kind ("dedicated" | "warmup"), minutes, effort
 * The schema has no per-set duration, so any set with 0 reps is ignored.
 */
import { FitnessDb } from "../db/client.ts";
import { normalizeMovementKey } from "../catalog/catalog.ts";
import type { CoverageGroup } from "../db/enums.ts";
import type {
  LoggedCardioRecord,
  LoggedMovementRecord,
  LoggedSetRecord,
  WorkoutLogRecord
} from "../db/schema.ts";
import { isMobilityMovement, isStretchOnlyPlan } from "../plans/movementMeta.ts";
import type { PlannedExercise, WorkoutPlanPayload } from "../plans/types.ts";

export type PrCategory = "upper" | "lower" | "core" | "cardio";
export const PR_CATEGORIES: readonly PrCategory[] = ["upper", "lower", "core", "cardio"];
type ResistanceCategory = Exclude<PrCategory, "cardio">;

export interface PrSourceData {
  logs: readonly WorkoutLogRecord[];
  movements: readonly LoggedMovementRecord[];
  sets: readonly LoggedSetRecord[];
  cardio: readonly LoggedCardioRecord[];
  /** movement_key -> primary muscle groups from stored plans (when known). */
  groupsByMovementKey?: ReadonlyMap<string, readonly CoverageGroup[]>;
}

export interface WeightedMark {
  load: number;
  reps: number;
  date: string;
}

export interface EstOneRepMaxMark {
  value: number;
  load: number;
  reps: number;
  date: string;
}

export interface VolumeMark {
  volume: number;
  load: number;
  reps: number;
  date: string;
}

export interface RepsMark {
  reps: number;
  date: string;
}

export interface PrMilestone {
  date: string;
  label: string;
}

export interface ResistanceRecord {
  kind: "resistance";
  key: string;
  exercise: string;
  category: ResistanceCategory;
  mode: "weighted" | "bodyweight";
  heaviest: WeightedMark | null;
  estOneRepMax: EstOneRepMaxMark | null;
  bestVolume: VolumeMark | null;
  maxReps: RepsMark | null;
  /** True when a weighted movement has no set of 1-12 reps (Epley not applicable). */
  estOneRepMaxUnavailable: boolean;
  /** Up to 3 most recent PR milestones, newest first. */
  milestones: PrMilestone[];
  lastTrainedDate: string;
  headline: string;
}

export interface CardioRecord {
  kind: "cardio";
  key: string;
  exercise: string;
  category: "cardio";
  bestMinutes: { minutes: number; date: string } | null;
  sessions: number;
  lastTrainedDate: string;
  headline: string;
}

export type PersonalRecord = ResistanceRecord | CardioRecord;

export interface PriorBaseline {
  /** At least one eligible prior-session set exists for this mode. */
  established: boolean;
  mode: "weighted" | "bodyweight";
  maxLoad: number;
  maxEstOneRepMax: number | null;
  maxVolume: number;
  maxReps: number;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function normalizeText(value: string): string {
  return String(value ?? "")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function formatLoad(n: number): string {
  return String(round1(n));
}

/** Epley estimated 1RM, only for 1-12 reps. */
export function estimateOneRepMax(load: number, reps: number): number | null {
  if (!(load > 0) || !Number.isFinite(reps) || reps < 1 || reps > 12) return null;
  if (reps === 1) return round1(load);
  return Math.round(load * (1 + reps / 30));
}

const GROUP_CATEGORY: Record<CoverageGroup, ResistanceCategory> = {
  chest: "upper",
  upper_back_lats: "upper",
  shoulders: "upper",
  biceps: "upper",
  triceps: "upper",
  quads: "lower",
  hamstrings: "lower",
  glutes: "lower",
  calves: "lower",
  core: "core"
};

const CORE_PATTERNS: readonly RegExp[] = [
  /\bcore\b/,
  /\babs?\b/,
  /\babdominals?\b/,
  /\bplanks?\b/,
  /\bcrunch/,
  /\bpallof\b/,
  /\bhanging (leg|knee) (raises?|lifts?)\b/,
  /\bleg raises?\b/,
  /\bknee raises?\b/,
  /\bab wheel\b/,
  /\broll ?outs?\b/,
  /\bdead ?bugs?\b/,
  /\bbird ?dogs?\b/,
  /\bcarr(y|ies)\b/,
  /\bfarmers? walks?\b/,
  /\bsit ?ups?\b/,
  /\brussian twists?\b/,
  /\bwood ?chops?\b/,
  /\bhollow\b/,
  /\btoe touch/,
  /\bv ?ups?\b/,
  /\bmountain climbers?\b/,
  /\bside bends?\b/,
  /\bdragon flags?\b/,
  /\bl ?sits?\b/
];

const LOWER_PATTERNS: readonly RegExp[] = [
  /\bquads?\b/,
  /\bhamstrings?\b/,
  /\bglutes?\b/,
  /\bcalf\b/,
  /\bcalves\b/,
  /\bsquats?\b/,
  /\bdeadlifts?\b/,
  /\brdls?\b/,
  /\bromanian\b/,
  /\blunges?\b/,
  /\bleg press\b/,
  /\bleg extensions?\b/,
  /\bleg curls?\b/,
  /\bhip thrusts?\b/,
  /\bhip hinges?\b/,
  /\bhip abductions?\b/,
  /\bhip adductions?\b/,
  /\bstep ?ups?\b/,
  /\bgood mornings?\b/,
  /\blegs?\b/,
  /\bbridges?\b/,
  /\bthrusters?\b/,
  /\bbox jumps?\b/,
  /\bhacks?\b/,
  /\bbulgarian\b/,
  /\bswings?\b/,
  /\bhyperextensions?\b/,
  /\bback extensions?\b/,
  /\bnordic\b/
];

const UPPER_PATTERNS: readonly RegExp[] = [
  /\bchest\b/,
  /\bback\b/,
  /\blats?\b/,
  /\bshoulders?\b/,
  /\bdelts?\b/,
  /\bbiceps?\b/,
  /\btriceps?\b/,
  /\bbench\b/,
  /\bpress(es)?\b/,
  /\brows?\b/,
  /\bpull ?ups?\b/,
  /\bchin ?ups?\b/,
  /\bpull ?downs?\b/,
  /\bcurls?\b/,
  /\bextensions?\b/,
  /\bfly(e?s)?\b/,
  /\braises?\b/,
  /\bdips?\b/,
  /\bpush ?ups?\b/,
  /\bface pulls?\b/,
  /\bshrugs?\b/,
  /\bpullover\b/,
  /\bskull ?crushers?\b/,
  /\bpush ?downs?\b/,
  /\barms?\b/
];

/** Keyword fallback when no stored muscle-group metadata exists. */
export function categorizeByName(movementNameOrKey: string): ResistanceCategory {
  const text = normalizeText(movementNameOrKey);
  if (CORE_PATTERNS.some((re) => re.test(text))) return "core";
  if (LOWER_PATTERNS.some((re) => re.test(text))) return "lower";
  if (UPPER_PATTERNS.some((re) => re.test(text))) return "upper";
  return "upper";
}

export function categorizeMovement(
  movementName: string,
  movementKey: string,
  groupsByMovementKey?: ReadonlyMap<string, readonly CoverageGroup[]>
): ResistanceCategory {
  const groups =
    groupsByMovementKey?.get(movementKey) ?? groupsByMovementKey?.get(normalizeMovementKey(movementName));
  if (groups && groups.length > 0) {
    const first = groups.find((g) => g in GROUP_CATEGORY);
    // Stored metadata wins, except when the name is clearly a core movement that a
    // fallback plan tagged loosely.
    if (first) return GROUP_CATEGORY[first];
  }
  return categorizeByName(movementName + " " + movementKey);
}

/** Eligible working set for PR purposes. */
export function isPrEligibleSet(set: LoggedSetRecord, movementSkipped: boolean): boolean {
  if (movementSkipped) return false;
  if (set.set_type === "warmup") return false;
  if (!set.completed) return false;
  if (!(Number(set.reps) > 0)) return false;
  return true;
}

function isWeightedSet(set: LoggedSetRecord): boolean {
  return set.load_basis !== "bodyweight" && Number(set.load) > 0;
}

interface SessionRef {
  logId: number;
  date: string;
  startedAt: string;
}

/** Chronological order of sessions: date, then started_at, then id. */
function compareSessions(a: SessionRef, b: SessionRef): number {
  if (a.date !== b.date) return a.date.localeCompare(b.date);
  if (a.startedAt !== b.startedAt) return a.startedAt.localeCompare(b.startedAt);
  return a.logId - b.logId;
}

function sessionRef(log: WorkoutLogRecord): SessionRef {
  return { logId: log.id ?? -1, date: log.date, startedAt: log.started_at ?? "" };
}

interface EligibleEntry {
  session: SessionRef;
  movementKey: string;
  movementName: string;
  set: LoggedSetRecord;
}

/**
 * Collects eligible resistance sets. In-progress logs are excluded from the
 * PR Log itself unless includeInProgress is set (badge checks on the live workout).
 */
function collect(data: PrSourceData, includeInProgress: boolean): EligibleEntry[] {
  const logsById = new Map<number, WorkoutLogRecord>();
  for (const l of data.logs) if (l.id !== undefined) logsById.set(l.id, l);
  const setsByMov = new Map<number, LoggedSetRecord[]>();
  for (const s of data.sets) {
    const list = setsByMov.get(s.logged_movement_id) ?? [];
    list.push(s);
    setsByMov.set(s.logged_movement_id, list);
  }
  const entries: EligibleEntry[] = [];
  for (const m of data.movements) {
    if (m.id === undefined) continue;
    const log = logsById.get(m.log_id);
    if (!log) continue;
    if (!includeInProgress && log.state === "in_progress") continue;
    // Stretching and mobility work has no records to beat.
    if (log.counts_as_training === false || isMobilityMovement(m.movement_name, m.movement_pattern)) continue;
    const key = m.movement_key || normalizeMovementKey(m.movement_name);
    for (const s of setsByMov.get(m.id) ?? []) {
      if (!isPrEligibleSet(s, m.skipped)) continue;
      entries.push({ session: sessionRef(log), movementKey: key, movementName: m.movement_name, set: s });
    }
  }
  return entries;
}

// ---------------------------------------------------------------------------
// Baselines & PR detection
// ---------------------------------------------------------------------------

function baselineFrom(sets: readonly LoggedSetRecord[], mode: "weighted" | "bodyweight"): PriorBaseline {
  const b: PriorBaseline = {
    established: false,
    mode,
    maxLoad: 0,
    maxEstOneRepMax: null,
    maxVolume: 0,
    maxReps: 0
  };
  for (const s of sets) {
    b.established = true;
    if (mode === "weighted") {
      b.maxLoad = Math.max(b.maxLoad, s.load);
      b.maxVolume = Math.max(b.maxVolume, s.load * s.reps);
      const e = estimateOneRepMax(s.load, s.reps);
      if (e !== null) b.maxEstOneRepMax = b.maxEstOneRepMax === null ? e : Math.max(b.maxEstOneRepMax, e);
    } else {
      b.maxReps = Math.max(b.maxReps, s.reps);
    }
  }
  return b;
}

/**
 * True when a completed working set strictly beats an established prior-session
 * baseline. Never true without a prior-session baseline (no first-time PRs).
 */
export function setBeatsBaseline(set: LoggedSetRecord, baseline: PriorBaseline): boolean {
  if (!baseline.established) return false;
  if (!set.completed || set.set_type === "warmup" || !(Number(set.reps) > 0)) return false;
  const weighted = isWeightedSet(set);
  if (baseline.mode === "bodyweight") {
    if (weighted) return false;
    return set.reps > baseline.maxReps;
  }
  if (!weighted) return false;
  if (set.load > baseline.maxLoad) return true;
  if (set.load * set.reps > baseline.maxVolume) return true;
  const e = estimateOneRepMax(set.load, set.reps);
  if (e !== null && baseline.maxEstOneRepMax !== null && e > baseline.maxEstOneRepMax) return true;
  return false;
}

/**
 * Prior-session baseline for a movement before a given session. Exposed for
 * callers that want to inspect the baseline directly.
 */
export function priorBaselineFor(
  data: PrSourceData,
  movementKey: string,
  beforeLogId: number,
  mode: "weighted" | "bodyweight" = "weighted"
): PriorBaseline {
  const entries = collect(data, true).filter((e) => e.movementKey === movementKey);
  const target = data.logs.find((l) => l.id === beforeLogId);
  if (!target) return baselineFrom([], mode);
  const targetRef = sessionRef(target);
  const prior = entries
    .filter((e) => e.session.logId !== beforeLogId && compareSessions(e.session, targetRef) < 0)
    .map((e) => e.set)
    .filter((s) => (mode === "weighted" ? isWeightedSet(s) : !isWeightedSet(s)));
  return baselineFrom(prior, mode);
}

export interface PrBadgeIndex {
  /** client_uuid values of completed working sets that beat a prior-session baseline. */
  prSetUuids: Set<string>;
}

function groupSessions(list: EligibleEntry[]): EligibleEntry[][] {
  const sessions = new Map<number, EligibleEntry[]>();
  for (const e of list) {
    const arr = sessions.get(e.session.logId) ?? [];
    arr.push(e);
    sessions.set(e.session.logId, arr);
  }
  return [...sessions.values()].sort((a, b) => compareSessions(a[0]!.session, b[0]!.session));
}

/**
 * Computes PR badges for every eligible set, comparing each set against the
 * baseline from strictly earlier sessions of the same movement (same mode).
 */
export function computePrBadges(data: PrSourceData): PrBadgeIndex {
  const entries = collect(data, true);
  const byMovement = new Map<string, EligibleEntry[]>();
  for (const e of entries) {
    const list = byMovement.get(e.movementKey) ?? [];
    list.push(e);
    byMovement.set(e.movementKey, list);
  }
  const prSetUuids = new Set<string>();
  for (const list of byMovement.values()) {
    const ordered = groupSessions(list);
    const priorWeighted: LoggedSetRecord[] = [];
    const priorBodyweight: LoggedSetRecord[] = [];
    for (const sessionEntries of ordered) {
      const wBase = baselineFrom(priorWeighted, "weighted");
      const bBase = baselineFrom(priorBodyweight, "bodyweight");
      for (const e of sessionEntries) {
        const base = isWeightedSet(e.set) ? wBase : bBase;
        if (setBeatsBaseline(e.set, base)) prSetUuids.add(e.set.client_uuid);
      }
      for (const e of sessionEntries) {
        (isWeightedSet(e.set) ? priorWeighted : priorBodyweight).push(e.set);
      }
    }
  }
  return { prSetUuids };
}

/** Loads all PR source data from IndexedDB (read-only; no schema change). */
export async function loadPrSourceData(db: FitnessDb): Promise<PrSourceData> {
  const [logs, movements, sets, cardio, plans] = await Promise.all([
    db.getAll("workout_logs"),
    db.getAll("logged_movements"),
    db.getAll("logged_sets"),
    db.getAll("logged_cardio"),
    db.getAll("workout_plans")
  ]);
  const groupsByMovementKey = new Map<string, CoverageGroup[]>();
  for (const p of plans) {
    const payload = p.plan_json as WorkoutPlanPayload | null | undefined;
    const exercises: PlannedExercise[] = Array.isArray(payload?.exercises) ? payload!.exercises : [];
    for (const ex of exercises) {
      if (!ex || !Array.isArray(ex.primary_groups) || ex.primary_groups.length === 0) continue;
      const key = ex.movement_key || normalizeMovementKey(ex.movement_name ?? "");
      if (key) groupsByMovementKey.set(key, ex.primary_groups);
    }
  }
  // What was logged wins over what was planned.
  for (const m of movements) {
    if (m.primary_groups && m.primary_groups.length > 0) {
      groupsByMovementKey.set(m.movement_key || normalizeMovementKey(m.movement_name), m.primary_groups);
    }
  }
  // Sessions logged before this was recorded take it from their plan.
  const stretchPlans = new Set(plans.filter((p) => isStretchOnlyPlan(p.plan_json as WorkoutPlanPayload)).map((p) => p.id));
  const markedLogs = logs.map((l) =>
    l.counts_as_training === undefined && l.plan_id !== null && stretchPlans.has(l.plan_id)
      ? { ...l, counts_as_training: false }
      : l
  );
  return { logs: markedLogs, movements, sets, cardio, groupsByMovementKey };
}

export async function loadPrBadgeIndex(db: FitnessDb): Promise<PrBadgeIndex> {
  return computePrBadges(await loadPrSourceData(db));
}

// ---------------------------------------------------------------------------
// PR Log derivation
// ---------------------------------------------------------------------------

function buildResistanceRecord(key: string, list: EligibleEntry[], data: PrSourceData): ResistanceRecord | null {
  const weighted = list.filter((e) => isWeightedSet(e.set));
  const body = list.filter((e) => !isWeightedSet(e.set));
  const mode: "weighted" | "bodyweight" = weighted.length > 0 ? "weighted" : "bodyweight";
  const use = mode === "weighted" ? weighted : body;
  if (use.length === 0) return null;

  const sorted = [...use].sort(
    (a, b) => compareSessions(a.session, b.session) || a.set.set_number - b.set.set_number
  );
  const latest = [...use].sort((a, b) => compareSessions(b.session, a.session))[0]!;
  const exercise = latest.movementName || key;
  const category = categorizeMovement(exercise, key, data.groupsByMovementKey);

  let heaviest: WeightedMark | null = null;
  let estOneRepMax: EstOneRepMaxMark | null = null;
  let bestVolume: VolumeMark | null = null;
  let maxReps: RepsMark | null = null;

  for (const e of sorted) {
    const s = e.set;
    const date = e.session.date;
    if (mode === "weighted") {
      if (!heaviest || s.load > heaviest.load || (s.load === heaviest.load && s.reps > heaviest.reps)) {
        heaviest = { load: s.load, reps: s.reps, date };
      }
      const vol = s.load * s.reps;
      if (!bestVolume || vol > bestVolume.volume) bestVolume = { volume: vol, load: s.load, reps: s.reps, date };
      const est = estimateOneRepMax(s.load, s.reps);
      if (est !== null && (!estOneRepMax || est > estOneRepMax.value)) {
        estOneRepMax = { value: est, load: s.load, reps: s.reps, date };
      }
    } else if (!maxReps || s.reps > maxReps.reps) {
      maxReps = { reps: s.reps, date };
    }
  }

  // Milestones: sessions after the first in which a set beat the running prior baseline.
  const orderedSessions = groupSessions(sorted);
  const milestones: PrMilestone[] = [];
  const prior: LoggedSetRecord[] = [];
  orderedSessions.forEach((sess, idx) => {
    if (idx > 0) {
      const base = baselineFrom(prior, mode);
      const prSets = sess.filter((e) => setBeatsBaseline(e.set, base));
      if (prSets.length > 0) {
        const best = prSets.reduce((acc, e) => {
          if (mode === "bodyweight") return e.set.reps > acc.set.reps ? e : acc;
          return e.set.load > acc.set.load || (e.set.load === acc.set.load && e.set.reps > acc.set.reps) ? e : acc;
        });
        milestones.push({
          date: best.session.date,
          label: mode === "bodyweight" ? best.set.reps + " reps" : formatLoad(best.set.load) + " lb × " + best.set.reps
        });
      }
    }
    for (const e of sess) prior.push(e.set);
  });

  const headline =
    mode === "weighted" && heaviest
      ? formatLoad(heaviest.load) + " lb × " + heaviest.reps
      : (maxReps?.reps ?? 0) + " reps";

  return {
    kind: "resistance",
    key,
    exercise,
    category,
    mode,
    heaviest,
    estOneRepMax,
    bestVolume,
    maxReps,
    estOneRepMaxUnavailable: mode === "weighted" && estOneRepMax === null,
    milestones: milestones.slice(-3).reverse(),
    lastTrainedDate: latest.session.date,
    headline
  };
}

function buildCardioRecords(data: PrSourceData): CardioRecord[] {
  const logsById = new Map<number, WorkoutLogRecord>();
  for (const l of data.logs) if (l.id !== undefined) logsById.set(l.id, l);
  const groups = new Map<string, { name: string; rows: Array<{ minutes: number; date: string }> }>();
  for (const c of data.cardio) {
    if (c.kind === "warmup") continue;
    const log = logsById.get(c.log_id);
    if (!log || log.state === "in_progress") continue;
    if (!(Number(c.minutes) > 0)) continue;
    const key = normalizeMovementKey(c.equipment_name || "cardio");
    const g = groups.get(key) ?? { name: c.equipment_name || "Cardio", rows: [] };
    g.rows.push({ minutes: c.minutes, date: log.date });
    groups.set(key, g);
  }
  const out: CardioRecord[] = [];
  for (const [key, g] of groups) {
    const rows = [...g.rows].sort((a, b) => a.date.localeCompare(b.date));
    let best: { minutes: number; date: string } | null = null;
    for (const r of rows) if (!best || r.minutes > best.minutes) best = { minutes: r.minutes, date: r.date };
    const last = rows[rows.length - 1]!;
    out.push({
      kind: "cardio",
      key: "cardio:" + key,
      exercise: g.name,
      category: "cardio",
      bestMinutes: best,
      sessions: rows.length,
      lastTrainedDate: last.date,
      headline: (best?.minutes ?? 0) + " min"
    });
  }
  return out;
}

/** Derives every personal record from logged data. */
export function derivePersonalRecords(data: PrSourceData): PersonalRecord[] {
  const entries = collect(data, false);
  const byMovement = new Map<string, EligibleEntry[]>();
  for (const e of entries) {
    const list = byMovement.get(e.movementKey) ?? [];
    list.push(e);
    byMovement.set(e.movementKey, list);
  }
  const records: PersonalRecord[] = [];
  for (const [key, list] of byMovement) {
    const rec = buildResistanceRecord(key, list, data);
    if (rec) records.push(rec);
  }
  records.push(...buildCardioRecords(data));
  return records.sort((a, b) => {
    if (a.lastTrainedDate !== b.lastTrainedDate) return b.lastTrainedDate.localeCompare(a.lastTrainedDate);
    return a.exercise.localeCompare(b.exercise);
  });
}

export async function loadPersonalRecords(db: FitnessDb): Promise<PersonalRecord[]> {
  return derivePersonalRecords(await loadPrSourceData(db));
}

export function recordsForCategory(records: readonly PersonalRecord[], category: PrCategory): PersonalRecord[] {
  return records.filter((r) => r.category === category);
}

// ---------------------------------------------------------------------------
// Compact Grok summary
// ---------------------------------------------------------------------------

export interface GrokPersonalRecord {
  exercise: string;
  category: PrCategory;
  best_weight_lb?: number;
  best_reps?: number;
  est_1rm_lb?: number;
  best_duration_min?: number;
  last_pr_date?: string;
}

export const GROK_PR_LIMIT = 25;

/** Compact PR summary for req-2 (most recently trained movements first, capped). */
export function buildPersonalRecordsForGrok(
  records: readonly PersonalRecord[],
  limit: number = GROK_PR_LIMIT
): GrokPersonalRecord[] {
  const sorted = [...records].sort((a, b) => b.lastTrainedDate.localeCompare(a.lastTrainedDate));
  return sorted.slice(0, Math.max(0, limit)).map((r) => {
    const out: GrokPersonalRecord = { exercise: r.exercise, category: r.category };
    if (r.kind === "cardio") {
      if (r.bestMinutes) {
        out.best_duration_min = r.bestMinutes.minutes;
        out.last_pr_date = r.bestMinutes.date;
      }
      return out;
    }
    if (r.mode === "weighted") {
      if (r.heaviest) {
        out.best_weight_lb = round1(r.heaviest.load);
        out.best_reps = r.heaviest.reps;
      }
      if (r.estOneRepMax) out.est_1rm_lb = r.estOneRepMax.value;
      const dates = [r.heaviest?.date, r.estOneRepMax?.date, r.bestVolume?.date].filter(
        (d): d is string => typeof d === "string"
      );
      dates.sort();
      const lastPr = r.milestones[0]?.date ?? dates[dates.length - 1];
      if (lastPr) out.last_pr_date = lastPr;
    } else if (r.maxReps) {
      out.best_reps = r.maxReps.reps;
      out.last_pr_date = r.milestones[0]?.date ?? r.maxReps.date;
    }
    return out;
  });
}
