import { normalizeMovementKey } from "../catalog/catalog.ts";
import { toWholeRpe } from "../rpe.ts";
import { FitnessDb } from "../db/client.ts";
import {
  COVERAGE_GROUPS,
  type CoverageGroup,
  FallbackSlot,
  GoalType,
  LoadBasis
} from "../db/enums.ts";
import type {
  CalibrationResultRecord,
  EquipmentRecord,
  ProgressionStateRecord,
  WorkoutPlanRecord
} from "../db/schema.ts";
import { getEffectiveParameters } from "../parameters/engine.ts";
import { getSkeletonTemplateForSplit, WEEKDAYS } from "./splits.ts";
import type {
  PlannedExercise,
  PlannedWarmup,
  WeeklySkeletonDay,
  WorkoutPlanPayload
} from "./types.ts";

export interface EquipmentCapabilities {
  active: EquipmentRecord[];
  barbell: EquipmentRecord | null;
  dumbbells: EquipmentRecord | null;
  cable: EquipmentRecord | null;
  pullup: EquipmentRecord | null;
  bench: EquipmentRecord | null;
  rower: EquipmentRecord | null;
  cardio: EquipmentRecord | null;
}

export function getActiveEquipment(all: readonly EquipmentRecord[]): EquipmentRecord[] {
  return all.filter((e) => e.removed_at === null);
}

/**
 * Verifies that every item in equipmentUsed is either "bodyweight" or matches an
 * active owned equipment entry (case-insensitive normalized name, V05).
 */
export function isEquipmentOwned(
  equipmentUsed: readonly string[],
  activeEquipment: readonly EquipmentRecord[]
): boolean {
  const owned = new Set(activeEquipment.map((e) => normalizeMovementKey(e.name)));
  return equipmentUsed.every((item) => {
    const norm = normalizeMovementKey(item);
    return norm === "bodyweight" || owned.has(norm);
  });
}

export function detectEquipmentCapabilities(
  allEquipment: readonly EquipmentRecord[]
): EquipmentCapabilities {
  const active = getActiveEquipment(allEquipment);
  const find = (re: RegExp) => active.find((e) => re.test(e.name)) ?? null;

  const rower = active.find((e) => e.is_cardio && /row/i.test(e.name)) ?? find(/rower|rowing/i);
  const cardio = rower ?? active.find((e) => e.is_cardio) ?? null;

  return {
    active,
    barbell: find(/barbell|ohio bar|transformer bar|squat bar/i),
    dumbbells: find(/dumbbell|db/i),
    cable: find(/cable|functional trainer|fm-6|pulldown|stack/i),
    pullup: find(/pull-?up|crossmember|xm-43|chin-?up/i),
    bench: find(/bench/i),
    rower,
    cardio
  };
}

