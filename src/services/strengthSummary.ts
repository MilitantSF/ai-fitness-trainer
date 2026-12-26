import { strengthChangesOf, strengthScoreOf, type MovementChange, type StrengthScore } from "../catalog/catalog.ts";
import type { FitnessDb } from "../db/client.ts";
import { addDaysIso } from "../db/dates.ts";
import type { CoverageGroup } from "../db/enums.ts";
import type { MovementHistoryRecord } from "../db/schema.ts";
import { inferMovementMeta } from "../plans/movementMeta.ts";

export type StrengthArea = "push" | "pull" | "legs";

const AREA_OF: Record<CoverageGroup, StrengthArea | null> = {
  chest: "push",
  shoulders: "push",
  triceps: "push",
  upper_back_lats: "pull",
  biceps: "pull",
  quads: "legs",
  hamstrings: "legs",
  glutes: "legs",
  calves: "legs",
  core: null
};

function areaOf(row: MovementHistoryRecord): StrengthArea | null {
  const group = row.primary_groups?.[0] ?? inferMovementMeta(row.movement_name).primary[0];
  return group ? AREA_OF[group] : null;
}

export interface StrengthSummary extends StrengthScore {
  /** Points gained or lost against the score 30 days ago. Null when there was no score then. */
  monthDelta: number | null;
  areas: Record<StrengthArea, number | null>;
  /** Every movement in the score, biggest gain first. */
  movements: MovementChange[];
}

/** The composite score, its 30-day change, and the same score for push, pull and leg movements. */
export async function loadStrengthSummary(db: FitnessDb, today: string): Promise<StrengthSummary> {
  const history = await db.getAll("movement_history");
  const total = strengthScoreOf(history);
  const before = strengthScoreOf(history.filter((r) => r.date <= addDaysIso(today, -30))).scorePct;
  const area = (a: StrengthArea) => strengthScoreOf(history.filter((r) => areaOf(r) === a)).scorePct;
  return {
    ...total,
    monthDelta: total.scorePct === null || before === null ? null : Math.round((total.scorePct - before) * 10) / 10,
    areas: { push: area("push"), pull: area("pull"), legs: area("legs") },
    movements: strengthChangesOf(history).sort((a, b) => b.changePct - a.changePct)
  };
}
