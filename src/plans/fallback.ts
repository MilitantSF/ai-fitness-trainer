import { matchOwnedEquipment, type CatalogSetEntry } from "../catalog/catalog.ts";
import { loadableWeight, warmupLoads } from "../equipment/loads.ts";
import { FitnessDb } from "../db/client.ts";
import { toWholeRpe } from "../rpe.ts";
import type { CoverageGroup, FallbackSlot, GoalType } from "../db/enums.ts";
import type { EquipmentRecord, MovementHistoryRecord } from "../db/schema.ts";
import { PAIN_AVOID_MAX, buildInjuryPolicy, type InjuryPolicy } from "../injuries/policy.ts";
import { getEffectiveParameters } from "../parameters/engine.ts";
import {
  PATTERN_GROUPS,
  applyInjuryPolicyToExercises,
  detectEquipmentCapabilities,
  getActiveEquipment,
  isEquipmentOwned,
  patternsForDay,
  pickMovementForPattern
} from "./fixtures.ts";
import { inferMovementMeta, isMobilityMovement, movementMetaFromPlans, type MovementMeta } from "./movementMeta.ts";
import { withSessionPhases } from "./phases.ts";
import { workingSetsOf } from "./sets.ts";
import { hardAndLightGroups } from "./trainingHistory.ts";
import type { FallbackCandidate, PlannedExercise, PlannedSet, WeeklySkeletonDay, WorkoutPlanPayload } from "./types.ts";

/**
 * Exact §3.11 safe-standard slot patterns.
 */
export const SAFE_STANDARD_SLOTS: Record<FallbackSlot, readonly string[]> = {
  push: ["horizontal_push", "vertical_push", "triceps"],
  pull: ["horizontal_pull", "vertical_pull", "biceps"],
  legs: ["squat", "hinge", "lunge"],
  upper: ["horizontal_push", "horizontal_pull", "vertical_push", "biceps", "triceps"],
  lower: ["squat", "hinge", "lunge"],
  "full body": ["squat", "hinge", "horizontal_push", "horizontal_pull", "core"]
};

/** Muscle groups and pattern: stored on the row, else from the plan that used it, else the name. */
function metaForRow(row: MovementHistoryRecord, known: ReadonlyMap<string, MovementMeta>): MovementMeta {
  const inferred = inferMovementMeta(row.movement_name);
  if (row.primary_groups && row.primary_groups.length > 0) {
    return {
      pattern: inferred.pattern !== "other" ? inferred.pattern : (row.movement_pattern ?? "other"),
      primary: row.primary_groups,
      secondary: row.secondary_groups ?? []
    };
  }
  const planned = known.get(row.movement_key);
  if (planned) return { ...planned, pattern: inferred.pattern !== "other" ? inferred.pattern : planned.pattern };
  return inferred.primary.length > 0 ? inferred : { ...inferred, primary: ["core"] };
}

function workingEntries(row: MovementHistoryRecord): Array<Partial<CatalogSetEntry>> {
  const sets = (Array.isArray(row.sets) ? row.sets : []) as Array<Partial<CatalogSetEntry>>;
  const working = sets.filter((s) => s.set_type !== "warmup");
  return working.length > 0 ? working : sets;
}

/** Repeats the rep range last prescribed, or the reps last logged when there was no prescription. */
function repRangeFor(row: MovementHistoryRecord): { min: number; max: number } {
  const p = row.prescribed as { rep_min?: unknown; rep_max?: unknown } | null;
  if (p && typeof p.rep_min === "number" && typeof p.rep_max === "number" && p.rep_min >= 1 && p.rep_max >= p.rep_min) {
    return { min: p.rep_min, max: p.rep_max };
  }
  const reps = workingEntries(row).flatMap((s) => (typeof s.reps === "number" && s.reps > 0 ? [s.reps] : []));
  if (reps.length > 0) return { min: Math.min(...reps), max: Math.max(...reps) };
  return { min: 8, max: 10 };
}

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(to + "T12:00:00Z") - Date.parse(from + "T12:00:00Z")) / 86_400_000);
}

