import type { FitnessDb } from "../db/client.ts";
import type { CoverageGroup } from "../db/enums.ts";
import type { LoggedSetRecord, WorkoutLogRecord } from "../db/schema.ts";
import { inferMovementMeta, isMobilityMovement, isStretchOnlyPlan, movementMetaFromPlans } from "./movementMeta.ts";
import type { WorkoutPlanPayload } from "./types.ts";

/**
 * What was actually trained, read from completed workouts only. A planned session that was
 * skipped trains nothing, and an unplanned one counts like any other.
 */
export interface TrainedDay {
  day: string;
  hard_groups: CoverageGroup[];
  light_groups: CoverageGroup[];
  /** Completed working sets per primary group. */
  sets_by_group: Partial<Record<CoverageGroup, number>>;
}

export interface WorkedMovement {
  category: string | null | undefined;
  primary: readonly CoverageGroup[];
  secondary: readonly CoverageGroup[];
  /** RPE of each working set, null when unknown. */
  working_rpes: Array<number | null>;
}

/**
 * Splits trained groups into hard and light. Hard means planned hard and trained, or trained
 * hard anyway: a main lift with 2+ working sets at RPE 7+, or 6+ working sets in the session.
 * Core only counts as hard when the day was planned that way.
 */
export function hardAndLightGroups(
  movements: readonly WorkedMovement[],
  plannedHard: readonly CoverageGroup[] | null
): { hard: CoverageGroup[]; light: CoverageGroup[]; sets: Partial<Record<CoverageGroup, number>> } {
  const sets: Partial<Record<CoverageGroup, number>> = {};
  const touched = new Set<CoverageGroup>();
  const mainHard = new Set<CoverageGroup>();
  for (const m of movements) {
    const n = m.working_rpes.length;
    if (n === 0) continue;
    for (const g of [...m.primary, ...m.secondary]) touched.add(g);
    for (const g of m.primary) sets[g] = (sets[g] ?? 0) + n;
    if (m.category === "main" && m.working_rpes.filter((r) => (r ?? 7) >= 7).length >= 2) {
      for (const g of m.primary.slice(0, 2)) mainHard.add(g);
    }
  }
  const hard = [...touched].filter((g) => {
    if (plannedHard?.includes(g)) return true;
    if (g === "core") return false;
    if (mainHard.has(g)) return true;
    return (sets[g] ?? 0) >= (plannedHard === null ? 3 : 6);
  });
  return { hard, light: [...touched].filter((g) => !hard.includes(g)), sets };
}

export interface TrainingHistory {
  /** One entry per date, oldest first. */
  days: TrainedDay[];
  /** Completed sessions that count as training. Stretching and recovery sessions do not. */
  sessions: WorkoutLogRecord[];
}

export async function loadTrainingHistory(db: FitnessDb): Promise<TrainingHistory> {
  const [logs, plans, movements, sets, cardio] = await Promise.all([
    db.getAll("workout_logs"),
    db.getAll("workout_plans"),
    db.getAll("logged_movements"),
    db.getAll("logged_sets"),
    db.getAll("logged_cardio")
  ]);
  const planById = new Map(plans.map((p) => [p.id, p.plan_json as WorkoutPlanPayload | null]));
  const metaByKey = movementMetaFromPlans(plans);
  const setsByMovement = new Map<number, LoggedSetRecord[]>();
  for (const s of sets) {
    const list = setsByMovement.get(s.logged_movement_id) ?? [];
    list.push(s);
    setsByMovement.set(s.logged_movement_id, list);
  }

  const byDay = new Map<string, TrainedDay>();
  const sessions: WorkoutLogRecord[] = [];
  for (const log of logs.filter((l) => l.state === "completed").sort((a, b) => a.date.localeCompare(b.date))) {
    const plan = log.plan_id !== null ? (planById.get(log.plan_id) ?? null) : null;
    if (log.counts_as_training === false || (log.counts_as_training === undefined && isStretchOnlyPlan(plan))) continue;

    // A session finished without ticking any set still happened, so its sets count as written.
    const logMovements = movements.filter((x) => x.log_id === log.id && !x.skipped);
    const noTicks = !logMovements.some((m) => (setsByMovement.get(m.id!) ?? []).some((s) => s.completed));
    const worked: WorkedMovement[] = [];
    let mobilityOnly = false;
    for (const m of logMovements) {
      const done = (setsByMovement.get(m.id!) ?? []).filter(
        (s) => (s.completed || noTicks) && s.set_type !== "warmup"
      );
      if (done.length === 0) continue;
      if (isMobilityMovement(m.movement_name, m.movement_pattern)) {
        mobilityOnly = true;
        continue;
      }
      const planned = plan?.exercises?.find((e) => e.movement_key === m.movement_key);
      const known = metaByKey.get(m.movement_key) ?? inferMovementMeta(m.movement_name);
      worked.push({
        category: m.category ?? planned?.category ?? null,
        primary: m.primary_groups?.length ? m.primary_groups : planned?.primary_groups?.length ? planned.primary_groups : known.primary,
        secondary: m.primary_groups?.length ? (m.secondary_groups ?? []) : (planned?.secondary_groups ?? known.secondary),
        working_rpes: done.map((s) => s.rpe)
      });
    }
    const didCardio = cardio.some((c) => c.log_id === log.id && c.kind !== "warmup");
    const plannedCoreDay = plan?.today_target === "core" || (log.planned_hard_groups ?? []).includes("core");
    if (worked.length === 0 && !didCardio && !(mobilityOnly && plannedCoreDay)) continue;
    sessions.push(log);

    const plannedHard = log.planned_hard_groups ?? plan?.hard_groups ?? null;
    const split = hardAndLightGroups(worked, plannedHard);
    // The calibration session is submaximal by design.
    const hard = log.kind === "calibration" ? [] : split.hard;
    const light = log.kind === "calibration" ? [...split.hard, ...split.light] : split.light;
    const entry = byDay.get(log.date) ?? { day: log.date, hard_groups: [], light_groups: [], sets_by_group: {} };
    entry.hard_groups = [...new Set([...entry.hard_groups, ...hard])];
    entry.light_groups = [...new Set([...entry.light_groups, ...light])].filter((g) => !entry.hard_groups.includes(g));
    for (const [g, n] of Object.entries(split.sets) as Array<[CoverageGroup, number]>) {
      entry.sets_by_group[g] = (entry.sets_by_group[g] ?? 0) + n;
    }
    byDay.set(log.date, entry);
  }
  return { days: [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day)), sessions };
}
