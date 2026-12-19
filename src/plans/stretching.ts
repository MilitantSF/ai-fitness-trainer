import { normalizeMovementKey } from "../catalog/catalog.ts";
import { FitnessDb } from "../db/client.ts";
import type { CoverageGroup } from "../db/enums.ts";
import type { WorkoutPlanRecord } from "../db/schema.ts";
import { buildWeeklyFixtureSkeleton } from "./fixtures.ts";
import type { PlannedExercise, WorkoutPlanPayload } from "./types.ts";

/**
 * CL-51: local bodyweight stretching / mobility session used in Fixture Mode
 * (and as the safe stand-in if an on-demand Live AI stretching request fails).
 * It stays a rest day in the weekly skeleton (day_kind "rest") so it never counts
 * as a resistance training day.
 */

interface StretchDef {
  name: string;
  pattern: string;
  primary: CoverageGroup[];
  secondary: CoverageGroup[];
  unilateral: boolean;
  holdMin: number;
  holdMax: number;
  note: string;
}

const STRETCHES: StretchDef[] = [
  {
    name: "Cat Cow",
    pattern: "mobility",
    primary: ["core"],
    secondary: ["upper_back_lats"],
    unilateral: false,
    holdMin: 8,
    holdMax: 10,
    note: "Slow reps, move with your breath; keep the range comfortable."
  },
  {
    name: "Worlds Greatest Stretch",
    pattern: "mobility",
    primary: ["glutes"],
    secondary: ["hamstrings", "quads"],
    unilateral: true,
    holdMin: 5,
    holdMax: 6,
    note: "Lunge, hand inside the front foot, rotate the top arm to the ceiling. Reps per side."
  },
  {
    name: "Half Kneeling Hip Flexor Stretch",
    pattern: "stretch",
    primary: ["quads"],
    secondary: ["glutes"],
    unilateral: true,
    holdMin: 30,
    holdMax: 45,
    note: "Hold seconds per side; squeeze the glute of the kneeling leg, keep ribs down."
  },
  {
    name: "Seated Hamstring Stretch",
    pattern: "stretch",
    primary: ["hamstrings"],
    secondary: [],
    unilateral: false,
    holdMin: 30,
    holdMax: 45,
    note: "Hold seconds; hinge from the hips with a long spine, no bouncing."
  },
  {
    name: "Doorway Chest Stretch",
    pattern: "stretch",
    primary: ["chest"],
    secondary: ["shoulders"],
    unilateral: false,
    holdMin: 30,
    holdMax: 45,
    note: "Hold seconds; forearm on a wall or doorway, step through gently."
  },
  {
    name: "Open Book Thoracic Rotation",
    pattern: "mobility",
    primary: ["upper_back_lats"],
    secondary: ["shoulders"],
    unilateral: true,
    holdMin: 6,
    holdMax: 8,
    note: "Reps per side; knees stacked, follow the top hand with your eyes."
  },
  {
    name: "Childs Pose Lat Stretch",
    pattern: "stretch",
    primary: ["upper_back_lats"],
    secondary: [],
    unilateral: false,
    holdMin: 30,
    holdMax: 45,
    note: "Hold seconds; sit hips back to heels and reach hands forward."
  }
];

function buildStretchExercise(def: StretchDef, order: number): PlannedExercise {
  return {
    movement_name: def.name,
    movement_key: normalizeMovementKey(def.name),
    exercise_order: order,
    category: "accessory",
    movement_pattern: def.pattern,
    equipment_used: ["bodyweight"],
    load_basis: "bodyweight",
    primary_groups: def.primary,
    secondary_groups: def.secondary,
    unilateral: def.unilateral,
    note: def.note,
    sets: [1, 2].map((n) => ({
      set_number: n,
      set_type: "working" as const,
      rep_min: def.holdMin,
      rep_max: def.holdMax,
      load: 0,
      load_basis: "bodyweight" as const,
      rest_sec: 15,
      rpe_target: 3
    }))
  };
}

