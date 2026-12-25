import {
  normalizeMovementKey,
  recomputeProgressionForMovement,
  upsertMovementHistoryAndProgression,
  type CatalogSetEntry,
  type PrescribedSummary,
  type UserOverrideSummary
} from "../catalog/catalog.ts";
import { FitnessDb } from "../db/client.ts";
import { toWholeRpe, toWholeRpeOrNull } from "../rpe.ts";
import { formatIsoWithOffset } from "../db/dates.ts";
import type { LoadBasis, SetType, StopReason, WorkoutLogKind } from "../db/enums.ts";
import type {
  LoggedCardioRecord,
  LoggedMovementRecord,
  LoggedSetRecord,
  WorkoutLogRecord
} from "../db/schema.ts";
import { inferMovementMeta, isStretchOnlyPlan } from "../plans/movementMeta.ts";
import { firstWorkingSet, workingSetsOf } from "../plans/sets.ts";
import { fillCooldown, hasSessionPhases, warmupPrimer, withSessionPhases } from "../plans/phases.ts";
import type {
  CooldownMovement,
  PlannedCardio,
  PlannedExercise,
  PlannedWarmup,
  WarmupMovement,
  WorkoutPlanPayload
} from "../plans/types.ts";
import { buildInjuryPolicy } from "../injuries/policy.ts";

export const PENDING_EXPORT_RESPONSE_KEY = "phase1_pending_workout_export";

/** CL-58: per-session planned warm-up opener, stored so fallback sessions (plan_id null) keep it. */
export const SESSION_WARMUP_KEY_PREFIX = "cl58_session_warmup_";

export interface SessionWarmupState {
  warmup: PlannedWarmup | null;
  /** True once the user marked the warm-up done (logged to logged_cardio, kind "warmup"). */
  done: boolean;
  logged: LoggedCardioRecord | null;
}

/** Everything around the lifts: the warm-up before them, the cardio finisher and the cool-down after. */
export interface SessionPhases {
  warmup: WarmupMovement[];
  cardio: PlannedCardio | null;
  cardioDone: boolean;
  cooldown: CooldownMovement[];
}

export interface FullWorkoutSession {
  log: WorkoutLogRecord;
  phases: SessionPhases;
  movements: Array<{
    movement: LoggedMovementRecord;
    sets: LoggedSetRecord[];
    prescribed: PrescribedSummary | null;
    equipment_used: string[];
    /** CL-24: prescribed rest for this movement in seconds, or null if none. */
    prescribedRestSec: number | null;
  }>;
}

export interface StartSessionInput {
  client_uuid?: string;
  plan_id: number | null;
  date: string;
  kind: WorkoutLogKind;
  plan?: WorkoutPlanPayload | null;
  now?: Date;
}

function toPrescribed(set: PrescribedSummary): PrescribedSummary {
  return { load: set.load, rep_min: set.rep_min, rep_max: set.rep_max, rpe_target: set.rpe_target };
}

function makeUuid(): string {
  return globalThis.crypto.randomUUID();
}

/**
 * Starts a workout session idempotently by client_uuid (§4.5).
 * Replaying the same client_uuid returns the existing session without duplicating it.
 */