function buildMobilityFallback(day: string, goalType: GoalType): WorkoutPlanPayload {
  const movements = [
    { name: "Cat-Cow Thoracic Mobility", key: "cat cow thoracic mobility" },
    { name: "World's Greatest Stretch", key: "worlds greatest stretch" },
    { name: "90/90 Hip Switches", key: "90 90 hip switches" },
    { name: "Wall Slides", key: "wall slides" }
  ];
  return {
    source: "fallback",
    fallback_tier: "mobility_recovery",
    day,
    goal_type: goalType,
    session_type: "mobility",
    day_label: "Mobility & Stretching (Recovery Fallback)",
    day_kind: "training",
    today_target: "stretching",
    fallback_slot: "full body",
    hard_groups: [],
    est_minutes: 15,
    warmup: null,
    cardio_session: null,
    exercises: movements.map((m, idx) => ({
      movement_name: m.name,
      movement_key: m.key,
      exercise_order: idx + 1,
      category: "accessory",
      movement_pattern: "mobility",
      equipment_used: ["bodyweight"],
      load_basis: "bodyweight",
      primary_groups: ["core"],
      secondary_groups: [],
      unilateral: false,
      note: "Easy recovery flow — no strain.",
      sets: [
        {
          set_number: 1,
          set_type: "working",
          rep_min: 8,
          rep_max: 10,
          load: 0,
          load_basis: "bodyweight",
          rest_sec: 30,
          rpe_target: 4
        }
      ]
    })),
    grok_summary: "Recovery or symptom flag active — gentle mobility and stretching fallback."
  };
}

export function buildRestDayFallback(day: string, goalType: GoalType): WorkoutPlanPayload {
  return {
    source: "fallback",
    fallback_tier: "rest_day",
    day,
    goal_type: goalType,
    session_type: "rest",
    day_label: "Rest Day & Light Stretching",
    day_kind: "rest",
    today_target: "stretching",
    fallback_slot: "full body",
    hard_groups: [],
    est_minutes: 10,
    warmup: null,
    cardio_session: null,
    exercises: [
      {
        movement_name: "Gentle Full-Body Stretching",
        movement_key: "gentle full body stretching",
        exercise_order: 1,
        category: "accessory",
        movement_pattern: "mobility",
        equipment_used: ["bodyweight"],
        load_basis: "bodyweight",
        primary_groups: ["core"],
        secondary_groups: [],
        unilateral: false,
        note: "Easy breathing and range-of-motion holds.",
        sets: [
          {
            set_number: 1,
            set_type: "working",
            rep_min: 1,
            rep_max: 1,
            load: 0,
            load_basis: "bodyweight",
            rest_sec: 0,
            rpe_target: 3
          }
        ]
      }
    ],
    grok_summary: "Rest day with light stretching."
  };
}

/**
 * Resolves the load a fallback should prescribe for a past movement_history row.
 * `top_load` is 0 when the logged sets were never ticked "Done" (or were logged at 0),
 * even though the sets carry the prescribed/entered weight. For weighted movements fall
 * back to the heaviest logged working set, then the prescribed load, then the most recent
 * earlier nonzero top_load for the same movement. Never increases above logged history.
 * Returns 0 only when no nonzero load is known (UI then shows "choose load").
 */
