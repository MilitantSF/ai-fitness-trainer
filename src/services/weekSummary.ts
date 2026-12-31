import { normalizeMovementKey } from "../catalog/catalog.ts";
import type { FitnessDb } from "../db/client.ts";
import type { WorkoutPlanPayload } from "../plans/types.ts";
import { isStretchOnlyPlan } from "../plans/movementMeta.ts";
import { computePrBadges, loadPrSourceData, priorBaselineFor } from "./personalRecords.ts";

/** What was really logged on one calendar day. */
export interface DaySummary {
  /** A stretching or recovery session never counts as a training day. */
  kind: "training" | "stretch";
  sets: number;
  volumeLb: number;
  /** Null when the session's times cannot be trusted as a duration. */
  minutes: number | null;
  /** One entry per movement that beat an earlier session. */
  prs: Array<{ movement: string; gainLb: number | null }>;
  /** The only session logged that day was the one-time calibration. */
  calibration?: boolean;
}

const MAX_SESSION_MIN = 300;

/** Completed work per date, with the PRs the PR Log itself would credit. */
export async function loadWeekSummaries(db: FitnessDb, dates: readonly string[]): Promise<Map<string, DaySummary>> {
  const wanted = new Set(dates);
  const [data, plans] = await Promise.all([loadPrSourceData(db), db.getAll("workout_plans")]);
  const stretchPlans = new Set(
    plans.filter((p) => isStretchOnlyPlan(p.plan_json as WorkoutPlanPayload | null)).map((p) => p.id)
  );
  const logs = data.logs.filter((l) => l.state === "completed" && wanted.has(l.date));
  const out = new Map<string, DaySummary>();
  if (logs.length === 0) return out;
  const { prSetUuids } = computePrBadges(data);

  for (const log of logs) {
    const stretch = log.counts_as_training === false || (log.plan_id !== null && stretchPlans.has(log.plan_id));
    const previous = out.get(log.date);
    const day = previous ?? { kind: "stretch" as const, sets: 0, volumeLb: 0, minutes: null, prs: [], calibration: false };
    const calibration = log.kind === "calibration";
    day.calibration = calibration && (previous ? previous.calibration === true : true);
    if (!stretch) day.kind = "training";
    const span = log.ended_at ? Math.round((Date.parse(log.ended_at) - Date.parse(log.started_at)) / 60_000) : 0;
    if (span > 0 && span <= MAX_SESSION_MIN) day.minutes = (day.minutes ?? 0) + span;

    for (const mov of data.movements.filter((m) => m.log_id === log.id && !m.skipped)) {
      const done = data.sets.filter((s) => s.logged_movement_id === mov.id && s.completed && s.set_type !== "warmup");
      day.sets += done.length;
      for (const s of done) day.volumeLb += s.load * s.reps * (s.load_basis === "per_hand" ? 2 : 1);
      const best = done
        .filter((s) => prSetUuids.has(s.client_uuid))
        .sort((a, b) => b.load - a.load)[0];
      if (best) {
        const before = priorBaselineFor(data, mov.movement_key || normalizeMovementKey(mov.movement_name), log.id!).maxLoad;
        const gain = Math.round((best.load - before) * 10) / 10;
        day.prs.push({ movement: mov.movement_name, gainLb: before > 0 && gain > 0 ? gain : null });
      }
    }
    out.set(log.date, day);
  }
  return out;
}

/** Dates with a stretching session planned and not started yet. */
export async function loadPlannedStretchDates(db: FitnessDb, dates: readonly string[]): Promise<Set<string>> {
  const wanted = new Set(dates);
  return new Set(
    (await db.getAll("workout_plans"))
      .filter((p) => wanted.has(p.date) && (p.state === "validated" || p.state === "fallback"))
      .filter((p) => {
        const plan = p.plan_json as WorkoutPlanPayload | null;
        return plan !== null && plan.exercises.length > 0 && isStretchOnlyPlan(plan);
      })
      .map((p) => p.date)
  );
}