export async function startWorkoutSession(
  db: FitnessDb,
  input: StartSessionInput
): Promise<FullWorkoutSession> {
  const clientUuid = input.client_uuid ?? makeUuid();
  const existing = await db.getByIndex("workout_logs", "client_uuid", clientUuid);
  if (existing.length > 0 && existing[0]?.id !== undefined) {
    return loadWorkoutSession(db, existing[0].id);
  }

  const now = input.now ?? new Date();
  const ts = formatIsoWithOffset(now);
  // Fills in phases for plans saved by an older version, and drops anything a newer injury rules out.
  const phased = input.plan
    ? withSessionPhases(input.plan, buildInjuryPolicy(await db.getAll("injuries")))
    : null;

  const log: WorkoutLogRecord = {
    client_uuid: clientUuid,
    plan_id: input.plan_id,
    date: input.date,
    kind: input.kind,
    state: "in_progress",
    started_at: ts,
    ended_at: null,
    session_rpe: null,
    stop_reason: null,
    notes: null,
    ...(input.plan
      ? {
          counts_as_training: !isStretchOnlyPlan(input.plan),
          planned_hard_groups: [...(input.plan.hard_groups ?? [])]
        }
      : {}),
    warmup_movements: phased?.warmup_movements ?? [],
    cooldown_movements: phased?.cooldown_movements ?? []
  };

  const logId = Number(await db.add("workout_logs", log));
  log.id = logId;

  if (input.plan_id !== null) {
    const planRec = await db.get("workout_plans", input.plan_id);
    if (planRec && planRec.state !== "completed") {
      await db.put("workout_plans", { ...planRec, state: "started" });
    }
  }

  if (input.plan) {
    for (const ex of input.plan.exercises) {
      const target = firstWorkingSet(ex.sets);
      const movRec: LoggedMovementRecord = {
        log_id: logId,
        movement_key: ex.movement_key,
        movement_name: ex.movement_name,
        exercise_order: ex.exercise_order,
        too_easy: false,
        skipped: false,
        substituted_for_key: null,
        pain_flag_area: null,
        pain_rating: null,
        prescribed_rest_sec: target?.rest_sec ?? null,
        equipment_used: [...(ex.equipment_used ?? [])],
        prescribed: target ? toPrescribed(target) : null,
        primary_groups: [...(ex.primary_groups ?? [])],
        secondary_groups: [...(ex.secondary_groups ?? [])],
        movement_pattern: ex.movement_pattern ?? null,
        category: ex.category ?? null
      };
      const movId = Number(await db.add("logged_movements", movRec));
      for (const s of ex.sets) {
        const setRec: LoggedSetRecord = {
          client_uuid: makeUuid(),
          logged_movement_id: movId,
          set_number: s.set_number,
          set_type: s.set_type,
          reps: s.rep_max,
          target_reps: s.rep_max,
          load: s.load,
          load_basis: s.load_basis,
          completed: false,
          rpe: toWholeRpeOrNull(s.rpe_target),
          pain_flag: false,
          pain_rating: null,
          client_logged_at: ts
        };
        await db.add("logged_sets", setRec);
      }
    }
  }

  if (input.plan?.warmup && input.plan.warmup.minutes > 0) {
    await db.put("onboarding_responses", {
      question_key: `${SESSION_WARMUP_KEY_PREFIX}${logId}`,
      answer: { equipment_name: input.plan.warmup.equipment_name, minutes: input.plan.warmup.minutes },
      answered_at: ts
    });
  }

  if (input.plan?.cardio_session) {
    await db.put("onboarding_responses", {
      question_key: `${SESSION_CARDIO_KEY_PREFIX}${logId}`,
      answer: { ...input.plan.cardio_session },
      answered_at: ts
    });
  }

  return loadWorkoutSession(db, logId);
}

export const SESSION_CARDIO_KEY_PREFIX = "session_cardio_";

export interface SessionCardioState {
  cardio: PlannedCardio | null;
  done: boolean;
}

/** The planned cardio for a session, stored at start so sessions without a saved plan keep it. */
export async function getSessionCardio(db: FitnessDb, logId: number): Promise<SessionCardioState> {
  const stored = await db.get("onboarding_responses", `${SESSION_CARDIO_KEY_PREFIX}${logId}`);
  const rows = await db.getByIndex("logged_cardio", "log_id", logId);
  return {
    cardio: (stored?.answer as PlannedCardio | undefined) ?? null,
    done: rows.some((r) => r.kind === "dedicated")
  };
}

export async function markSessionCardioDone(db: FitnessDb, logId: number): Promise<void> {
  const { cardio, done } = await getSessionCardio(db, logId);
  if (!cardio || done) return;
  await db.add("logged_cardio", {
    log_id: logId,
    equipment_name: cardio.equipment_name,
    kind: "dedicated",
    minutes: cardio.minutes,
    effort: cardio.effort
  });
}

function parseStoredWarmup(answer: unknown): PlannedWarmup | null {
  if (!answer || typeof answer !== "object") return null;
  const a = answer as { equipment_name?: unknown; minutes?: unknown };
  if (typeof a.equipment_name !== "string" || typeof a.minutes !== "number" || !(a.minutes > 0)) return null;
  return { equipment_name: a.equipment_name, minutes: a.minutes };
}

