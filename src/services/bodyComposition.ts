import type { FitnessDb } from "../db/client.ts";
import type { ProfileRecord } from "../db/schema.ts";
import { listHumeEntriesWithSegments } from "../data/hume.ts";
import type { NumericTrendSeries, ReadingsSnapshot, SevenDayTrends } from "../data/trends.ts";
import { trendDelta } from "../ui/charts.ts";

export interface BodyTrendMetric {
  latest: number | null;
  delta: number | null;
  /** Oldest-to-newest points for sparkline rendering. */
  points: Array<number | null>;
}

export interface BodyCompSummary {
  weight: BodyTrendMetric;
  bodyFat: BodyTrendMetric;
  leanMass: BodyTrendMetric;
  targetWeightLb: number | null;
  /** Signed difference: current weight minus target weight (positive = above target). */
  deltaToTargetLb: number | null;
  hasAnyData: boolean;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function latestInSeries(series: NumericTrendSeries | null): number | null {
  return series?.daily.filter((v): v is number => v !== null).at(-1) ?? null;
}

/**
 * Pure helper to build the Body Composition card summary from 7-day trends,
 * readings snapshot, Hume entry history, and the user's optional target weight.
 */
export function buildBodyCompSummary(input: {
  trends: SevenDayTrends;
  readings: ReadingsSnapshot;
  humeLeanHistory: Array<{ measured_at: string; lean_mass: number }>;
  targetWeightLb: number | null;
}): BodyCompSummary {
  const { trends, readings, humeLeanHistory, targetWeightLb } = input;

  const weightLatest = latestInSeries(trends.weight) ?? readings.body?.latest_weight_lb ?? null;
  const weightDelta = trendDelta(trends.weight);
  const weightPoints = trends.weight?.daily ?? Array<null>(7).fill(null);

  const bfLatest = latestInSeries(trends.body_fat) ?? readings.body?.hume?.body_fat_pct ?? null;
  const bfDelta = trendDelta(trends.body_fat);
  const bfPoints = trends.body_fat?.daily ?? Array<null>(7).fill(null);

  const chronologicalLean = [...humeLeanHistory]
    .sort((a, b) => Date.parse(a.measured_at) - Date.parse(b.measured_at))
    .map((h) => h.lean_mass);
  const leanLatest = chronologicalLean.at(-1) ?? null;
  const leanPrev = chronologicalLean.length >= 2 ? chronologicalLean[chronologicalLean.length - 2]! : null;
  const leanDelta = leanLatest !== null && leanPrev !== null ? round1(leanLatest - leanPrev) : null;
  const leanPoints: Array<number | null> =
    chronologicalLean.length > 0 ? chronologicalLean.slice(-7) : Array<null>(7).fill(null);

  const deltaToTargetLb =
    weightLatest !== null && targetWeightLb !== null ? round1(weightLatest - targetWeightLb) : null;

  return {
    weight: { latest: weightLatest, delta: weightDelta, points: weightPoints },
    bodyFat: { latest: bfLatest, delta: bfDelta, points: bfPoints },
    leanMass: { latest: leanLatest, delta: leanDelta, points: leanPoints },
    targetWeightLb,
    deltaToTargetLb,
    hasAnyData: weightLatest !== null || bfLatest !== null || leanLatest !== null
  };
}

export async function loadBodyCompSummary(
  db: FitnessDb,
  trends: SevenDayTrends,
  readings: ReadingsSnapshot
): Promise<BodyCompSummary> {
  const [humeEntries, profiles] = await Promise.all([
    listHumeEntriesWithSegments(db),
    db.getAll("profile")
  ]);
  const profile = profiles[0];
  return buildBodyCompSummary({
    trends,
    readings,
    humeLeanHistory: humeEntries.map((h) => ({
      measured_at: h.entry.measured_at,
      lean_mass: h.entry.lean_mass
    })),
    targetWeightLb: profile?.target_weight_lb ?? null
  });
}

export async function saveTargetWeight(db: FitnessDb, targetWeightLb: number | null): Promise<ProfileRecord> {
  if (targetWeightLb !== null) {
    if (typeof targetWeightLb !== "number" || !Number.isFinite(targetWeightLb) || targetWeightLb < 50 || targetWeightLb > 600) {
      throw new Error("Target weight must be between 50 and 600 lb.");
    }
  }
  const profiles = await db.getAll("profile");
  const existing = profiles[0];
  if (!existing) {
    throw new Error("Profile not found.");
  }
  const updated: ProfileRecord = {
    ...existing,
    target_weight_lb: targetWeightLb === null ? null : round1(targetWeightLb)
  };
  await db.put("profile", updated);
  return updated;
}