export function resolveFallbackLoad(
  row: MovementHistoryRecord,
  allHistory: readonly MovementHistoryRecord[]
): number {
  if (row.load_basis === "bodyweight") return 0;
  if (row.top_load > 0) return row.top_load;
  const sets = (Array.isArray(row.sets) ? row.sets : []) as Array<Partial<CatalogSetEntry>>;
  const working = sets.filter((s) => s.set_type !== "warmup");
  const pool = working.length > 0 ? working : sets;
  const loggedMax = pool.reduce((m, s) => (typeof s.load === "number" && s.load > m ? s.load : m), 0);
  if (loggedMax > 0) return loggedMax;
  const prescribed = row.prescribed as { load?: unknown } | null;
  if (prescribed && typeof prescribed.load === "number" && prescribed.load > 0) return prescribed.load;
  const earlier = allHistory
    .filter((h) => h.movement_key === row.movement_key && h.top_load > 0 && h.log_id !== row.log_id)
    .filter((h) => h.date < row.date || (h.date === row.date && h.log_id < row.log_id))
    .sort((a, b) => b.date.localeCompare(a.date) || b.log_id - a.log_id)[0];
  return earlier ? earlier.top_load : 0;
}

/** The past load on today's equipment. Held, or lowered to a weight that can be loaded. */
function heldLoad(
  row: MovementHistoryRecord,
  history: readonly MovementHistoryRecord[],
  equipment: readonly EquipmentRecord[]
): number {
  return loadableWeight(
    resolveFallbackLoad(row, history),
    matchOwnedEquipment(row.equipment_used, equipment),
    row.load_basis,
    equipment
  );
}

interface HistoryContext {
  day: string;
  slot: FallbackSlot;
  goalType: GoalType;
  targetGroups: readonly CoverageGroup[];
  history: readonly MovementHistoryRecord[];
  known: ReadonlyMap<string, MovementMeta>;
  equipment: readonly EquipmentRecord[];
  policy: InjuryPolicy;
  rpeCap: number;
  maxSets: number;
  maxItems: number;
  /** Groups still recovering. Movements that train them first are left out. */
  excluded: ReadonlySet<CoverageGroup>;
  /** On an automatic fallback, only muscles that belong to today. Null for the manual menu. */
  allowed: ReadonlySet<CoverageGroup> | null;
  now: Date;
}

function hardGroupsOf(exercises: readonly PlannedExercise[], planned: readonly CoverageGroup[]): CoverageGroup[] {
  return hardAndLightGroups(
    exercises.map((e) => ({
      category: e.category,
      primary: e.primary_groups,
      secondary: e.secondary_groups,
      working_rpes: workingSetsOf(e.sets).map((s) => s.rpe_target)
    })),
    planned
  ).hard;
}