/**
 * CL-58: the planned initial warm-up for a session. Prefers the copy stored at session start
 * (covers fallback sessions), falling back to the linked plan's warmup.
 */
export async function getSessionWarmup(db: FitnessDb, logId: number): Promise<SessionWarmupState> {
  const stored = await db.get("onboarding_responses", `${SESSION_WARMUP_KEY_PREFIX}${logId}`);
  let warmup = parseStoredWarmup(stored?.answer);
  if (!warmup) {
    const log = await db.get("workout_logs", logId);
    if (log?.plan_id !== null && log?.plan_id !== undefined) {
      const planRec = await db.get("workout_plans", log.plan_id);
      warmup = parseStoredWarmup((planRec?.plan_json as WorkoutPlanPayload | undefined)?.warmup);
    }
  }
  const loggedRows = await db.getByIndex("logged_cardio", "log_id", logId);
  const logged = loggedRows.find((r) => r.kind === "warmup") ?? null;
  return { warmup, done: logged !== null, logged };
}

/**
 * CL-58: mark the session's initial warm-up done by logging it to logged_cardio with
 * kind "warmup" (never counted as cardio). Idempotent.
 */
export async function markSessionWarmupDone(db: FitnessDb, logId: number): Promise<LoggedCardioRecord | null> {
  const state = await getSessionWarmup(db, logId);
  if (state.logged) return state.logged;
  if (!state.warmup) return null;
  const rec: LoggedCardioRecord = {
    log_id: logId,
    equipment_name: state.warmup.equipment_name,
    kind: "warmup",
    minutes: state.warmup.minutes,
    effort: "easy"
  };
  rec.id = Number(await db.add("logged_cardio", rec));
  return rec;
}

/** Remove every logged_cardio row for this session with the given kind. */
async function deleteSessionCardioRows(db: FitnessDb, logId: number, kind: LoggedCardioRecord["kind"]): Promise<void> {
  const rows = await db.getByIndex("logged_cardio", "log_id", logId);
  for (const r of rows) {
    if (r.kind === kind && r.id !== undefined) await db.delete("logged_cardio", r.id);
  }
}

/** Undo the session cardio completion: removes the kind "dedicated" row(s) written by markSessionCardioDone. */
export async function unmarkSessionCardioDone(db: FitnessDb, logId: number): Promise<boolean> {
  await deleteSessionCardioRows(db, logId, "dedicated");
  return !(await getSessionCardio(db, logId)).done;
}

/** Toggle the session cardio completion in place. Returns the new done state. */
export async function toggleSessionCardioDone(db: FitnessDb, logId: number): Promise<boolean> {
  const { cardio, done } = await getSessionCardio(db, logId);
  if (!cardio) return done;
  if (done) {
    await unmarkSessionCardioDone(db, logId);
    return (await getSessionCardio(db, logId)).done;
  }
  await markSessionCardioDone(db, logId);
  return (await getSessionCardio(db, logId)).done;
}

/** CL-58 undo: remove the kind "warmup" row(s) written by markSessionWarmupDone for this session. */
export async function unmarkSessionWarmupDone(db: FitnessDb, logId: number): Promise<boolean> {
  await deleteSessionCardioRows(db, logId, "warmup");
  return !(await getSessionWarmup(db, logId)).done;
}

/** CL-58: toggle the planned initial warm-up completion in place. Returns the new done state. */
export async function toggleSessionWarmupDone(db: FitnessDb, logId: number): Promise<boolean> {
  const state = await getSessionWarmup(db, logId);
  if (!state.warmup) return state.done;
  if (state.done) {
    await unmarkSessionWarmupDone(db, logId);
    return (await getSessionWarmup(db, logId)).done;
  }
  await markSessionWarmupDone(db, logId);
  return (await getSessionWarmup(db, logId)).done;
}

