import type { NumericTrendSeries, SevenDayTrends } from "../data/trends.ts";

/**
 * PRE-LAUNCH REMOVE: sample readings for the Home health widget while device connections are
 * still being tested. Set this to false, then delete this file and its use in ui/homeView.ts.
 *
 * Display only. Nothing here is written to IndexedDB, sent to Grok, or used by a guardrail.
 */
export const USE_STUB_HEALTH_WIDGET = true;

/** The six Home trends, in display order. */
export const HEALTH_METRICS = ["readiness", "weight", "body_fat", "sleep", "hrv", "resting_hr"] as const;
export type HealthMetric = (typeof HEALTH_METRICS)[number];

export interface HealthWidgetSeries {
  series: NumericTrendSeries | null;
  /** True when these are sample values rather than the user's own readings. */
  sample: boolean;
}

const SAMPLE_DAILY: Record<HealthMetric, number[]> = {
  readiness: [78, 81, 79, 84, 82, 85, 86],
  weight: [184.2, 184.0, 183.6, 183.8, 183.3, 183.1, 182.9],
  body_fat: [18.4, 18.4, 18.3, 18.2, 18.2, 18.1, 18.1],
  sleep: [25_500, 26_400, 25_200, 27_300, 26_700, 27_600, 28_080],
  hrv: [56, 58, 55, 61, 60, 63, 64],
  resting_hr: [54, 54, 55, 53, 53, 52, 52]
};

const SAMPLE_BASELINE: Record<HealthMetric, number> = {
  readiness: 79,
  weight: 185.1,
  body_fat: 18.7,
  sleep: 25_800,
  hrv: 57,
  resting_hr: 54.5
};

function sampleSeries(metric: HealthMetric): NumericTrendSeries {
  const daily = [...SAMPLE_DAILY[metric]];
  const mean = daily.reduce((a, b) => a + b, 0) / daily.length;
  return {
    daily,
    mean_7d: Math.round(mean * 10) / 10,
    baseline: { mean: SAMPLE_BASELINE[metric], sd: null, n: 28 }
  };
}

const hasReading = (series: NumericTrendSeries | null): boolean => series?.daily.some((v) => v !== null) ?? false;

/** Real readings always win. A metric with none this week falls back to samples while the flag is on. */
export function healthWidgetTrends(
  real: SevenDayTrends,
  useStub: boolean = USE_STUB_HEALTH_WIDGET
): Record<HealthMetric, HealthWidgetSeries> {
  return Object.fromEntries(
    HEALTH_METRICS.map((metric) => {
      const series = real[metric];
      return [
        metric,
        useStub && !hasReading(series) ? { series: sampleSeries(metric), sample: true } : { series, sample: false }
      ];
    })
  ) as Record<HealthMetric, HealthWidgetSeries>;
}