function buildHistoryCandidates(
  ctx: HistoryContext,
  windowDays: number,
  tier: "history_menu" | "widened_history"
): FallbackCandidate[] {
  const cutoffMs = ctx.now.getTime() - windowDays * 24 * 60 * 60 * 1000;
  const targetSet = new Set(ctx.targetGroups);
  const byLogId = new Map<number, MovementHistoryRecord[]>();
  for (const row of ctx.history) {
    if (row.skipped) continue;
    const rowMs = Date.parse(`${row.date}T12:00:00Z`);
    if (Number.isNaN(rowMs) || rowMs < cutoffMs) continue;
    const list = byLogId.get(row.log_id) ?? [];
    list.push(row);
    byLogId.set(row.log_id, list);
  }
  const sessions = [...byLogId.entries()]
    .map(([logId, rows]) => ({ logId, date: rows[0]!.date, rows }))
    .sort((a, b) => b.date.localeCompare(a.date) || b.logId - a.logId);

  const candidates: FallbackCandidate[] = [];
  for (const session of sessions) {
    if (candidates.length >= ctx.maxItems) break;
    const groups = new Set<CoverageGroup>();
    const built: PlannedExercise[] = [];
    for (const row of session.rows) {
      const meta = metaForRow(row, ctx.known);
      // A stretching session is not a workout to repeat (H7).
      if (isMobilityMovement(row.movement_name, meta.pattern)) continue;
      // Strictly drop movements whose equipment is no longer owned (§3.11).
      if (!isEquipmentOwned(row.equipment_used, ctx.equipment)) continue;
      if (row.pain_rating !== null && row.pain_rating <= PAIN_AVOID_MAX) continue;
      if (meta.primary.some((g) => ctx.excluded.has(g))) continue;
      if (ctx.allowed && !meta.primary.some((g) => ctx.allowed!.has(g))) continue;
      for (const g of [...meta.primary, ...meta.secondary]) groups.add(g);
      const reps = repRangeFor(row);
      const load = heldLoad(row, ctx.history, ctx.equipment); // never increased (§3.11)
      built.push({
        movement_name: row.movement_name,
        movement_key: row.movement_key,
        exercise_order: built.length + 1,
        category: built.length < 2 ? "main" : "accessory",
        movement_pattern: meta.pattern,
        equipment_used: row.equipment_used,
        load_basis: row.load_basis,
        primary_groups: [...meta.primary],
        secondary_groups: [...meta.secondary],
        unilateral: false,
        note: "From your past workout history (load held at latest logged weight).",
        sets: Array.from({ length: Math.min(Math.max(workingEntries(row).length, 1), ctx.maxSets) }, (_, idx) => ({
          set_number: idx + 1,
          set_type: "working" as const,
          rep_min: reps.min,
          rep_max: reps.max,
          load,
          load_basis: row.load_basis,
          rest_sec: 90,
          rpe_target: ctx.rpeCap
        }))
      });
    }
    const exercises = applyInjuryPolicyToExercises(built, ctx.policy, ctx.equipment);
    if (exercises.length === 0) continue;

    // A past full-body session (4+ groups) matches any day (§3.11).
    const overlaps = targetSet.size === 0 || [...groups].some((g) => targetSet.has(g));
    if (groups.size < 4 && !overlaps) continue;

    candidates.push({
      id: `${tier}-${session.logId}`,
      label: `Repeat ${session.date} (${exercises.length} movements)`,
      subtitle: exercises.map((e) => e.movement_name).slice(0, 3).join(", "),
      tier,
      plan: {
        source: "fallback",
        fallback_tier: tier,
        day: ctx.day,
        goal_type: ctx.goalType,
        session_type: ctx.goalType,
        day_label: `Past Session (${session.date})`,
        day_kind: "training",
        today_target: null,
        fallback_slot: ctx.slot,
        hard_groups: hardGroupsOf(exercises, []),
        est_minutes: Math.max(15, exercises.length * 8),
        warmup: null,
        cardio_session: null,
        exercises,
        grok_summary: `Fallback from your ${session.date} workout using currently owned equipment (RPE ≤ ${ctx.rpeCap}).`
      }
    });
  }
  return candidates;
}

export interface FallbackWarmupSettings {
  /** Owned cardio equipment name (e.g. Rogue Echo Rower), or null when none is owned. */
  cardioEquipmentName: string | null;
  maxWarmupMinutes: number;
  warmupMinSets: number;
  warmupMaxPct: number;
  warmupFromLoadLb: number;
  /** Loads the movement can actually be set to, lightest first. */
  loadsFor?: (exercise: PlannedExercise) => number[] | null;
}

/** Share of the working weight for each warm-up set, lightest first. */
export function warmupRamp(count: number, maxFirstPct: number): number[] {
  const steps = count <= 1 ? [50] : count === 2 ? [50, 75] : [40, 60, 80];
  while (steps.length < count) steps.push(85);
  return steps.map((p, i) => (i === 0 ? Math.min(p, maxFirstPct) : p));
}