export async function addMovementToSession(
  db: FitnessDb,
  logId: number,
  input: {
    movement_name: string;
    load_basis: LoadBasis;
    sets_count: number;
    load: number;
    reps: number;
    rpe?: number | null;
    now?: Date;
  }
): Promise<LoggedMovementRecord> {
  const existingMovs = await db.getByIndex("logged_movements", "log_id", logId);
  const nextOrder =
    existingMovs.reduce((max, m) => Math.max(max, m.exercise_order), 0) + 1;

  const key = normalizeMovementKey(input.movement_name);
  const movRec: LoggedMovementRecord = {
    log_id: logId,
    movement_key: key,
    movement_name: input.movement_name.trim(),
    exercise_order: nextOrder,
    too_easy: false,
    skipped: false,
    substituted_for_key: null,
    pain_flag_area: null,
    pain_rating: null
  };
  const movId = Number(await db.add("logged_movements", movRec));
  movRec.id = movId;

  const ts = formatIsoWithOffset(input.now ?? new Date());
  for (let i = 1; i <= Math.max(1, input.sets_count); i++) {
    await db.add("logged_sets", {
      client_uuid: makeUuid(),
      logged_movement_id: movId,
      set_number: i,
      set_type: "working",
      reps: input.reps,
      target_reps: input.reps,
      load: input.load,
      load_basis: input.load_basis,
      completed: false,
      rpe: input.rpe === null || input.rpe === undefined ? 7 : toWholeRpe(input.rpe),
      pain_flag: false,
      pain_rating: null,
      client_logged_at: ts
    });
  }

  return movRec;
}

export interface UpsertSetInput {
  client_uuid: string;
  logged_movement_id: number;
  set_number: number;
  set_type: SetType;
  reps: number;
  target_reps: number | null;
  load: number;
  load_basis: LoadBasis;
  completed: boolean;
  rpe: number | null;
  pain_flag: boolean;
  pain_rating: number | null;
  client_logged_at?: string;
  /** Must be true for an explicit user edit to clear a sticky pain flag (or rate 9-10). */
  explicitClearPain?: boolean;
}

/**
 * Saves or replays a logged set idempotently by client_uuid (§4.5, §4.6):
 * - Replaying the same client_uuid never duplicates.
 * - For conflicting edits to one set, the later client_logged_at timestamp wins.
 * - Sticky pain flag: once pain_flag is true, older or non-explicit replays never clear it;
 *   only an explicit 9-10 rating or explicitClearPain clears it.
 */
export async function upsertLoggedSet(
  db: FitnessDb,
  input: UpsertSetInput
): Promise<LoggedSetRecord> {
  const incomingTs = input.client_logged_at ?? formatIsoWithOffset();
  const existingMatches = await db.getByIndex("logged_sets", "client_uuid", input.client_uuid);
  const existing = existingMatches[0];

  if (!existing) {
    const cleanPainFlag = input.pain_rating !== null && input.pain_rating >= 9 ? false : input.pain_flag;
    const record: LoggedSetRecord = {
      client_uuid: input.client_uuid,
      logged_movement_id: input.logged_movement_id,
      set_number: input.set_number,
      set_type: input.set_type,
      reps: input.reps,
      target_reps: input.target_reps,
      load: input.load,
      load_basis: input.load_basis,
      completed: input.completed,
      rpe: toWholeRpeOrNull(input.rpe),
      pain_flag: cleanPainFlag,
      pain_rating: input.pain_rating,
      client_logged_at: incomingTs
    };
    const id = Number(await db.add("logged_sets", record));
    record.id = id;
    return record;
  }

  // Later edit time wins (§4.5)
  const existingMs = Date.parse(existing.client_logged_at);
  const incomingMs = Date.parse(incomingTs);
  if (!Number.isNaN(existingMs) && !Number.isNaN(incomingMs) && incomingMs < existingMs) {
    return existing;
  }

  // Sticky pain rule (§4.5, §4.6): only clear via explicit 9-10 rating or explicit user edit
  let nextPainFlag = input.pain_flag;
  let nextPainRating = input.pain_rating;
  if (input.pain_rating !== null && input.pain_rating >= 9) {
    nextPainFlag = false;
  } else if (existing.pain_flag && !input.pain_flag && !input.explicitClearPain) {
    nextPainFlag = true;
    nextPainRating = existing.pain_rating;
  }

  const updated: LoggedSetRecord = {
    ...existing,
    set_number: input.set_number,
    set_type: input.set_type,
    reps: input.reps,
    target_reps: input.target_reps,
    load: input.load,
    load_basis: input.load_basis,
    completed: input.completed,
    rpe: toWholeRpeOrNull(input.rpe),
    pain_flag: nextPainFlag,
    pain_rating: nextPainRating,
    client_logged_at: incomingTs
  };

  await db.put("logged_sets", updated);
  return updated;
}