export function pickMovementForPattern(
  pattern: string,
  caps: EquipmentCapabilities,
  progressionMap: ReadonlyMap<string, ProgressionStateRecord>,
  calibrationMap: ReadonlyMap<string, CalibrationResultRecord>,
  opts: {
    setsCount: number;
    repMin: number;
    repMax: number;
    rpeTarget: number;
    restSec: number;
    order: number;
  }
): PlannedExercise {
  let name: string;
  let equipmentUsed: string[];
  let loadBasis: LoadBasis;
  let category: "main" | "accessory" = "main";
  let primary: CoverageGroup[];
  let secondary: CoverageGroup[] = [];
  let unilateral = false;
  let defaultLoad = 0;

  switch (pattern) {
    case "horizontal_push":
      if (caps.dumbbells) {
        name = caps.bench ? "Dumbbell Bench Press" : "Dumbbell Floor Press";
        equipmentUsed = caps.bench ? [caps.dumbbells.name, caps.bench.name] : [caps.dumbbells.name];
        loadBasis = "per_hand";
        defaultLoad = caps.dumbbells.load_options_lb?.[1] ?? 20;
      } else if (caps.barbell) {
        name = caps.bench ? "Barbell Bench Press" : "Barbell Floor Press";
        equipmentUsed = caps.bench ? [caps.barbell.name, caps.bench.name] : [caps.barbell.name];
        loadBasis = "total";
        defaultLoad = 65;
      } else {
        name = "Push-Up";
        equipmentUsed = ["bodyweight"];
        loadBasis = "bodyweight";
      }
      primary = ["chest"];
      secondary = ["triceps", "shoulders"];
      break;

    case "vertical_push":
      if (caps.dumbbells) {
        name = "Dumbbell Overhead Press";
        equipmentUsed = [caps.dumbbells.name];
        loadBasis = "per_hand";
        defaultLoad = caps.dumbbells.load_options_lb?.[0] ?? 15;
      } else if (caps.barbell) {
        name = "Barbell Overhead Press";
        equipmentUsed = [caps.barbell.name];
        loadBasis = "total";
        defaultLoad = 45;
      } else {
        name = "Pike Push-Up";
        equipmentUsed = ["bodyweight"];
        loadBasis = "bodyweight";
      }
      primary = ["shoulders"];
      secondary = ["triceps"];
      break;

    case "triceps":
      category = "accessory";
      if (caps.cable) {
        name = "Cable Triceps Pushdown";
        equipmentUsed = [caps.cable.name];
        loadBasis = "total";
        defaultLoad = 30;
      } else if (caps.dumbbells) {
        name = "Dumbbell Overhead Triceps Extension";
        equipmentUsed = [caps.dumbbells.name];
        loadBasis = "per_hand";
        defaultLoad = caps.dumbbells.load_options_lb?.[0] ?? 15;
      } else {
        name = "Close-Grip Push-Up";
        equipmentUsed = ["bodyweight"];
        loadBasis = "bodyweight";
      }
      primary = ["triceps"];
      secondary = ["chest"];
      break;

    case "horizontal_pull":
      if (caps.dumbbells) {
        name = "One-Arm Dumbbell Row";
        equipmentUsed = [caps.dumbbells.name];
        loadBasis = "per_hand";
        unilateral = true;
        defaultLoad = caps.dumbbells.load_options_lb?.[2] ?? 25;
      } else if (caps.cable) {
        name = "Seated Cable Row";
        equipmentUsed = [caps.cable.name];
        loadBasis = "total";
        defaultLoad = 50;
      } else if (caps.barbell) {
        name = "Barbell Bent-Over Row";
        equipmentUsed = [caps.barbell.name];
        loadBasis = "total";
        defaultLoad = 65;
      } else {
        name = "Inverted Bodyweight Row";
        equipmentUsed = ["bodyweight"];
        loadBasis = "bodyweight";
      }
      primary = ["upper_back_lats"];
      secondary = ["biceps"];
      break;

    case "vertical_pull":
      if (caps.cable) {
        name = "Cable Lat Pulldown";
        equipmentUsed = [caps.cable.name];
        loadBasis = "total";
        defaultLoad = 60;
      } else if (caps.pullup) {
        name = "Pull-Up";
        equipmentUsed = [caps.pullup.name];
        loadBasis = "bodyweight";
      } else {
        name = "Bodyweight Superman Pull";
        equipmentUsed = ["bodyweight"];
        loadBasis = "bodyweight";
      }
      primary = ["upper_back_lats"];
      secondary = ["biceps"];
      break;

    case "biceps":
      category = "accessory";
      if (caps.dumbbells) {
        name = "Dumbbell Biceps Curl";
        equipmentUsed = [caps.dumbbells.name];
        loadBasis = "per_hand";
        defaultLoad = caps.dumbbells.load_options_lb?.[1] ?? 15;
      } else if (caps.cable) {
        name = "Cable Biceps Curl";
        equipmentUsed = [caps.cable.name];
        loadBasis = "total";
        defaultLoad = 25;
      } else {
        name = "Isometric Towel Curl";
        equipmentUsed = ["bodyweight"];
        loadBasis = "bodyweight";
      }
      primary = ["biceps"];
      break;

    case "squat":
      if (caps.dumbbells) {
        name = "Dumbbell Goblet Squat";
        equipmentUsed = [caps.dumbbells.name];
        loadBasis = "total";
        defaultLoad = caps.dumbbells.load_options_lb?.[2] ?? 30;
      } else if (caps.barbell) {
        name = "Barbell Back Squat";
        equipmentUsed = [caps.barbell.name];
        loadBasis = "total";
        defaultLoad = 95;
      } else {
        name = "Bodyweight Squat";
        equipmentUsed = ["bodyweight"];
        loadBasis = "bodyweight";
      }
      primary = ["quads", "glutes"];
      secondary = ["core"];
      break;

    case "hinge":
      if (caps.dumbbells) {
        name = "Dumbbell Romanian Deadlift";
        equipmentUsed = [caps.dumbbells.name];
        loadBasis = "per_hand";
        defaultLoad = caps.dumbbells.load_options_lb?.[2] ?? 25;
      } else if (caps.barbell) {
        name = "Barbell Romanian Deadlift";
        equipmentUsed = [caps.barbell.name];
        loadBasis = "total";
        defaultLoad = 95;
      } else {
        name = "Single-Leg Glute Bridge";
        equipmentUsed = ["bodyweight"];
        loadBasis = "bodyweight";
        unilateral = true;
      }
      primary = ["hamstrings", "glutes"];
      secondary = ["core"];
      break;

    case "lunge":
      category = "accessory";
      if (caps.dumbbells) {
        name = "Dumbbell Split Squat";
        equipmentUsed = [caps.dumbbells.name];
        loadBasis = "per_hand";
        unilateral = true;
        defaultLoad = caps.dumbbells.load_options_lb?.[1] ?? 15;
      } else {
        name = "Bodyweight Split Squat";
        equipmentUsed = ["bodyweight"];
        loadBasis = "bodyweight";
        unilateral = true;
      }
      primary = ["quads", "glutes"];
      secondary = ["calves"];
      break;

    case "calves":
      category = "accessory";
      if (caps.dumbbells) {
        name = "Standing Dumbbell Calf Raise";
        equipmentUsed = [caps.dumbbells.name];
        loadBasis = "per_hand";
        defaultLoad = caps.dumbbells.load_options_lb?.[2] ?? 25;
      } else {
        name = "Standing Bodyweight Calf Raise";
        equipmentUsed = ["bodyweight"];
        loadBasis = "bodyweight";
      }
      primary = ["calves"];
      break;

    case "core":
    default:
      category = "accessory";
      name = "Dead Bug";
      equipmentUsed = ["bodyweight"];
      loadBasis = "bodyweight";
      primary = ["core"];
      break;
  }

  const key = normalizeMovementKey(name);
  const prog = progressionMap.get(key);
  const cal = calibrationMap.get(key);
  const resolvedLoad =
    loadBasis === "bodyweight"
      ? 0
      : prog?.next_suggested_load ?? prog?.last_load ?? cal?.load ?? defaultLoad;

  const sets = Array.from({ length: opts.setsCount }, (_, i) => ({
    set_number: i + 1,
    set_type: "working" as const,
    rep_min: opts.repMin,
    rep_max: opts.repMax,
    load: resolvedLoad,
    load_basis: loadBasis,
    rest_sec: opts.restSec,
    rpe_target: opts.rpeTarget
  }));

  return {
    movement_name: name,
    movement_key: key,
    exercise_order: opts.order,
    category,
    movement_pattern: pattern,
    equipment_used: equipmentUsed,
    load_basis: loadBasis,
    primary_groups: primary,
    secondary_groups: secondary,
    unilateral,
    note: null,
    sets
  };
}