/** Ramped warm-up sets before `working`. Empty when nothing lighter can be loaded. */
export function buildWarmupSets(
  working: PlannedSet,
  minSets: number,
  maxFirstPct: number,
  options: readonly number[] | null
): PlannedSet[] {
  if (minSets <= 0 || working.load_basis === "bodyweight" || working.load <= 0) return [];
  const count = Math.max(minSets, working.load >= 155 ? 3 : working.load >= 95 ? 2 : 1);
  const lighter = options?.filter((o) => o < working.load) ?? null;
  if (options && lighter!.length === 0) return [];
  const loads = warmupRamp(count, Math.min(100, Math.max(0, maxFirstPct))).map((pct) => {
    const raw = (working.load * pct) / 100;
    // The lightest loadable weight is the floor: an empty bar, or the smallest dumbbell.
    if (lighter) return lighter.filter((o) => o <= raw).pop() ?? lighter[0]!;
    const step = raw >= 2.5 ? 2.5 : 0.5;
    return Math.floor(raw / step) * step;
  });
  const distinct = minSets >= count ? loads : loads.filter((l, i) => loads.indexOf(l) === i);
  const reps = [[8, 10], [5, 6], [3, 4], [2, 3]];
  return distinct.map((load, i) => ({
    set_number: i + 1,
    set_type: "warmup" as const,
    rep_min: reps[Math.min(i, 3)]![0]!,
    rep_max: reps[Math.min(i, 3)]![1]!,
    load,
    load_basis: working.load_basis,
    rest_sec: Math.min(working.rest_sec, 60),
    rpe_target: toWholeRpe(Math.min(working.rpe_target, 5))
  }));
}

/**
 * CL-58: every major resistance fallback day opens with an initial warm-up.
 * When cardio equipment is owned, plan a 5 min warm-up on it (clamped to max_warmup_minutes)
 * AND add lighter warm-up set(s) before the first working set of the opening main lift when its
 * working load >= warmup_from_load_lb. Without cardio equipment, the warm-up set(s) alone open
 * the session (warmup stays null). Rest, mobility, and cardio-only fallbacks are not touched.
 */
export function applyFallbackWarmupOpener(
  plan: WorkoutPlanPayload,
  settings: FallbackWarmupSettings
): WorkoutPlanPayload {
  if (plan.day_kind !== "training" || plan.exercises.length === 0 || plan.today_target === "core") return plan;
  if (plan.fallback_tier === "mobility_recovery" || plan.fallback_tier === "rest_day" || plan.fallback_tier === "cardio_only") {
    return plan;
  }
  if (plan.session_type === "mobility" || plan.session_type === "recovery" || plan.session_type === "rest") return plan;

  let warmup = plan.warmup;
  if (settings.cardioEquipmentName && settings.maxWarmupMinutes > 0) {
    warmup = {
      equipment_name: settings.cardioEquipmentName,
      minutes: Math.max(1, Math.min(5, settings.maxWarmupMinutes))
    };
  }

  const exercises = plan.exercises.map((e) => ({ ...e, sets: [...e.sets] }));
  const ordered = [...exercises].sort((a, b) => a.exercise_order - b.exercise_order);
  const opening = ordered.find((e) => e.category === "main") ?? ordered[0];
  const minSets = Math.max(0, Math.floor(settings.warmupMinSets));
  if (opening && minSets > 0 && !opening.sets.some((s) => s.set_type === "warmup")) {
    const working = opening.sets.find((s) => s.set_type !== "warmup") ?? opening.sets[0];
    if (working && working.load >= settings.warmupFromLoadLb) {
      const warmups = buildWarmupSets(working, minSets, settings.warmupMaxPct, settings.loadsFor?.(opening) ?? null);
      opening.sets = [...warmups, ...opening.sets].map((s, i) => ({ ...s, set_number: i + 1 }));
    }
  }

  const est = plan.est_minutes + (warmup && !plan.warmup ? warmup.minutes : 0);
  return { ...plan, warmup, exercises, est_minutes: est };
}

function restDayCandidate(day: string, goalType: GoalType): FallbackCandidate {
  return {
    id: "rest-day-fallback",
    label: "Rest Day & Light Stretching",
    subtitle: "Fallback rest day",
    tier: "rest_day",
    plan: buildRestDayFallback(day, goalType)
  };
}

