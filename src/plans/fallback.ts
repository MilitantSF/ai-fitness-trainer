import type { CatalogSetEntry } from "../catalog/catalog.ts";
import { FitnessDb } from "../db/client.ts";
import { toWholeRpe } from "../rpe.ts";
import type {
  BodyArea,
  CoverageGroup,
  FallbackSlot,
  GoalType
} from "../db/enums.ts";
import type {
  EquipmentRecord,
  MovementHistoryRecord
} from "../db/schema.ts";
import { getFlaggedInjuries } from "../injuries/injuries.ts";
import { getEffectiveParameters } from "../parameters/engine.ts";
import {
  detectEquipmentCapabilities,
  getActiveEquipment,
  isEquipmentOwned,
  pickMovementForPattern
} from "./fixtures.ts";
import type { FallbackCandidate, PlannedExercise, WorkoutPlanPayload } from "./types.ts";

/**
 * Exact §3.11 safe-standard slot patterns.
 */
export const SAFE_STANDARD_SLOTS: Record<FallbackSlot, readonly string[]> = {
  push: ["horizontal_push", "vertical_push", "triceps"],
  pull: ["horizontal_pull", "vertical_pull", "biceps"],
  legs: ["squat", "hinge", "lunge"],
  upper: ["horizontal_push", "horizontal_pull", "vertical_push"],
  lower: ["squat", "hinge", "lunge"],
  "full body": ["squat", "hinge", "horizontal_push", "horizontal_pull", "core"]
};

const BODY_AREA_CONFLICTS: Partial<Record<BodyArea, readonly string[]>> = {
  shoulder_l: ["horizontal_push", "vertical_push", "vertical_pull"],
  shoulder_r: ["horizontal_push", "vertical_push", "vertical_pull"],
  elbow_l: ["triceps", "biceps", "horizontal_push", "horizontal_pull"],
  elbow_r: ["triceps", "biceps", "horizontal_push", "horizontal_pull"],
  knee_l: ["squat", "lunge"],
  knee_r: ["squat", "lunge"],
  lower_back: ["hinge", "squat"],
  hip_l: ["squat", "hinge", "lunge"],
  hip_r: ["squat", "hinge", "lunge"],
  chest: ["horizontal_push"],
  upper_back: ["horizontal_pull", "vertical_pull"],
  core: ["core"]
};

function inferPatternFromName(name: string): string {
  const n = name.toLowerCase();
  if (/squat|leg press/i.test(n)) return "squat";
  if (/deadlift|rdl|hinge|bridge|hip thrust/i.test(n)) return "hinge";
  if (/lunge|split squat|step.?up/i.test(n)) return "lunge";
  if (/bench|floor press|push.?up|chest press|fly/i.test(n)) return "horizontal_push";
  if (/overhead press|shoulder press|arnold|pike/i.test(n)) return "vertical_push";
  if (/pulldown|pull.?up|chin.?up/i.test(n)) return "vertical_pull";
  if (/row/i.test(n)) return "horizontal_pull";
  if (/tricep|pushdown|skull/i.test(n)) return "triceps";
  if (/curl|bicep/i.test(n)) return "biceps";
  if (/calf|calves/i.test(n)) return "calves";
  return "core";
}

function inferGroupsForPattern(pattern: string): CoverageGroup[] {
  switch (pattern) {
    case "horizontal_push":
      return ["chest", "triceps"];
    case "vertical_push":
      return ["shoulders", "triceps"];
    case "triceps":
      return ["triceps"];
    case "horizontal_pull":
    case "vertical_pull":
      return ["upper_back_lats", "biceps"];
    case "biceps":
      return ["biceps"];
    case "squat":
    case "lunge":
      return ["quads", "glutes"];
    case "hinge":
      return ["hamstrings", "glutes"];
    case "calves":
      return ["calves"];
    default:
      return ["core"];
  }
}

