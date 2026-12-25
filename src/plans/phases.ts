import type { BodyArea, CoverageGroup } from "../db/enums.ts";
import type { InjuryPolicy } from "../injuries/policy.ts";
import { isStretchOnlyPlan } from "./movementMeta.ts";
import type { CooldownMovement, PlannedWarmup, WarmupMovement, WorkoutPlanPayload } from "./types.ts";

/**
 * The warm-up and cool-down around a session. The warm-up fits the day; the cool-down is short and
 * general. A plan's `warmup` field (a few easy minutes on a machine) stays the single source for
 * the opener and always becomes the first warm-up entry.
 */

export type WarmupFocus = "legs" | "push" | "pull" | "core" | "full";

export const MIN_WARMUP_DRILLS = 2;
export const MAX_WARMUP_DRILLS = 5;
export const MIN_COOLDOWN_STRETCHES = 3;
export const MAX_COOLDOWN_STRETCHES = 4;
/** What the app adds itself when a plan has too few drills. */
const TARGET_DRILLS = 3;

const drill = (name: string, duration_or_reps: string, cue: string): WarmupMovement => ({ name, cue, duration_or_reps, equipment: null });

const DRILLS: Record<WarmupFocus, WarmupMovement[]> = {
  legs: [
    drill("Leg Swings", "10 per side", "Hold a wall. Swing front to back, then side to side."),
    drill("World's Greatest Stretch", "4 per side", "Deep lunge, elbow to instep, then reach up."),
    drill("Bodyweight Squat", "12 slow reps", "Sit deep, pause, and drive the knees out."),
    drill("Glute Bridge", "12 reps", "Squeeze hard at the top for one second."),
    drill("Ankle Rocks", "10 per side", "Drive the knee over the toes, heel down.")
  ],
  push: [
    drill("Arm Circles", "10 each way", "Start small and grow the circle."),
    drill("Scapular Push-Up", "10 reps", "Arms straight. Let the shoulder blades pinch, then spread."),
    drill("Wall Slide", "10 reps", "Forearms on the wall, ribs down."),
    drill("Thoracic Rotation", "6 per side", "On all fours, elbow up to the ceiling.")
  ],
  pull: [
    drill("Cat-Cow", "8 slow reps", "Round and arch with your breath."),
    drill("Prone Y-T-W Raise", "6 of each", "Lie face down, thumbs up, light squeeze."),
    drill("Thoracic Rotation", "6 per side", "On all fours, elbow up to the ceiling."),
    drill("Bird Dog", "6 per side", "Reach long and keep the hips level.")
  ],
  core: [
    drill("Cat-Cow", "8 slow reps", "Round and arch with your breath."),
    drill("Dead Bug", "6 per side", "Lower back stays on the floor."),
    drill("Hip Circles", "8 each way", "Hands on hips, slow and wide."),
    drill("Bird Dog", "6 per side", "Reach long and keep the hips level.")
  ],
  full: [
    drill("Inchworm", "5 reps", "Walk the hands out to a plank, then walk the feet in."),
    drill("Bodyweight Squat", "12 slow reps", "Sit deep, pause, and drive the knees out."),
    drill("Arm Circles", "10 each way", "Start small and grow the circle."),
    drill("Leg Swings", "10 per side", "Hold a wall. Swing front to back.")
  ]
};
/** Safe for any injury, so a warm-up is never empty. */
const GENTLE_DRILLS: WarmupMovement[] = [
  drill("Easy March in Place", "60 sec", "Stay tall and build up slowly."),
  drill("Deep Belly Breathing", "6 breaths", "In through the nose, long breath out.")
];

const stretch = (name: string, duration_or_reps: string, cue: string): CooldownMovement => ({ name, cue, duration_or_reps });
const STRETCHES: CooldownMovement[] = [
  stretch("Doorway Chest Stretch", "30 sec per side", "Forearm on the frame, turn away gently."),
  stretch("Standing Quad Stretch", "30 sec per side", "Knees together, stand tall."),
  stretch("Seated Forward Fold", "40 sec", "Soft knees, relax the neck."),
  stretch("Child's Pose", "45 sec", "Reach long and breathe slowly."),
  stretch("Lying Knee Hug", "30 sec", "Pull both knees in and let the back relax."),
  stretch("Easy Side Bend", "20 sec per side", "Reach over without leaning forward."),
  stretch("Slow Nasal Breathing", "60 sec", "Longer out than in, shoulders loose."),
  stretch("Easy Standing Reach", "20 sec", "Stretch up tall, then let everything go.")
];

const shoulder = /shoulder|arm (circle|swing)|push.?up|wall slide|dead ?hang|overhead|inchworm|plank|doorway|chest|y.?t.?w|pull.?apart|dislocate|thread/i;
const elbow = /push.?up|inchworm|plank|triceps|biceps/i;
const wrist = /push.?up|plank|inchworm|wrist|bird ?dog|cat.?cow|thoracic|quadruped/i;
const hip = /\bhip|lunge|leg swing|greatest|pigeon|figure.?(four|4)|glute|squat|butterfly|90.?90/i;
const knee = /squat|lunge|knee|quad stretch|child|greatest|jump|hop|step.?up/i;
const ankle = /ankle|calf|calves|jump|hop|skip|squat|lunge/i;
/** Words in a drill's name that load each injured area. Works for the app's drills and Grok's. */
const AREA_WORDS: Record<BodyArea, RegExp | null> = {
  neck: /neck|head/i,
  shoulder_l: shoulder,
  shoulder_r: shoulder,
  elbow_l: elbow,
  elbow_r: elbow,
  wrist_l: wrist,
  wrist_r: wrist,
  upper_back: /thoracic|y.?t.?w|\brow\b|scap|pull/i,
  lower_back: /forward fold|toe touch|good ?morning|hinge|twist|cobra|sit.?up|greatest|cat.?cow|glute bridge|side bend|\bsquat/i,
  hip_l: hip,
  hip_r: hip,
  knee_l: knee,
  knee_r: knee,
  ankle_l: ankle,
  ankle_r: ankle,
  chest: /chest|push.?up|doorway|inchworm/i,
  core: /plank|dead ?bug|sit.?up|crunch|hollow|inchworm|side bend/i,
  other: null
};