/**
 * Assembles the complete §3.11 Fallback menu in strict spec order:
 * 1. History menu (fallback_window_days, default 14)
 * 2. Widened history window (fallback_widen_to_days, default 28)
 * 3. Safe-standard template for the requested slot (or mobility if red recovery / illness)
 * 4. Cardio-only fallback when dayKind === "cardio_only"
 * 5. Rest day with stretching list if nothing else passes structural checks
 *
 * Guarantees: never calls Grok, only uses owned equipment (or bodyweight), and Start always works.
 */
export async function assembleFallbackMenu(
  db: FitnessDb,
  options: {
    day: string;
    slot: FallbackSlot;
    targetGroups?: CoverageGroup[];
    dayKind?: "training" | "cardio_only" | "rest";
    /** Set when the app picks the fallback itself: today's real session from the week schedule. */
    scheduled?: WeeklySkeletonDay;
    /** Groups trained hard too recently to train hard again today. */
    recovering?: readonly CoverageGroup[];
    now?: Date;
  }
): Promise<FallbackCandidate[]> {
  const now = options.now ?? new Date();
  const [
    equipment,
    history,
    progressions,
    calibrations,
    params,
    goals,
    injuries,
    recoveryCalls,
    logs,
    plans
  ] = await Promise.all([
    db.getAll("equipment"),
    db.getAll("movement_history"),
    db.getAll("progression_state"),
    db.getAll("calibration_results"),
    getEffectiveParameters(db),
    db.getAll("goals"),
    db.getAll("injuries"),
    db.getAll("recovery_calls"),
    db.getAll("workout_logs"),
    db.getAll("workout_plans")
  ]);

  const activeEquipment = getActiveEquipment(equipment);
  const caps = detectEquipmentCapabilities(equipment);
  const paramMap = new Map(params.map((p) => [p.definition.key, p]));

  const rpeMax = paramMap.get("rpe_max")?.value ?? 9;
  const rpeCap = toWholeRpe(Math.min(7, rpeMax)); // CL-61 whole-number RPE
  const maxSets = paramMap.get("max_sets_per_exercise")?.value ?? 6;
  const minCardioMin = paramMap.get("min_cardio_minutes")?.value ?? 15;
  const windowDays = paramMap.get("fallback_window_days")?.value ?? 14;
  const widenDays = paramMap.get("fallback_widen_to_days")?.value ?? 28;
  const menuItems = paramMap.get("fallback_menu_items")?.value ?? 5;

  const goalType: GoalType = goals.find((g) => g.is_primary && g.active)?.goal_type ?? "strength";
  const policy = buildInjuryPolicy(injuries);
  const known = movementMetaFromPlans(plans);
  const dayKind = options.dayKind ?? options.scheduled?.day_kind;
  // Red recovery and symptom stops expire: they only steer today and tomorrow.
  const isRecent = (date: string) => {
    const age = daysBetween(date, options.day);
    return age >= 0 && age <= 1;
  };

  // Check if red recovery or recent symptom stop_reason is active (§3.11 item 3)
  const latestRecovery = recoveryCalls
    .filter((r) => r.day <= options.day)
    .sort((a, b) => b.day.localeCompare(a.day) || (b.id ?? 0) - (a.id ?? 0))[0];
  const recentSymptomStop = [...logs]
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, 1)
    .some((l) => l.stop_reason === "symptom" && isRecent(l.date));

  // A rest day stays a rest day, whatever failed.
  if (dayKind === "rest") {
    return [restDayCandidate(options.day, goalType)];
  }

  if ((latestRecovery?.level === "red" && isRecent(latestRecovery.day)) || recentSymptomStop) {
    const mob = buildMobilityFallback(options.day, goalType);
    return [
      {
        id: "mobility-recovery",
        label: "Mobility & Stretching (Recovery)",
        subtitle: "Red recovery or active symptom — gentle bodyweight flow",
        tier: "mobility_recovery",
        plan: mob
      }
    ];
  }

  // Tier 4: Cardio-only day fallback (§3.11)
  if (dayKind === "cardio_only") {
    const cardioMinutes = Math.max(20, minCardioMin);
    const equipName = caps.rower?.name ?? caps.cardio?.name ?? "bodyweight";
    const cardioPlan: WorkoutPlanPayload = {
      source: "fallback",
      fallback_tier: "cardio_only",
      day: options.day,
      goal_type: goalType,
      session_type: "cardio",
      day_label: `Easy Cardio (${cardioMinutes} min)`,
      day_kind: "cardio_only",
      today_target: null,
      fallback_slot: options.slot,
      hard_groups: [],
      est_minutes: cardioMinutes,
      warmup: null,
      cardio_session: {
        equipment_name: equipName,
        minutes: cardioMinutes,
        effort: "easy",
        timing: "own_session"
      },
      exercises: [],
      grok_summary: `Cardio fallback: ${cardioMinutes} min easy effort on ${equipName}.`
    };
    return [
      {
        id: "cardio-fallback",
        label: `Easy Cardio — ${cardioMinutes} min (${equipName})`,
        subtitle: "Dedicated cardio fallback",
        tier: "cardio_only",
        plan: cardioPlan
      }
    ];
  }

  const scheduled = options.scheduled;
  const recovering = new Set(options.recovering ?? []);
  const scheduledGroups = scheduled ? [...scheduled.hard_groups, ...(scheduled.light_groups ?? [])] : [];
  const slotPatterns = scheduled ? patternsForDay(scheduled) : SAFE_STANDARD_SLOTS[options.slot];
  const targetGroups =
    options.targetGroups && options.targetGroups.length > 0
      ? options.targetGroups
      : scheduled && scheduled.hard_groups.length > 0
        ? scheduled.hard_groups
        : SAFE_STANDARD_SLOTS[options.slot].flatMap((p) => PATTERN_GROUPS[p] ?? []);

  const context: HistoryContext = {
    day: options.day,
    slot: options.slot,
    goalType,
    targetGroups,
    history,
    known,
    equipment: activeEquipment,
    policy,
    rpeCap,
    maxSets,
    maxItems: menuItems,
    excluded: recovering,
    allowed: scheduledGroups.length > 0 ? new Set(scheduledGroups) : null,
    now
  };
  // Tier 1: history inside fallback_window_days. Tier 2: a wider window when that finds nothing.
  const results = buildHistoryCandidates(context, windowDays, "history_menu");
  if (results.length === 0 && widenDays > windowDays) {
    results.push(...buildHistoryCandidates(context, widenDays, "widened_history"));
  }

  // Tier 3: Safe-standard template for the requested slot (always offered as a reliable option)
  const progMap = new Map(progressions.map((p) => [p.movement_key, p]));
  const calMap = new Map(calibrations.map((c) => [c.movement_key, c]));
  const setsCount = Math.min(3, maxSets);
  const drafts: PlannedExercise[] = [];
  for (const pattern of slotPatterns) {
    const generated = pickMovementForPattern(pattern, caps, progMap, calMap, {
      setsCount,
      repMin: pattern === "core_plank" ? 20 : 8,
      repMax: pattern === "core_plank" ? 40 : 10,
      rpeTarget: rpeCap,
      restSec: 90,
      order: drafts.length + 1
    });
    // Prefer a movement from the user's own history that matches this slot and owned equipment.
    const past = pattern.startsWith("mobility")
      ? undefined
      : history
          .filter((h) => !h.skipped && isEquipmentOwned(h.equipment_used, activeEquipment))
          .filter((h) => h.pain_rating === null || h.pain_rating > PAIN_AVOID_MAX)
          .filter((h) => metaForRow(h, known).pattern === pattern && !drafts.some((d) => d.movement_key === h.movement_key))
          .sort((a, b) => b.date.localeCompare(a.date))[0];
    if (past) {
      const meta = metaForRow(past, known);
      const reps = repRangeFor(past);
      const load = heldLoad(past, history, activeEquipment);
      drafts.push({
        ...generated,
        movement_name: past.movement_name,
        movement_key: past.movement_key,
        equipment_used: past.equipment_used,
        load_basis: past.load_basis,
        primary_groups: [...meta.primary],
        secondary_groups: [...meta.secondary],
        unilateral: false,
        note: "Safe-standard slot filled from your movement history.",
        sets: generated.sets.map((s) => ({ ...s, rep_min: reps.min, rep_max: reps.max, load, load_basis: past.load_basis }))
      });
    } else if (
      isEquipmentOwned(generated.equipment_used, activeEquipment) &&
      !drafts.some((d) => d.movement_key === generated.movement_key)
    ) {
      drafts.push(generated);
    }
  }
  const ready = drafts
    .filter((e) => !e.primary_groups.some((g) => recovering.has(g)))
    .map((e) => {
      // On an automatic fallback, muscles today only touches lightly stay easy.
      const light = scheduled && scheduled.hard_groups.length > 0 && !e.primary_groups.some((g) => scheduled.hard_groups.includes(g));
      return light
        ? { ...e, category: "accessory" as const, sets: e.sets.slice(0, 2).map((s) => ({ ...s, rpe_target: Math.min(6, s.rpe_target) })) }
        : e;
    });
  const safeExercises = applyInjuryPolicyToExercises(
    [...ready.filter((e) => e.category === "main"), ...ready.filter((e) => e.category !== "main")],
    policy,
    activeEquipment
  );

  if (safeExercises.length > 0) {
    const safePlan: WorkoutPlanPayload = {
      source: "fallback",
      fallback_tier: "safe_standard",
      day: options.day,
      goal_type: goalType,
      session_type: goalType,
      day_label: scheduled ? `${scheduled.day_label} (Safe Standard)` : `Safe Standard — ${options.slot.toUpperCase()}`,
      day_kind: "training",
      today_target: scheduled?.today_target ?? null,
      fallback_slot: options.slot,
      hard_groups: hardGroupsOf(safeExercises, scheduled?.hard_groups ?? []),
      est_minutes: Math.max(15, safeExercises.length * 8),
      warmup: null,
      cardio_session: null,
      exercises: safeExercises,
      grok_summary: `Safe-standard ${options.slot} fallback using only your owned equipment (RPE ≤ ${rpeCap}).`
    };
    results.push({
      id: `safe-standard-${options.slot}`,
      label: `Safe Standard (${options.slot})`,
      subtitle: safeExercises.map((e) => e.movement_name).join(", "),
      tier: "safe_standard",
      plan: safePlan
    });
  }

  const warmupSettings: FallbackWarmupSettings = {
    cardioEquipmentName: caps.cardio?.name ?? null,
    maxWarmupMinutes: paramMap.get("max_warmup_minutes")?.value ?? 10,
    warmupMinSets: paramMap.get("warmup_min_sets")?.enabled === false ? 0 : paramMap.get("warmup_min_sets")?.value ?? 1,
    warmupMaxPct:
      paramMap.get("warmup_max_pct_of_working_load")?.enabled === false
        ? 50
        : paramMap.get("warmup_max_pct_of_working_load")?.value ?? 50,
    warmupFromLoadLb:
      paramMap.get("warmup_from_load_lb")?.enabled === false ? 30 : paramMap.get("warmup_from_load_lb")?.value ?? 30,
    loadsFor: (ex) => warmupLoads(matchOwnedEquipment(ex.equipment_used, activeEquipment), ex.load_basis, activeEquipment)
  };
  for (const c of results) {
    c.plan = withSessionPhases(applyFallbackWarmupOpener(c.plan, warmupSettings), policy);
  }

  // Tier 5: Rest day with stretching list if nothing passed
  if (results.length === 0) {
    results.push(restDayCandidate(options.day, goalType));
  }

  return results;
}