function conflictsWithInjuries(
  pattern: string,
  flaggedAreas: ReadonlySet<BodyArea>
): boolean {
  for (const area of flaggedAreas) {
    const blockedPatterns = BODY_AREA_CONFLICTS[area];
    if (blockedPatterns && blockedPatterns.includes(pattern)) {
      return true;
    }
  }
  return false;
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

function buildHistoryCandidates(
  windowDays: number,
  maxItems: number,
  targetGroups: readonly CoverageGroup[],
  allHistory: readonly MovementHistoryRecord[],
  activeEquipment: readonly EquipmentRecord[],
  flaggedAreas: ReadonlySet<BodyArea>,
  rpeCap: number,
  maxSets: number,
  day: string,
  goalType: GoalType,
  slot: FallbackSlot,
  tier: "history_menu" | "widened_history",
  now: Date
): FallbackCandidate[] {
  const cutoffMs = now.getTime() - windowDays * 24 * 60 * 60 * 1000;
  const targetSet = new Set(targetGroups);

  // Group completed history records by log_id
  const byLogId = new Map<number, MovementHistoryRecord[]>();
  for (const row of allHistory) {
    if (row.skipped) continue;
    const rowMs = Date.parse(`${row.date}T12:00:00Z`);
    if (Number.isNaN(rowMs) || rowMs < cutoffMs) continue;
    const list = byLogId.get(row.log_id) ?? [];
    list.push(row);
    byLogId.set(row.log_id, list);
  }

  const sessions = [...byLogId.entries()]
    .map(([logId, rows]) => ({
      logId,
      date: rows[0]!.date,
      rows
    }))
    .sort((a, b) => b.date.localeCompare(a.date) || b.logId - a.logId);

  const candidates: FallbackCandidate[] = [];

  for (const session of sessions) {
    if (candidates.length >= maxItems) break;

    const sessionGroups = new Set<CoverageGroup>();
    const validExercises: PlannedExercise[] = [];

    for (const row of session.rows) {
      // Strictly drop movements whose equipment is no longer owned (§3.11)
      if (!isEquipmentOwned(row.equipment_used, activeEquipment)) {
        continue;
      }
      const pattern = inferPatternFromName(row.movement_name);
      // Drop movements conflicting with active injury/pain area (§3.11)
      if (conflictsWithInjuries(pattern, flaggedAreas)) {
        continue;
      }
      if (row.pain_rating !== null && row.pain_rating <= 6) {
        continue;
      }

      const groups = inferGroupsForPattern(pattern);
      for (const g of groups) sessionGroups.add(g);

      const setsCount = Math.min(Math.max(row.sets.length, 1), maxSets);
      validExercises.push({
        movement_name: row.movement_name,
        movement_key: row.movement_key,
        exercise_order: validExercises.length + 1,
        category: validExercises.length < 2 ? "main" : "accessory",
        movement_pattern: pattern,
        equipment_used: row.equipment_used,
        load_basis: row.load_basis,
        primary_groups: groups,
        secondary_groups: [],
        unilateral: false,
        note: "From your past workout history (load held at latest logged weight).",
        sets: Array.from({ length: setsCount }, (_, idx) => ({
          set_number: idx + 1,
          set_type: "working",
          rep_min: 8,
          rep_max: 10,
          load: resolveFallbackLoad(row, allHistory), // never increased (§3.11)
          load_basis: row.load_basis,
          rest_sec: 90,
          rpe_target: rpeCap
        }))
      });
    }

    if (validExercises.length === 0) continue;

    // Match by muscle-group profile; a past full-body session (>= 4 distinct groups) matches any day (§3.11)
    const isFullBody = sessionGroups.size >= 4;
    const overlapsTarget =
      targetSet.size === 0 || [...sessionGroups].some((g) => targetSet.has(g));
    if (!isFullBody && !overlapsTarget) {
      continue;
    }

    const plan: WorkoutPlanPayload = {
      source: "fallback",
      fallback_tier: tier,
      day,
      goal_type: goalType,
      session_type: goalType,
      day_label: `Past Session (${session.date})`,
      day_kind: "training",
      today_target: null,
      fallback_slot: slot,
      hard_groups: [...sessionGroups],
      est_minutes: Math.max(15, validExercises.length * 8),
      warmup: null,
      cardio_session: null,
      exercises: validExercises,
      grok_summary: `Fallback from your ${session.date} workout using currently owned equipment (RPE ≤ ${rpeCap}).`
    };

    candidates.push({
      id: `${tier}-${session.logId}`,
      label: `Repeat ${session.date} (${validExercises.length} movements)`,
      subtitle: validExercises.map((e) => e.movement_name).slice(0, 3).join(", "),
      tier,
      plan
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
  if (plan.day_kind !== "training" || plan.exercises.length === 0) return plan;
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
    if (
      working &&
      working.load_basis !== "bodyweight" &&
      working.load >= settings.warmupFromLoadLb &&
      working.load > 0
    ) {
      const pct = Math.min(100, Math.max(0, settings.warmupMaxPct));
      let load = Math.floor((working.load * pct) / 100 / 2.5) * 2.5;
      if (load <= 0) load = Math.floor(((working.load * pct) / 100) * 2) / 2;
      const warmups = Array.from({ length: minSets }, (_, i) => ({
        set_number: i + 1,
        set_type: "warmup" as const,
        rep_min: Math.max(working.rep_min, 8),
        rep_max: Math.max(working.rep_max, 10),
        load,
        load_basis: working.load_basis,
        rest_sec: Math.min(working.rest_sec, 60),
        rpe_target: toWholeRpe(Math.min(working.rpe_target, 5))
      }));
      const rest = opening.sets.map((s, i) => ({ ...s, set_number: minSets + i + 1 }));
      opening.sets = [...warmups, ...rest];
    }
  }

  const est = plan.est_minutes + (warmup && !plan.warmup ? warmup.minutes : 0);
  return { ...plan, warmup, exercises, est_minutes: est };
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
    flaggedInjuries,
    recoveryCalls,
    logs
  ] = await Promise.all([
    db.getAll("equipment"),
    db.getAll("movement_history"),
    db.getAll("progression_state"),
    db.getAll("calibration_results"),
    getEffectiveParameters(db),
    db.getAll("goals"),
    getFlaggedInjuries(db),
    db.getAll("recovery_calls"),
    db.getAll("workout_logs")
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
  const flaggedAreas = new Set<BodyArea>(flaggedInjuries.map((i) => i.body_area));

  // Check if red recovery or recent symptom stop_reason is active (§3.11 item 3)
  const latestRecovery = [...recoveryCalls].sort((a, b) => b.day.localeCompare(a.day))[0];
  const recentSymptomStop = [...logs]
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, 1)
    .some((l) => l.stop_reason === "symptom");

  if (latestRecovery?.level === "red" || recentSymptomStop) {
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
  if (options.dayKind === "cardio_only") {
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

  const targetGroups =
    options.targetGroups && options.targetGroups.length > 0
      ? options.targetGroups
      : SAFE_STANDARD_SLOTS[options.slot].flatMap((p) => inferGroupsForPattern(p));

  const results: FallbackCandidate[] = [];

  // Tier 1: History menu (last fallback_window_days)
  const tier1 = buildHistoryCandidates(
    windowDays,
    menuItems,
    targetGroups,
    history,
    activeEquipment,
    flaggedAreas,
    rpeCap,
    maxSets,
    options.day,
    goalType,
    options.slot,
    "history_menu",
    now
  );
  results.push(...tier1);

  // Tier 2: Widen to fallback_widen_to_days if Tier 1 had no matches
  if (results.length === 0 && widenDays > windowDays) {
    const tier2 = buildHistoryCandidates(
      widenDays,
      menuItems,
      targetGroups,
      history,
      activeEquipment,
      flaggedAreas,
      rpeCap,
      maxSets,
      options.day,
      goalType,
      options.slot,
      "widened_history",
      now
    );
    results.push(...tier2);
  }

  // Tier 3: Safe-standard template for the requested slot (always offered as a reliable option)
  const progMap = new Map(progressions.map((p) => [p.movement_key, p]));
  const calMap = new Map(calibrations.map((c) => [c.movement_key, c]));
  const setsCount = Math.min(3, maxSets);
  const slotPatterns = SAFE_STANDARD_SLOTS[options.slot];

  const safeExercises: PlannedExercise[] = [];
  for (const pattern of slotPatterns) {
    if (conflictsWithInjuries(pattern, flaggedAreas)) {
      continue;
    }

    // Prefer a movement from the user's catalog matching this pattern & currently owned equipment
    const catalogMatch = history
      .filter((h) => !h.skipped && isEquipmentOwned(h.equipment_used, activeEquipment))
      .filter((h) => inferPatternFromName(h.movement_name) === pattern)
      .sort((a, b) => b.date.localeCompare(a.date))[0];

    if (catalogMatch) {
      safeExercises.push({
        movement_name: catalogMatch.movement_name,
        movement_key: catalogMatch.movement_key,
        exercise_order: safeExercises.length + 1,
        category: safeExercises.length < 2 ? "main" : "accessory",
        movement_pattern: pattern,
        equipment_used: catalogMatch.equipment_used,
        load_basis: catalogMatch.load_basis,
        primary_groups: inferGroupsForPattern(pattern),
        secondary_groups: [],
        unilateral: false,
        note: "Safe-standard slot filled from your movement history.",
        sets: Array.from({ length: setsCount }, (_, idx) => ({
          set_number: idx + 1,
          set_type: "working",
          rep_min: 8,
          rep_max: 10,
          load: resolveFallbackLoad(catalogMatch, history),
          load_basis: catalogMatch.load_basis,
          rest_sec: 90,
          rpe_target: rpeCap
        }))
      });
    } else {
      const generated = pickMovementForPattern(pattern, caps, progMap, calMap, {
        setsCount,
        repMin: 8,
        repMax: 10,
        rpeTarget: rpeCap,
        restSec: 90,
        order: safeExercises.length + 1
      });
      if (isEquipmentOwned(generated.equipment_used, activeEquipment)) {
        safeExercises.push(generated);
      }
    }
  }

  if (safeExercises.length > 0) {
    const safePlan: WorkoutPlanPayload = {
      source: "fallback",
      fallback_tier: "safe_standard",
      day: options.day,
      goal_type: goalType,
      session_type: goalType,
      day_label: `Safe Standard — ${options.slot.toUpperCase()}`,
      day_kind: "training",
      today_target: null,
      fallback_slot: options.slot,
      hard_groups: [...new Set(safeExercises.flatMap((e) => e.primary_groups))],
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
      paramMap.get("warmup_from_load_lb")?.enabled === false ? 30 : paramMap.get("warmup_from_load_lb")?.value ?? 30
  };
  for (const c of results) {
    c.plan = applyFallbackWarmupOpener(c.plan, warmupSettings);
  }

  // Tier 5: Rest day with stretching list if nothing passed
  if (results.length === 0) {
    const rest = buildRestDayFallback(options.day, goalType);
    results.push({
      id: "rest-day-fallback",
      label: "Rest Day & Light Stretching",
      subtitle: "Fallback rest day",
      tier: "rest_day",
      plan: rest
    });
  }

  return results;
}