/**
 * Builds the dedicated one-time Calibration Workout (§4.2):
 * 6 light submaximal compound movements chosen from user's typed equipment covering
 * push, pull, hinge, squat, and core, with an RPE 6–7 cap.
 */
export async function buildCalibrationWorkout(
  db: FitnessDb,
  day: string
): Promise<WorkoutPlanPayload> {
  const [equipment, goals] = await Promise.all([db.getAll("equipment"), db.getAll("goals")]);
  const caps = detectEquipmentCapabilities(equipment);
  const emptyProg = new Map<string, ProgressionStateRecord>();
  const emptyCal = new Map<string, CalibrationResultRecord>();

  const patterns = [
    "squat",
    "horizontal_push",
    "horizontal_pull",
    "hinge",
    "vertical_push",
    "vertical_pull",
    "core"
  ];

  const exercises = patterns.map((pattern, idx) =>
    pickMovementForPattern(pattern, caps, emptyProg, emptyCal, {
      setsCount: 2,
      repMin: 8,
      repMax: 10,
      rpeTarget: 7, // RPE 6-7 cap (§4.2); CL-61 whole-number RPE
      restSec: 90,
      order: idx + 1
    })
  );

  const primaryGoal: GoalType = goals.find((g) => g.is_primary && g.active)?.goal_type ?? "strength";

  return {
    source: "calibration",
    day,
    goal_type: primaryGoal,
    session_type: "full_body",
    day_label: "Calibration Session",
    day_kind: "training",
    today_target: null,
    fallback_slot: "full body",
    hard_groups: ["quads", "hamstrings", "glutes", "chest", "upper_back_lats", "shoulders", "core"],
    est_minutes: 30,
    warmup: null,
    cardio_session: null,
    exercises,
    grok_summary:
      "Light submaximal calibration (RPE 6–7 cap) across push, pull, hinge, squat, and core to establish your starting loads."
  };
}