/** True when a warm-up drill or stretch works an area the injury policy avoids. */
export function drillHitsInjury(name: string, avoid: ReadonlySet<BodyArea>): boolean {
  return [...avoid].some((area) => AREA_WORDS[area]?.test(name) ?? false);
}

const keyOf = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** Adds the app's own entries until the list reaches `target`, skipping duplicates and injured areas. */
function topUp<T extends { name: string }>(have: readonly T[], pool: readonly T[], target: number, avoid: ReadonlySet<BodyArea>): T[] {
  const out = [...have];
  const seen = new Set(out.map((m) => keyOf(m.name)));
  for (const m of pool) {
    if (out.length >= target) break;
    if (seen.has(keyOf(m.name)) || drillHitsInjury(m.name, avoid)) continue;
    seen.add(keyOf(m.name));
    out.push({ ...m });
  }
  return out;
}

const AREA_OF: Record<CoverageGroup, WarmupFocus> = {
  chest: "push", shoulders: "push", triceps: "push",
  upper_back_lats: "pull", biceps: "pull",
  quads: "legs", hamstrings: "legs", glutes: "legs", calves: "legs",
  core: "core"
};

/** What a session mostly trains, from the muscles it works hard. */
export function warmupFocus(groups: readonly CoverageGroup[]): WarmupFocus {
  const areas = new Set(groups.map((g) => AREA_OF[g]));
  if (areas.size > 1) areas.delete("core");
  return areas.size === 1 ? [...areas][0]! : "full";
}

export function fillWarmupDrills(
  drills: readonly WarmupMovement[],
  groups: readonly CoverageGroup[],
  avoid: ReadonlySet<BodyArea>
): WarmupMovement[] {
  const enough = drills.length >= MIN_WARMUP_DRILLS;
  return topUp(drills, [...DRILLS[warmupFocus(groups)], ...GENTLE_DRILLS], enough ? 0 : TARGET_DRILLS, avoid);
}

export function fillCooldown(stretches: readonly CooldownMovement[], avoid: ReadonlySet<BodyArea>): CooldownMovement[] {
  const enough = stretches.length >= MIN_COOLDOWN_STRETCHES;
  return topUp(stretches, STRETCHES, enough ? 0 : MAX_COOLDOWN_STRETCHES, avoid);
}

/** The machine opener as the first warm-up entry. Also how a session from an older version is read. */
export function warmupPrimer(warmup: PlannedWarmup): WarmupMovement {
  return {
    name: warmup.equipment_name,
    cue: "Easy pace. Just get warm and loose.",
    duration_or_reps: `${warmup.minutes} min`,
    equipment: warmup.equipment_name,
    primer: true
  };
}

const text = (value: unknown, max: number): string => (typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "");

/** Clean entries from untrusted JSON. Anything without a name and an amount is dropped, and so are repeats. */
export function parsePhaseMovements(raw: unknown): WarmupMovement[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  return raw.flatMap((item): WarmupMovement[] => {
    if (!item || typeof item !== "object") return [];
    const r = item as Record<string, unknown>;
    const name = text(r.name, 60);
    const amount = text(r.duration_or_reps, 40);
    if (!name || !amount || seen.has(keyOf(name))) return [];
    seen.add(keyOf(name));
    const equipment = text(r.equipment, 80);
    return [{
      name,
      cue: text(r.cue, 140) || null,
      duration_or_reps: amount,
      equipment: !equipment || /^(none|body ?weight|n\/a|null)$/i.test(equipment) ? null : equipment
    }];
  });
}

/** Rest days and optional stretching are their own session, so nothing wraps around them. */
export function hasSessionPhases(plan: Pick<WorkoutPlanPayload, "exercises" | "cardio_session">, stretchOnly: boolean): boolean {
  return !stretchOnly && (plan.exercises.length > 0 || plan.cardio_session !== null);
}

/**
 * The plan with a complete warm-up and cool-down. Keeps entries the plan already has unless an
 * injury now rules them out, and fills what is missing. A cardio-only day gets a cool-down only:
 * its first easy minutes are the warm-up.
 */
export function withSessionPhases(plan: WorkoutPlanPayload, policy: Pick<InjuryPolicy, "avoid">): WorkoutPlanPayload {
  if (!hasSessionPhases(plan, isStretchOnlyPlan(plan))) return { ...plan, warmup_movements: [], cooldown_movements: [] };
  const safe = <T extends { name: string }>(list: readonly T[] | undefined): T[] =>
    (list ?? []).filter((m) => !drillHitsInjury(m.name, policy.avoid));
  const groups = plan.hard_groups.length > 0 ? plan.hard_groups : plan.exercises.flatMap((e) => e.primary_groups.slice(0, 1));
  const drills = safe(plan.warmup_movements?.filter((m) => !m.primer));
  return {
    ...plan,
    warmup_movements:
      plan.exercises.length === 0
        ? []
        : [
            ...(plan.warmup && plan.warmup.minutes > 0 ? [warmupPrimer(plan.warmup)] : []),
            ...fillWarmupDrills(drills, groups, policy.avoid)
          ],
    cooldown_movements: fillCooldown(safe(plan.cooldown_movements), policy.avoid)
  };
}