export function buildStretchingSessionPayload(
  day: string,
  base: WorkoutPlanPayload | null,
  availableDaysPerWeek: number | null | undefined,
  source: WorkoutPlanPayload["source"] = "fixture",
  preferredSplit?: string | null,
  targetMuscleGroups?: readonly import("../db/enums.ts").CoverageGroup[] | null
): WorkoutPlanPayload {
  const skeleton = base?.weekly_skeleton ?? buildWeeklyFixtureSkeleton(day, availableDaysPerWeek, preferredSplit, targetMuscleGroups);
  const exercises = STRETCHES.map((d, i) => buildStretchExercise(d, i + 1));
  return {
    source,
    ...(source === "fallback" ? { fallback_tier: "mobility_recovery" as const } : {}),
    day,
    goal_type: base?.goal_type ?? "strength",
    session_type: "mobility",
    day_label: "Mobility & Stretching",
    // Optional stretching on an off day stays a rest day for weekly tracking.
    day_kind: "rest",
    today_target: "stretching",
    fallback_slot: "full body",
    hard_groups: [],
    est_minutes: 20,
    warmup: null,
    cardio_session: null,
    exercises,
    grok_summary:
      "Optional bodyweight mobility and stretching session for your rest day. Move gently and stay well short of pain.",
    weekly_skeleton: skeleton
  };
}

/** True when a payload is a rest day with nothing programmed (CL-51 rest-day card). */
export function isRestDayPayload(payload: WorkoutPlanPayload): boolean {
  return payload.session_type === "rest" || payload.exercises.length === 0;
}

/** True when a payload is a mobility/recovery session with real movements. */
export function isStretchingSessionPayload(payload: WorkoutPlanPayload): boolean {
  return (
    (payload.session_type === "mobility" || payload.session_type === "recovery") &&
    payload.exercises.length > 0
  );
}

/**
 * Replaces today's unstarted plan with the local bodyweight stretching session.
 * Never touches a started or completed plan.
 */
export async function applyFixtureStretchingSession(
  db: FitnessDb,
  day: string,
  options?: { replaceRecord?: WorkoutPlanRecord | null; source?: WorkoutPlanPayload["source"] }
): Promise<{ planRecord: WorkoutPlanRecord; payload: WorkoutPlanPayload }> {
  const plansForDay = (await db.getAll("workout_plans"))
    .filter((p) => p.date === day)
    .sort((a, b) => (a.id ?? 0) - (b.id ?? 0));
  const target = options?.replaceRecord ?? plansForDay[plansForDay.length - 1] ?? null;
  if (target && (target.state === "started" || target.state === "completed")) {
    return { planRecord: target, payload: target.plan_json as WorkoutPlanPayload };
  }

  const profile = (await db.getAll("profile"))[0];
  const base = (target?.plan_json as WorkoutPlanPayload | null) ?? null;
  const payload = buildStretchingSessionPayload(
    day,
    base,
    profile?.available_days_per_week,
    options?.source ?? "fixture",
    profile?.preferred_split,
    await (async () => {
      const goals = await db.getAll("goals");
      return (goals.find((g) => g.active && g.is_primary) ?? goals.find((g) => g.active) ?? goals[0])?.target_muscle_groups ?? [];
    })()
  );

  const record: WorkoutPlanRecord = {
    ...(target ?? {
      date: day,
      attempt_no: 1,
      goal_type: payload.goal_type,
      parameters_version: profile?.parameters_version ?? 1
    }),
    date: day,
    state: "validated",
    session_type: payload.session_type,
    day_label: payload.day_label,
    day_kind: payload.day_kind,
    est_minutes: payload.est_minutes,
    plan_json: payload,
    used_default_plan: payload.source !== "grok",
    fallback_kind: payload.source === "fallback" ? "mobility_recovery" : null,
    grok_summary: payload.grok_summary
  } as WorkoutPlanRecord;
  const id = Number(await db.put("workout_plans", record));
  record.id = id;
  return { planRecord: record, payload };
}