function getMondayOfWeek(dateStr: string): Date {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(y!, (m ?? 1) - 1, d ?? 1);
  const dayOfWeek = dt.getDay(); // 0=Sun..6=Sat
  const diffToMon = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
  dt.setDate(dt.getDate() + diffToMon);
  return dt;
}

function formatYmd(dt: Date): string {
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, "0");
  const d = String(dt.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/**
 * CL-47 / CL-52: offline weekly splits follow the profile's available training days per week
 * and preferred_split (see src/plans/splits.ts). Defaults: 3 days PPL · 4 days PPL + Full Body ·
 * 5 days PPL + Upper/Lower · 6 days PPL × 2.
 */

export const DEFAULT_FIXTURE_DAYS_PER_WEEK = 3;

/** CL-47: clamp profile available_days_per_week to 3..6, falling back to 3 when unset. */
export function normalizeAvailableDaysPerWeek(value: number | null | undefined): 3 | 4 | 5 | 6 {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_FIXTURE_DAYS_PER_WEEK;
  const rounded = Math.round(value);
  if (rounded <= 3) return 3;
  if (rounded >= 6) return 6;
  return rounded as 4 | 5;
}

export function buildWeeklyFixtureSkeleton(
  trainingDay: string,
  availableDaysPerWeek?: number | null,
  preferredSplit?: string | null,
  targetMuscleGroups?: readonly CoverageGroup[] | null
): WeeklySkeletonDay[] {
  const mon = getMondayOfWeek(trainingDay);
  const split = getSkeletonTemplateForSplit(availableDaysPerWeek, preferredSplit);

  const skeleton = split.map((entry, idx) => {
    const dt = new Date(mon);
    dt.setDate(mon.getDate() + idx);
    return {
      ...entry,
      hard_groups: [...entry.hard_groups],
      weekday: WEEKDAYS[idx]!,
      date: formatYmd(dt)
    };
  });
  return applyTargetMuscleFocus(skeleton, targetMuscleGroups);
}

function circularFullDaysBetween(i: number, j: number): number {
  const d = Math.abs(i - j);
  return Math.min(d, 7 - d) - 1;
}

/**
 * CL-54: target muscle focus. Each selected target group gets exactly 2 hard sessions per week
 * (spaced >= 2 full calendar days apart including the Sunday -> Monday wrap), and no muscle group
 * is hard more than 2x per week. Adds the group to a second spaced training day when it is hard
 * fewer than 2 times; trims to 2 when it is hard more than 2 times.
 */
export function applyTargetMuscleFocus(
  skeleton: WeeklySkeletonDay[],
  targetMuscleGroups?: readonly CoverageGroup[] | null
): WeeklySkeletonDay[] {
  const out = skeleton.map((d) => ({ ...d, hard_groups: [...d.hard_groups] }));
  const trainingIdx = out.map((d, i) => (d.day_kind === "training" ? i : -1)).filter((i) => i >= 0);
  const hardIdx = (g: CoverageGroup) => trainingIdx.filter((i) => out[i]!.hard_groups.includes(g));
  const okWith = (g: CoverageGroup, cand: number) =>
    hardIdx(g).every((i) => circularFullDaysBetween(i, cand) >= 2);

  for (const g of new Set(targetMuscleGroups ?? [])) {
    let guard = 0;
    while (hardIdx(g).length < 2 && guard++ < 3) {
      const cand = trainingIdx.find((i) => !out[i]!.hard_groups.includes(g) && okWith(g, i));
      if (cand === undefined) break;
      out[cand]!.hard_groups.push(g);
    }
  }
  // Cap: never more than 2 hard sessions per week for any muscle group.
  for (const g of COVERAGE_GROUPS) {
    const idx = hardIdx(g);
    for (const i of idx.slice(2)) {
      out[i]!.hard_groups = out[i]!.hard_groups.filter((x) => x !== g);
    }
  }
  return out;
}

/** CL-54: target muscle groups from the active goal record. */
async function activeTargetMuscles(db: FitnessDb): Promise<CoverageGroup[]> {
  const goals = await db.getAll("goals");
  const active = goals.find((g) => g.active && g.is_primary) ?? goals.find((g) => g.active) ?? goals[0];
  return active?.target_muscle_groups ?? [];
}

function sameSkeleton(a: WeeklySkeletonDay[] | undefined, b: WeeklySkeletonDay[]): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b);
}

