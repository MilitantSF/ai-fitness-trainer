import { matchOwnedEquipment, normalizeMovementKey } from "../catalog/catalog.ts";
import { availableLoads, barWeight, isBarbell, loadableWeight } from "../equipment/loads.ts";
import { toWholeRpe } from "../rpe.ts";
import { FitnessDb } from "../db/client.ts";
import {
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
import {
  MODIFIED_NOTE,
  buildInjuryPolicy,
  injuryActionForMovement,
  modifySetsForInjury,
  suspendedGroups,
  type InjuryPolicy
} from "../injuries/policy.ts";
import { isStretchOnlyPlan } from "./movementMeta.ts";
import { withSessionPhases } from "./phases.ts";
import { loadWeekSchedule } from "./schedule.ts";
import type {
  PlannedExercise,
  PlannedWarmup,
  WeeklySkeletonDay,
  WorkoutPlanPayload
} from "./types.ts";

export { applyTargetMuscleFocus, buildWeeklyFixtureSkeleton } from "./schedule.ts";
export { normalizeSplitDayCount as normalizeAvailableDaysPerWeek } from "./splits.ts";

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
    // A pad, collar or plate set can have "barbell" in its name but holds no load itself.
    barbell:
      active.find(
        (e) => /barbell|ohio bar|transformer bar|squat bar/i.test(e.name) && !/plates?\b|\bpads?\b|collars?|clips?\b|holder|\brack\b/i.test(e.name)
      ) ?? null,
    dumbbells: find(/dumbbell|db/i),
    // A handle or rope alone has no weight stack.
    cable: active.find((e) => /cable|functional trainer|fm-6|pulldown|stack/i.test(e.name) && !/attachment|handle|\brope\b/i.test(e.name)) ?? null,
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

    case "core_plank":
    case "core_bird_dog":
    case "mobility_cat_cow":
    case "mobility_hip":
      category = "accessory";
      name =
        pattern === "core_plank"
          ? "Front Plank"
          : pattern === "core_bird_dog"
            ? "Bird Dog"
            : pattern === "mobility_cat_cow"
              ? "Cat Cow"
              : "Worlds Greatest Stretch";
      equipmentUsed = ["bodyweight"];
      loadBasis = "bodyweight";
      primary = ["core"];
      unilateral = pattern === "core_bird_dog" || pattern === "mobility_hip";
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
  // Starting guesses and old logs both land on a weight the owned equipment can make.
  const used = matchOwnedEquipment(equipmentUsed, caps.active);
  const bar = used.find(isBarbell);
  const starter = bar && !availableLoads(used, loadBasis, caps.active) ? barWeight(bar) : defaultLoad;
  const resolvedLoad = loadableWeight(
    prog?.next_suggested_load ?? prog?.last_load ?? cal?.load ?? starter,
    used,
    loadBasis,
    caps.active
  );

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
    movement_pattern: pattern.startsWith("mobility") ? "mobility" : pattern,
    equipment_used: equipmentUsed,
    load_basis: loadBasis,
    primary_groups: primary,
    secondary_groups: secondary,
    unilateral,
    note: pattern === "core_plank" ? "Hold for this many seconds." : null,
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
  const [equipment, goals, injuries] = await Promise.all([
    db.getAll("equipment"),
    db.getAll("goals"),
    db.getAll("injuries")
  ]);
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

  const plan: WorkoutPlanPayload = {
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
  return withSessionPhases(plan, buildInjuryPolicy(injuries));
}

/** Offline movements per slot. Every pattern belongs to the slot's own name. */
const SLOT_PATTERNS: Record<FallbackSlot, string[]> = {
  push: ["horizontal_push", "vertical_push", "triceps", "core"],
  pull: ["horizontal_pull", "vertical_pull", "biceps", "core"],
  legs: ["squat", "hinge", "lunge", "calves", "core", "core_plank"],
  upper: ["horizontal_push", "horizontal_pull", "vertical_push", "vertical_pull", "biceps", "triceps"],
  lower: ["squat", "hinge", "lunge", "calves", "core"],
  "full body": ["squat", "hinge", "horizontal_push", "horizontal_pull", "core"]
};
const FULL_BODY_UPPER = ["horizontal_push", "horizontal_pull", "vertical_push", "biceps", "triceps", "squat", "core"];
const FULL_BODY_LOWER = ["squat", "hinge", "lunge", "horizontal_push", "horizontal_pull", "calves", "core"];
const CORE_MOBILITY = ["core", "core_plank", "core_bird_dog", "mobility_cat_cow", "mobility_hip"];
const CALISTHENICS = ["horizontal_push", "vertical_pull", "vertical_push", "lunge", "core", "core_plank"];

const GROUP_PATTERN: Record<CoverageGroup, string> = {
  chest: "horizontal_push",
  shoulders: "vertical_push",
  triceps: "triceps",
  upper_back_lats: "horizontal_pull",
  biceps: "biceps",
  quads: "squat",
  hamstrings: "hinge",
  glutes: "hinge",
  calves: "calves",
  core: "core"
};

/** Movement patterns for a scheduled day, including any target muscle added to that day. */
export function patternsForDay(
  day: Pick<WeeklySkeletonDay, "day_label" | "fallback_slot" | "hard_groups" | "today_target">
): string[] {
  let base: string[];
  if (/calisthenics/i.test(day.day_label)) base = CALISTHENICS;
  else if (/full\s*body/i.test(day.day_label)) {
    base = /upper/i.test(day.day_label) ? FULL_BODY_UPPER : /lower/i.test(day.day_label) ? FULL_BODY_LOWER : SLOT_PATTERNS["full body"];
  } else if (day.today_target === "core") base = CORE_MOBILITY;
  else base = SLOT_PATTERNS[day.fallback_slot];
  const lifts = base.filter((p) => !p.startsWith("core") && !p.startsWith("mobility"));
  const rest = base.filter((p) => !lifts.includes(p));
  const covered = new Set(base.flatMap((p) => PATTERN_GROUPS[p] ?? []));
  const added = day.hard_groups.filter((g) => !covered.has(g)).map((g) => GROUP_PATTERN[g]);
  return [...new Set([...added.filter((p) => p !== "core"), ...lifts, ...rest, ...added])];
}

export const PATTERN_GROUPS: Record<string, CoverageGroup[]> = {
  horizontal_push: ["chest"],
  vertical_push: ["shoulders"],
  triceps: ["triceps"],
  horizontal_pull: ["upper_back_lats"],
  vertical_pull: ["upper_back_lats"],
  biceps: ["biceps"],
  squat: ["quads", "glutes"],
  hinge: ["hamstrings", "glutes"],
  lunge: ["quads", "glutes"],
  calves: ["calves"],
  core: ["core"],
  core_plank: ["core"],
  core_bird_dog: ["core"]
};

/** Applies the shared injury policy: avoid drops the movement, modify makes it lighter. */
export function applyInjuryPolicyToExercises(
  exercises: readonly PlannedExercise[],
  policy: InjuryPolicy,
  equipment: readonly EquipmentRecord[]
): PlannedExercise[] {
  const kept: PlannedExercise[] = [];
  for (const ex of exercises) {
    const action = injuryActionForMovement(policy, ex.movement_pattern, ex.movement_name);
    if (action === "avoid") continue;
    if (action === "modify") {
      const active = getActiveEquipment(equipment);
      const used = matchOwnedEquipment(ex.equipment_used, active);
      const known = availableLoads(used, ex.load_basis, active) !== null || used.some(isBarbell);
      kept.push({
        ...ex,
        note: MODIFIED_NOTE,
        sets: modifySetsForInjury(ex.sets, (n) => (known ? loadableWeight(n, used, ex.load_basis, active) : Math.floor(n / 2.5) * 2.5))
      });
    } else kept.push(ex);
  }
  return kept.map((ex, i) => ({ ...ex, exercise_order: i + 1 }));
}

async function buildFixturePayload(
  db: FitnessDb,
  day: string,
  skeleton: WeeklySkeletonDay[]
): Promise<WorkoutPlanPayload> {
  const [plan, injuries] = await Promise.all([buildFixtureSession(db, day, skeleton), db.getAll("injuries")]);
  return withSessionPhases(plan, buildInjuryPolicy(injuries));
}

async function buildFixtureSession(
  db: FitnessDb,
  day: string,
  skeleton: WeeklySkeletonDay[]
): Promise<WorkoutPlanPayload> {
  const [equipment, goals, params, progressions, calibrations, injuries] = await Promise.all([
    db.getAll("equipment"),
    db.getAll("goals"),
    getEffectiveParameters(db),
    db.getAll("progression_state"),
    db.getAll("calibration_results"),
    db.getAll("injuries")
  ]);
  const goalType: GoalType = goals.find((g) => g.is_primary && g.active)?.goal_type ?? "strength";
  const today = skeleton.find((d) => d.date === day) ?? skeleton[0]!;
  // CL-51: a rest day has nothing programmed and no Start button.
  if (today.day_kind === "rest") return buildRestDayFixturePayload(day, goalType, skeleton);

  const caps = detectEquipmentCapabilities(equipment);
  const param = new Map(params.map((p) => [p.definition.key, p]));
  const label = `${today.day_label} (Fixture)`;

  if (today.day_kind === "cardio_only") {
    const minutes = Math.max(20, param.get("min_cardio_minutes")?.value ?? 15);
    return {
      source: "fixture",
      day,
      goal_type: goalType,
      session_type: "cardio",
      day_label: label,
      day_kind: "cardio_only",
      today_target: null,
      fallback_slot: today.fallback_slot,
      hard_groups: [],
      est_minutes: minutes,
      warmup: null,
      cardio_session: {
        equipment_name: caps.cardio?.name ?? "bodyweight",
        minutes,
        effort: "moderate",
        timing: "own_session"
      },
      exercises: [],
      grok_summary: "Cardio day. Keep a pace where you can still speak in short sentences.",
      weekly_skeleton: skeleton
    };
  }

  const rpeMax = param.get("rpe_max")?.value ?? 9;
  const maxSets = param.get("max_sets_per_exercise")?.value ?? 6;
  const maxWarmupMin = param.get("max_warmup_minutes")?.value ?? 10;
  const reps =
    goalType === "strength"
      ? { min: 5, max: 6, rest: 150 }
      : goalType === "hypertrophy"
        ? { min: 8, max: 12, rest: 90 }
        : { min: 10, max: 15, rest: 60 };
  const isCoreDay = today.today_target === "core";
  const bodyweightOnly = /calisthenics/i.test(today.day_label);
  const dayCaps = bodyweightOnly ? { ...caps, barbell: null, dumbbells: null, cable: null, bench: null } : caps;
  const progMap = new Map(progressions.map((p) => [p.movement_key, p]));
  const calMap = new Map(calibrations.map((c) => [c.movement_key, c]));

  const built = patternsForDay(today).map((pattern, idx) => {
    const groups = PATTERN_GROUPS[pattern] ?? [];
    // Groups the day only touches lightly stay at 2 easy sets, so they never count as hard.
    const light = !groups.some((g) => today.hard_groups.includes(g));
    const easyReps = isCoreDay || pattern.startsWith("core");
    const ex = pickMovementForPattern(pattern, dayCaps, progMap, calMap, {
      setsCount: Math.min(light ? 2 : 3, maxSets),
      repMin: pattern === "core_plank" ? 20 : easyReps ? 10 : reps.min,
      repMax: pattern === "core_plank" ? 40 : easyReps ? 15 : reps.max,
      rpeTarget: toWholeRpe(Math.min(light ? 6 : 8, rpeMax)),
      restSec: pattern.startsWith("core") ? 60 : reps.rest,
      order: idx + 1
    });
    return light && ex.category === "main" ? { ...ex, category: "accessory" as const } : ex;
  });
  built.sort((a, b) => Number(a.category === "accessory") - Number(b.category === "accessory"));
  const policy = buildInjuryPolicy(injuries);
  const exercises = applyInjuryPolicyToExercises(built, policy, equipment);
  if (exercises.length === 0) {
    return {
      ...buildRestDayFixturePayload(day, goalType, skeleton),
      grok_summary: "Every movement for today loads an area you flagged, so today is a rest day. Update the pain rating when it improves."
    };
  }
  const suspended = suspendedGroups(policy);
  const trained = new Set(exercises.flatMap((e) => [...e.primary_groups, ...e.secondary_groups]));
  const warmup: PlannedWarmup | null =
    caps.cardio && !isCoreDay ? { equipment_name: caps.cardio.name, minutes: Math.min(5, maxWarmupMin) } : null;
  return {
    source: "fixture",
    day,
    goal_type: goalType,
    session_type: isCoreDay ? "mobility" : goalType,
    day_label: label,
    day_kind: "training",
    today_target: today.today_target,
    fallback_slot: today.fallback_slot,
    hard_groups: today.hard_groups.filter((g) => !suspended.has(g) && trained.has(g)),
    est_minutes: Math.max(20, exercises.length * 9 + (warmup ? warmup.minutes : 0)),
    warmup,
    cardio_session: null,
    exercises,
    grok_summary:
      "Fixture mode plan built from your typed home equipment and progression history. Live Grok calls activate in Phase 3.",
    weekly_skeleton: skeleton
  };
}

function writePayload(record: WorkoutPlanRecord, payload: WorkoutPlanPayload): WorkoutPlanRecord {
  return {
    ...record,
    goal_type: payload.goal_type,
    session_type: payload.session_type,
    day_label: payload.day_label,
    day_kind: payload.day_kind,
    est_minutes: payload.est_minutes,
    plan_json: payload,
    grok_summary: payload.grok_summary
  };
}

/** Brings a cached offline plan up to date. A started or finished session keeps its exercises. */
async function refreshFixturePlan(
  db: FitnessDb,
  record: WorkoutPlanRecord,
  rebuild: boolean
): Promise<{ planRecord: WorkoutPlanRecord; payload: WorkoutPlanPayload; changed: boolean }> {
  const old = record.plan_json as WorkoutPlanPayload;
  const { days } = await loadWeekSchedule(db, record.date);
  const todayIsRest = days.find((d) => d.date === record.date)?.day_kind === "rest";
  // An optional stretching session the user asked for stays while the day is still a rest day.
  const keepStretching = old.exercises.length > 0 && isStretchOnlyPlan(old) && todayIsRest;
  const payload =
    rebuild && record.state === "validated" && !keepStretching
      ? await buildFixturePayload(db, record.date, days)
      : { ...old, weekly_skeleton: days };
  if (JSON.stringify(payload) === JSON.stringify(old)) return { planRecord: record, payload: old, changed: false };
  const planRecord = writePayload(record, payload);
  await db.put("workout_plans", planRecord);
  return { planRecord, payload, changed: true };
}

/**
 * CL-47: updates cached offline plans after Profile & Goals changes. Today's unstarted plan is
 * rebuilt so its movements match its name; other days only get the new week strip.
 */
export async function syncCachedFixtureSkeletonsToProfile(db: FitnessDb): Promise<number> {
  const [plans, profiles] = await Promise.all([db.getAll("workout_plans"), db.getAll("profile")]);
  const today = profiles[0]?.current_training_day;
  let updated = 0;
  for (const plan of plans) {
    if ((plan.plan_json as WorkoutPlanPayload | null)?.source !== "fixture") continue;
    if ((await refreshFixturePlan(db, plan, !today || plan.date >= today)).changed) updated++;
  }
  return updated;
}

/**
 * Generates and persists (or returns the current) offline plan for a training day (§1.2, §5.5).
 * Uses only owned equipment or bodyweight and reads live parameters and progression state.
 */
export async function getOrCreateDailyFixturePlan(
  db: FitnessDb,
  day: string
): Promise<{ planRecord: WorkoutPlanRecord; payload: WorkoutPlanPayload }> {
  const existing = (await db.getByIndex("workout_plans", "date", day)).find(
    (p) => p.state !== "rejected" && p.state !== "skipped" && p.plan_json
  );
  if (existing) {
    if ((existing.plan_json as WorkoutPlanPayload).source !== "fixture") {
      return { planRecord: existing, payload: existing.plan_json as WorkoutPlanPayload };
    }
    const { planRecord, payload } = await refreshFixturePlan(db, existing, true);
    return { planRecord, payload };
  }

  const [{ days }, profiles] = await Promise.all([loadWeekSchedule(db, day), db.getAll("profile")]);
  const payload = await buildFixturePayload(db, day, days);
  const planRecord = writePayload(
    {
      date: day,
      state: "validated",
      attempt_no: 1,
      used_default_plan: true,
      fallback_kind: null,
      parameters_version: profiles[0]?.parameters_version ?? 1
    } as WorkoutPlanRecord,
    payload
  );
  planRecord.id = Number(await db.add("workout_plans", planRecord));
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