export async function updateLoggedMovement(
  db: FitnessDb,
  movementId: number,
  patch: {
    too_easy?: boolean;
    skipped?: boolean;
    substitute_name?: string;
    pain_flag_area?: string | null;
    pain_rating?: number | null;
    explicitClearPain?: boolean;
  }
): Promise<LoggedMovementRecord> {
  const existing = await db.get("logged_movements", movementId);
  if (!existing) {
    throw new Error(`Logged movement #${movementId} not found.`);
  }

  let movement_name = existing.movement_name;
  let movement_key = existing.movement_key;
  let substituted_for_key = existing.substituted_for_key;

  if (patch.substitute_name && patch.substitute_name.trim().length > 0) {
    substituted_for_key = existing.substituted_for_key ?? existing.movement_key;
    movement_name = patch.substitute_name.trim();
    movement_key = normalizeMovementKey(movement_name);
  }
  // A swap to a movement we recognize takes that movement's muscles; otherwise the original's stand.
  const swapped = movement_key !== existing.movement_key ? inferMovementMeta(movement_name) : null;
  const swappedMeta =
    swapped && swapped.primary.length > 0
      ? {
          primary_groups: swapped.primary,
          secondary_groups: swapped.secondary,
          movement_pattern: swapped.pattern
        }
      : {};

  // Sticky movement-level pain flag
  let pain_flag_area = patch.pain_flag_area !== undefined ? patch.pain_flag_area : existing.pain_flag_area;
  let pain_rating = patch.pain_rating !== undefined ? patch.pain_rating : existing.pain_rating;
  if (
    existing.pain_flag_area &&
    patch.pain_flag_area === null &&
    !patch.explicitClearPain &&
    !(patch.pain_rating !== undefined && patch.pain_rating !== null && patch.pain_rating >= 9)
  ) {
    pain_flag_area = existing.pain_flag_area;
    pain_rating = existing.pain_rating;
  }

  const updated: LoggedMovementRecord = {
    ...existing,
    ...swappedMeta,
    movement_name,
    movement_key,
    substituted_for_key,
    too_easy: patch.too_easy !== undefined ? patch.too_easy : existing.too_easy,
    skipped: patch.skipped !== undefined ? patch.skipped : existing.skipped,
    pain_flag_area,
    pain_rating
  };

  await db.put("logged_movements", updated);
  return updated;
}

export async function loadWorkoutSession(
  db: FitnessDb,
  logId: number
): Promise<FullWorkoutSession> {
  const log = await db.get("workout_logs", logId);
  if (!log) {
    throw new Error(`Workout log #${logId} not found.`);
  }

  const movs = (await db.getByIndex("logged_movements", "log_id", logId)).sort(
    (a, b) => a.exercise_order - b.exercise_order
  );

  let plannedExercises: PlannedExercise[] = [];
  if (log.plan_id !== null) {
    const planRec = await db.get("workout_plans", log.plan_id);
    const payload = planRec?.plan_json as WorkoutPlanPayload | undefined;
    if (payload?.exercises) {
      plannedExercises = payload.exercises;
    }
  }

  const movements = [];
  for (const mov of movs) {
    const sets = (await db.getByIndex("logged_sets", "logged_movement_id", mov.id!)).sort(
      (a, b) => a.set_number - b.set_number
    );
    const planned =
      plannedExercises.find(
        (pe) =>
          pe.movement_key === mov.movement_key ||
          (mov.substituted_for_key !== null && pe.movement_key === mov.substituted_for_key)
      ) ?? null;

    const firstPlannedSet = planned ? firstWorkingSet(planned.sets) : undefined;
    const prescribed: PrescribedSummary | null = firstPlannedSet
      ? toPrescribed(firstPlannedSet)
      : (mov.prescribed ?? null);

    const storedRest = mov.prescribed_rest_sec;
    const plannedRest = firstPlannedSet?.rest_sec;
    const restCandidate =
      typeof storedRest === "number" && storedRest > 0
        ? storedRest
        : typeof plannedRest === "number" && plannedRest > 0
          ? plannedRest
          : null;

    movements.push({
      movement: mov,
      sets,
      prescribed,
      equipment_used: planned?.equipment_used ?? mov.equipment_used ?? ["bodyweight"],
      prescribedRestSec: restCandidate
    });
  }

  return { log, movements, phases: await loadSessionPhases(db, log) };
}