/**
 * CL-47: keep a cached fixture plan's weekly skeleton in sync with the profile's current
 * available_days_per_week, so the Home calendar strip reflects Profile/Settings changes
 * made after the plan was generated.
 */
async function syncFixtureSkeletonToProfile(
  db: FitnessDb,
  planRecord: WorkoutPlanRecord,
  payload: WorkoutPlanPayload,
  day: string,
  availableDaysPerWeek: number | null | undefined,
  preferredSplit?: string | null,
  targetMuscles?: readonly CoverageGroup[] | null
): Promise<void> {
  if (payload.source !== "fixture") return;
  const skeleton = buildWeeklyFixtureSkeleton(day, availableDaysPerWeek, preferredSplit, targetMuscles);
  if (sameSkeleton(payload.weekly_skeleton, skeleton)) return;
  payload.weekly_skeleton = skeleton;
  const today = skeleton.find((d) => d.date === day);
  if (today) {
    const isRest = today.day_kind === "rest";
    // CL-51: never relabel a generated stretching session or a rest day as a workout.
    if (payload.session_type === "mobility" || payload.session_type === "rest") {
      planRecord.plan_json = payload;
      await db.put("workout_plans", planRecord);
      return;
    }
    const label = isRest ? "Light Full Body (Fixture)" : `${today.day_label} (Fixture)`;
    payload.day_label = label;
    planRecord.day_label = label;
  }
  planRecord.plan_json = payload;
  await db.put("workout_plans", planRecord);
}

/**
 * CL-47: re-sync every cached fixture plan's weekly skeleton after the profile's
 * available training days change (called when the Profile step is saved).
 */
export async function syncCachedFixtureSkeletonsToProfile(db: FitnessDb): Promise<number> {
  const [plans, profiles] = await Promise.all([db.getAll("workout_plans"), db.getAll("profile")]);
  const days = profiles[0]?.available_days_per_week;
  const split = profiles[0]?.preferred_split;
  const targetMuscles = await activeTargetMuscles(db);
  let updated = 0;
  for (const plan of plans) {
    const payload = plan.plan_json as WorkoutPlanPayload | null;
    if (!payload || payload.source !== "fixture") continue;
    const before = JSON.stringify(payload.weekly_skeleton ?? null);
    await syncFixtureSkeletonToProfile(db, plan, payload, plan.date, days, split, targetMuscles);
    if (JSON.stringify(payload.weekly_skeleton ?? null) !== before) updated++;
  }
  return updated;
}

