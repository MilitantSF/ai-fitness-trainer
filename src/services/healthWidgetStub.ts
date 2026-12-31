import type { NumericTrendSeries, SevenDayTrends } from "../data/trends.ts";

/**
 * Beta: sample readings are disabled. Home shows only the user's own readings from Oura or
 * Apple Health, or a clean empty state. The sample generator below is kept only for tests.
 *
 * Display only. Nothing here is written to IndexedDB, sent to Grok, or used by a guardrail.
 */
export const USE_STUB_HEALTH_WIDGET = false;

/** The four Readiness & Recovery Home trends, in display order (weight & body fat moved to Body Composition). */
export const HEALTH_METRICS = ["readiness", "sleep", "hrv", "resting_hr"] as const;
export type HealthMetric = (typeof HEALTH_METRICS)[number];

export interface HealthWidgetSeries {
  series: NumericTrendSeries | null;
  /** True when these are sample values rather than the user's own readings. */
  sample: boolean;
}

const SAMPLE_DAILY: Record<HealthMetric, number[]> = {
  readiness: [78, 81, 79, 84, 82, 85, 86],
  sleep: [25_500, 26_400, 25_200, 27_300, 26_700, 27_600, 28_080],
  hrv: [56, 58, 55, 61, 60, 63, 64],
  resting_hr: [54, 54, 55, 53, 53, 52, 52]
};

const SAMPLE_BASELINE: Record<HealthMetric, number> = {
  readiness: 79,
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