/**
 * The session's warm-up, cardio finisher and cool-down with their saved progress. A session started
 * before these lists existed gets its machine warm-up as one entry and a general cool-down.
 */
export async function loadSessionPhases(db: FitnessDb, log: WorkoutLogRecord): Promise<SessionPhases> {
  const logId = log.id!;
  const [{ warmup: opener, done: openerDone }, { cardio, done: cardioDone }] = await Promise.all([
    getSessionWarmup(db, logId),
    getSessionCardio(db, logId)
  ]);
  let warmup = log.warmup_movements;
  let cooldown = log.cooldown_movements;
  if (!warmup || !cooldown) {
    const planRec = log.plan_id === null ? undefined : await db.get("workout_plans", log.plan_id);
    const plan = planRec?.plan_json as WorkoutPlanPayload | undefined;
    const wraps =
      log.kind !== "unplanned" &&
      (plan ? hasSessionPhases(plan, isStretchOnlyPlan(plan)) : log.counts_as_training !== false);
    warmup ??= opener ? [warmupPrimer(opener)] : [];
    cooldown ??= wraps ? fillCooldown([], buildInjuryPolicy(await db.getAll("injuries")).avoid) : [];
  }
  return {
    // The opener is logged as warm-up cardio, so that row decides whether it is done.
    warmup: warmup.map((m) => (m.primer ? { ...m, done: openerDone } : { ...m })),
    cardio,
    cardioDone,
    cooldown: cooldown.map((m) => ({ ...m }))
  };
}

/** Saves one warm-up or cool-down entry as done, skipped, or open again. */
export async function setPhaseMovement(
  db: FitnessDb,
  logId: number,
  phase: "warmup" | "cooldown",
  index: number,
  status: "done" | "skipped" | "open"
): Promise<SessionPhases> {
  const log = await db.get("workout_logs", logId);
  if (!log) throw new Error(`Workout log #${logId} not found.`);
  const phases = await loadSessionPhases(db, log);
  const target = phases[phase][index];
  if (!target) throw new Error("That movement is no longer in this workout.");
  target.done = status === "done";
  target.skipped = status === "skipped";
  if (phase === "warmup" && phases.warmup[index]!.primer) {
    if (status === "done") await markSessionWarmupDone(db, logId);
    else await unmarkSessionWarmupDone(db, logId);
  }
  await db.put("workout_logs", { ...log, warmup_movements: phases.warmup, cooldown_movements: phases.cooldown });
  return loadSessionPhases(db, (await db.get("workout_logs", logId))!);
}

/** Compares only working sets with the prescription; warm-up sets are lighter by design. */
function summarizeOverride(
  completed: readonly LoggedSetRecord[],
  prescribed: PrescribedSummary | null,
  substitutedFor: string | null
): UserOverrideSummary {
  const working = workingSetsOf(completed);
  return {
    load_changed: prescribed ? working.some((s) => s.load !== prescribed.load) : false,
    reps_changed: prescribed
      ? working.some((s) => s.reps < prescribed.rep_min || s.reps > prescribed.rep_max)
      : false,
    substituted_for: substitutedFor
  };
}

export const PRESCRIPTION_REPAIR_KEY = "history_prescription_repair_v1";

/**
 * One-time repair: history saved before this version could store a warm-up set as the
 * prescription, which made every session look like a missed or an easy target. Rebuilds the
 * prescription and rest time from the stored plan, then recalculates progression.
 */