const SLOT_PATTERNS: Record<FallbackSlot, string[]> = {
  push: ["horizontal_push", "vertical_push", "triceps", "core"],
  pull: ["horizontal_pull", "vertical_pull", "biceps", "core"],
  legs: ["squat", "hinge", "lunge", "calves"],
  upper: ["horizontal_push", "horizontal_pull", "vertical_push", "vertical_pull"],
  lower: ["squat", "hinge", "lunge", "core"],
  "full body": ["squat", "hinge", "horizontal_push", "horizontal_pull", "core"]
};

/**
 * Generates and persists (or returns existing active) Phase 1 fixture plan for the open
 * training day (§1.2, §5.5). Uses only owned equipment or bodyweight and reads live
 * parameters and progression state.
 */
export async function getOrCreateDailyFixturePlan(
  db: FitnessDb,
  day: string
): Promise<{ planRecord: WorkoutPlanRecord; payload: WorkoutPlanPayload }> {
  const existingForDay = await db.getByIndex("workout_plans", "date", day);
  const activeExisting = existingForDay.find(
    (p) => p.state !== "rejected" && p.state !== "skipped"
  );
  if (activeExisting && activeExisting.plan_json) {
    const cachedPayload = activeExisting.plan_json as WorkoutPlanPayload;
    // CL-51: older fixture caches served a "Light Full Body (Fixture)" on scheduled rest
    // days. Convert an unstarted one into a proper rest day (no Start button on rest days).
    if (
      cachedPayload.source === "fixture" &&
      cachedPayload.day_label === "Light Full Body (Fixture)" &&
      activeExisting.state === "validated"
    ) {
      const restSkeleton = buildWeeklyFixtureSkeleton(day, (await db.getAll("profile"))[0]?.available_days_per_week,
        (await db.getAll("profile"))[0]?.preferred_split,
        await activeTargetMuscles(db)
      );
      const restToday = restSkeleton.find((d) => d.date === day);
      if (restToday?.day_kind === "rest") {
        const restPayload = buildRestDayFixturePayload(day, cachedPayload.goal_type, restSkeleton);
        activeExisting.plan_json = restPayload;
        activeExisting.session_type = "rest";
        activeExisting.day_kind = "rest";
        activeExisting.day_label = restPayload.day_label;
        activeExisting.est_minutes = restPayload.est_minutes;
        activeExisting.grok_summary = restPayload.grok_summary;
        await db.put("workout_plans", activeExisting);
        return { planRecord: activeExisting, payload: restPayload };
      }
    }
    const cachedProfiles = await db.getAll("profile");
    await syncFixtureSkeletonToProfile(
      db,
      activeExisting,
      cachedPayload,
      day,
      cachedProfiles[0]?.available_days_per_week,
      cachedProfiles[0]?.preferred_split,
      await activeTargetMuscles(db)
    );
    return {
      planRecord: activeExisting,
      payload: cachedPayload
    };
  }

  const [equipment, goals, params, progressions, calibrations, profiles] = await Promise.all([
    db.getAll("equipment"),
    db.getAll("goals"),
    getEffectiveParameters(db),
    db.getAll("progression_state"),
    db.getAll("calibration_results"),
    db.getAll("profile")
  ]);

  const caps = detectEquipmentCapabilities(equipment);
  const progMap = new Map(progressions.map((p) => [p.movement_key, p]));
  const calMap = new Map(calibrations.map((c) => [c.movement_key, c]));
  const paramMap = new Map(params.map((p) => [p.definition.key, p]));

  const rpeMax = paramMap.get("rpe_max")?.value ?? 9;
  const maxSets = paramMap.get("max_sets_per_exercise")?.value ?? 6;
  const maxWarmupMin = paramMap.get("max_warmup_minutes")?.value ?? 10;

  const primaryGoal: GoalType = goals.find((g) => g.is_primary && g.active)?.goal_type ?? "strength";
  const skeleton = buildWeeklyFixtureSkeleton(day, profiles[0]?.available_days_per_week, profiles[0]?.preferred_split, await activeTargetMuscles(db));
  const todaySkeleton = skeleton.find((d) => d.date === day) ?? skeleton[0]!;

  // CL-51: a scheduled rest day is a real rest day — no programmed workout and no
  // "Start Today's Workout". The user may optionally generate a stretching session,
  // or add an extra training day via Day Override (soft ceiling 6 days).
  const isRest = todaySkeleton.day_kind === "rest";
  if (isRest) {
    const restPayload = buildRestDayFixturePayload(day, primaryGoal, skeleton);
    const restRecord: WorkoutPlanRecord = {
      date: day,
      state: "validated",
      attempt_no: 1,
      goal_type: primaryGoal,
      session_type: "rest",
      day_label: restPayload.day_label,
      day_kind: "rest",
      est_minutes: restPayload.est_minutes,
      plan_json: restPayload,
      used_default_plan: true,
      fallback_kind: null,
      parameters_version: profiles[0]?.parameters_version ?? 1,
      grok_summary: restPayload.grok_summary
    };
    restRecord.id = Number(await db.add("workout_plans", restRecord));
    return { planRecord: restRecord, payload: restPayload };
  }
  const slot: FallbackSlot = isRest ? "full body" : todaySkeleton.fallback_slot;
  const patterns = SLOT_PATTERNS[slot];
  const setsCount = Math.min(isRest ? 2 : 3, maxSets);
  // CL-61: whole-number RPE only.
  const rpeTarget = toWholeRpe(Math.min(isRest ? 7 : 8, rpeMax));

  const repRange =
    primaryGoal === "strength"
      ? { min: 5, max: 6, rest: 150 }
      : primaryGoal === "hypertrophy"
        ? { min: 8, max: 12, rest: 90 }
        : { min: 10, max: 15, rest: 60 };

  const exercises = patterns.map((pattern, idx) =>
    pickMovementForPattern(pattern, caps, progMap, calMap, {
      setsCount,
      repMin: repRange.min,
      repMax: repRange.max,
      rpeTarget,
      restSec: repRange.rest,
      order: idx + 1
    })
  );

  const warmup: PlannedWarmup | null = caps.cardio
    ? { equipment_name: caps.cardio.name, minutes: Math.min(5, maxWarmupMin) }
    : null;

  const payload: WorkoutPlanPayload = {
    source: "fixture",
    day,
    goal_type: primaryGoal,
    session_type: primaryGoal,
    day_label: isRest ? "Light Full Body (Fixture)" : `${todaySkeleton.day_label} (Fixture)`,
    day_kind: "training",
    today_target: todaySkeleton.today_target,
    fallback_slot: slot,
    hard_groups: todaySkeleton.hard_groups.length > 0 ? todaySkeleton.hard_groups : ["quads", "chest", "upper_back_lats"],
    est_minutes: Math.max(20, exercises.length * 9 + (warmup ? warmup.minutes : 0)),
    warmup,
    cardio_session: null,
    exercises,
    grok_summary:
      "Fixture mode plan built from your typed home equipment and progression history. Live Grok calls activate in Phase 3.",
    weekly_skeleton: skeleton
  };

  const parametersVersion = profiles[0]?.parameters_version ?? 1;
  const planRecord: WorkoutPlanRecord = {
    date: day,
    state: "validated",
    attempt_no: 1,
    goal_type: primaryGoal,
    session_type: primaryGoal,
    day_label: payload.day_label,
    day_kind: payload.day_kind,
    est_minutes: payload.est_minutes,
    plan_json: payload,
    used_default_plan: true,
    fallback_kind: null,
    parameters_version: parametersVersion,
    grok_summary: payload.grok_summary
  };

  const id = await db.add("workout_plans", planRecord);
  planRecord.id = Number(id);

  return { planRecord, payload };
}

/** CL-51: empty rest-day fixture payload (session_type "rest", no exercises). */
export function buildRestDayFixturePayload(
  day: string,
  goalType: GoalType,
  skeleton: WeeklySkeletonDay[]
): WorkoutPlanPayload {
  return {
    source: "fixture",
    day,
    goal_type: goalType,
    session_type: "rest",
    day_label: "Rest Day",
    day_kind: "rest",
    today_target: "stretching",
    fallback_slot: "full body",
    hard_groups: [],
    est_minutes: 1,
    warmup: null,
    cardio_session: null,
    exercises: [],
    grok_summary:
      "Scheduled rest day. Recover, and if you like, generate an optional stretching and mobility session.",
    weekly_skeleton: skeleton
  };
}