export async function repairWarmupPrescriptions(db: FitnessDb, now: Date = new Date()): Promise<number> {
  if (await db.get("onboarding_responses", PRESCRIPTION_REPAIR_KEY)) return 0;
  const [plans, logs, movements, history] = await Promise.all([
    db.getAll("workout_plans"),
    db.getAll("workout_logs"),
    db.getAll("logged_movements"),
    db.getAll("movement_history")
  ]);
  const planById = new Map(plans.map((p) => [p.id, p.plan_json as WorkoutPlanPayload | null]));
  const logById = new Map(logs.map((l) => [l.id, l]));
  let repaired = 0;

  for (const mov of movements) {
    const log = logById.get(mov.log_id);
    const plan = log && log.plan_id !== null ? planById.get(log.plan_id) : null;
    const planned = plan?.exercises?.find(
      (e) => e.movement_key === mov.movement_key || e.movement_key === mov.substituted_for_key
    );
    if (!log || !planned || planned.sets[0]?.set_type !== "warmup") continue;
    const target = firstWorkingSet(planned.sets);
    if (!target || target.set_type === "warmup") continue;
    if (mov.prescribed_rest_sec !== target.rest_sec) {
      await db.put("logged_movements", { ...mov, prescribed_rest_sec: target.rest_sec });
    }
    if (log.kind === "calibration") continue;
    const row = history.find((h) => h.log_id === mov.log_id && h.movement_key === mov.movement_key);
    if (!row) continue;
    const sets = await db.getByIndex("logged_sets", "logged_movement_id", mov.id!);
    const prescribed = toPrescribed(target);
    await db.put("movement_history", {
      ...row,
      prescribed: { ...prescribed },
      user_override: {
        ...summarizeOverride(sets.filter((s) => s.completed), prescribed, mov.substituted_for_key)
      }
    });
    repaired += 1;
  }
  // Every movement is recalculated so older next-load suggestions use real loadable weights.
  for (const key of new Set(history.map((h) => h.movement_key))) {
    await recomputeProgressionForMovement(db, key);
  }
  await db.put("onboarding_responses", {
    question_key: PRESCRIPTION_REPAIR_KEY,
    answer: { repaired },
    answered_at: formatIsoWithOffset(now)
  });
  return repaired;
}

/**
 * Syncs a completed workout's movements into movement_history, progression_state,
 * and (if calibration) calibration_results (§2.5, §4.2, §4.5).
 */
export async function syncSessionToCatalog(
  db: FitnessDb,
  logId: number,
  now: Date = new Date()
): Promise<void> {
  const session = await loadWorkoutSession(db, logId);
  const ts = formatIsoWithOffset(now);

  for (const entry of session.movements) {
    const { movement, sets, prescribed, equipment_used } = entry;
    const completedSets = sets.filter((s) => s.completed);
    const catalogSets: CatalogSetEntry[] = sets.map((s) => ({
      set_number: s.set_number,
      set_type: s.set_type,
      load: s.load,
      reps: s.reps,
      rpe: s.rpe,
      completed: s.completed,
      pain_flag: s.pain_flag,
      pain_rating: s.pain_rating
    }));

    const userOverride = summarizeOverride(completedSets, prescribed, movement.substituted_for_key);

    // Derive movement-level pain rating from movement or lowest set pain rating
    const setPainRatings = sets
      .filter((s) => s.pain_flag && s.pain_rating !== null)
      .map((s) => s.pain_rating as number);
    const effectivePainRating =
      movement.pain_rating ?? (setPainRatings.length > 0 ? Math.min(...setPainRatings) : null);

    const primaryLoadBasis: LoadBasis = firstWorkingSet(sets)?.load_basis ?? "bodyweight";

    const { history } = await upsertMovementHistoryAndProgression(db, {
      movement_name: movement.movement_name,
      date: session.log.date,
      log_id: logId,
      log_kind: session.log.kind,
      equipment_used,
      load_basis: primaryLoadBasis,
      sets: catalogSets,
      prescribed,
      user_override: userOverride,
      too_easy: movement.too_easy,
      skipped: movement.skipped,
      pain_flag_area: movement.pain_flag_area,
      pain_rating: effectivePainRating,
      primary_groups: movement.primary_groups,
      secondary_groups: movement.secondary_groups,
      movement_pattern: movement.movement_pattern
    });

    if (session.log.kind === "calibration" && !movement.skipped && completedSets.length > 0) {
      const bestSet = completedSets.reduce((best, s) => (s.load >= best.load ? s : best), completedSets[0]!);
      await db.add("calibration_results", {
        movement_key: history.movement_key,
        movement_name: history.movement_name,
        load: bestSet.load,
        load_basis: bestSet.load_basis,
        reps: bestSet.reps,
        rpe: bestSet.rpe === null || bestSet.rpe === undefined ? 7 : toWholeRpe(bestSet.rpe),
        logged_at: ts
      });
    }
  }
}

export interface FinishSessionInput {
  session_rpe?: number | null;
  stop_reason?: StopReason | null;
  notes?: string | null;
  explicitOverrideStopReason?: boolean;
  now?: Date;
}

/**
 * Finishes a workout session (§4.5):
 * - Saves immediately locally (never waits).
 * - Sticky stop_reason (symptom/pain) is never cleared by a replay unless explicitOverrideStopReason.
 * - Updates movement_history, progression_state, calibration_results (if calibration), and workout_plans.
 * - Marks pending end-of-workout export banner so it shows immediately and on next launch until exported.
 */
export async function finishWorkoutSession(
  db: FitnessDb,
  logId: number,
  input: FinishSessionInput = {}
): Promise<WorkoutLogRecord> {
  const existing = await db.get("workout_logs", logId);
  if (!existing) {
    throw new Error(`Workout log #${logId} not found.`);
  }

  const now = input.now ?? new Date();
  const ts = formatIsoWithOffset(now);

  // Sticky stop_reason for symptom/pain (§4.5, §4.6)
  let nextStopReason: StopReason | null =
    input.stop_reason !== undefined ? input.stop_reason : existing.stop_reason;
  if (
    (existing.stop_reason === "symptom" || existing.stop_reason === "pain") &&
    nextStopReason !== existing.stop_reason &&
    !input.explicitOverrideStopReason
  ) {
    nextStopReason = existing.stop_reason;
  }

  const updated: WorkoutLogRecord = {
    ...existing,
    state: "completed",
    ended_at: existing.ended_at ?? ts,
    session_rpe: toWholeRpeOrNull(input.session_rpe !== undefined ? input.session_rpe : existing.session_rpe),
    stop_reason: nextStopReason,
    notes: input.notes !== undefined ? input.notes : existing.notes
  };
  await db.put("workout_logs", updated);

  // A cardio-only session has nothing else to tick, so finishing it is what logs the cardio.
  if ((await db.getByIndex("logged_movements", "log_id", logId)).length === 0) {
    await markSessionCardioDone(db, logId);
  }

  if (updated.plan_id !== null) {
    const planRec = await db.get("workout_plans", updated.plan_id);
    if (planRec) {
      await db.put("workout_plans", { ...planRec, state: "completed" });
    }
  }

  await syncSessionToCatalog(db, logId, now);

  // Flag pending end-of-workout backup export (§4.5, §5.4)
  await db.put("onboarding_responses", {
    question_key: PENDING_EXPORT_RESPONSE_KEY,
    answer: true,
    answered_at: ts
  });

  return updated;
}

export async function clearPendingWorkoutExport(db: FitnessDb): Promise<void> {
  await db.put("onboarding_responses", {
    question_key: PENDING_EXPORT_RESPONSE_KEY,
    answer: false,
    answered_at: formatIsoWithOffset()
  });
}

export async function hasPendingWorkoutExport(db: FitnessDb): Promise<boolean> {
  const resp = await db.get("onboarding_responses", PENDING_EXPORT_RESPONSE_KEY);
  return resp?.answer === true;
}

export async function getInProgressWorkout(db: FitnessDb): Promise<FullWorkoutSession | null> {
  const active = await db.getByIndex("workout_logs", "state", "in_progress");
  if (active.length === 0 || active[0]?.id === undefined) {
    return null;
  }
  return loadWorkoutSession(db, active[0].id);
}

export async function listCompletedWorkouts(db: FitnessDb): Promise<WorkoutLogRecord[]> {
  const completed = await db.getByIndex("workout_logs", "state", "completed");
  return completed.sort((a, b) => {
    if (a.date !== b.date) return b.date.localeCompare(a.date);
    return (b.id ?? 0) - (a.id ?? 0);
  });
}
