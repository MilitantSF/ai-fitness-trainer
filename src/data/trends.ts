import { computeCompositeStrengthScore } from "../catalog/catalog.ts";
import { FitnessDb } from "../db/client.ts";
import { addDaysIso } from "../db/dates.ts";
import type { RecoveryLevel } from "../db/enums.ts";
import type { HealthKitWorkoutRecord, OuraDailyRecord } from "../db/schema.ts";
import { getEffectiveParameters } from "../parameters/engine.ts";
import { getLatestHumeEntry } from "./hume.ts";
import { loadIntegrationSettings } from "./settingsStore.ts";

export type MissingSource = "oura" | "healthkit" | "body";

export interface NumericTrendSeries {
  daily: Array<number | null>; // 7 values ordered oldest -> newest (ending on currentTrainingDay)
  mean_7d: number | null;
  baseline: {
    mean: number | null;
    sd: number | null;
    n: number;
  };
}

export interface SevenDayTrends {
  weight: NumericTrendSeries | null;
  body_fat: NumericTrendSeries | null;
  recovery: Array<RecoveryLevel | null>;
  composite_strength_score: number | null;
  sleep: NumericTrendSeries | null;
  hrv: NumericTrendSeries | null;
  resting_hr: NumericTrendSeries | null;
  readiness: NumericTrendSeries | null;
  temperature_deviation: NumericTrendSeries | null;
}

export interface DataQualityBanner {
  source: MissingSource;
  level: "warn" | "info";
  title: string;
  detail: string;
  actionLabel: string;
  actionType: "open-integrations" | "import-hae" | "open-hume";
}

export interface DataQualityStatus {
  missing_sources: MissingSource[];
  oura_stale: boolean;
  healthkit_stale: boolean;
  body_stale: boolean;
  suspect_night: {
    is_suspect: boolean;
    day: string | null;
    reasons: string[];
  };
  banners: DataQualityBanner[];
}

export interface ReadingsSnapshot {
  oura: {
    day: string;
    readiness_score: number | null;
    sleep_score: number | null;
    hrv_avg: number | null;
    resting_hr: number | null;
    total_sleep_sec: number | null;
    efficiency: number | null;
    temp_deviation: number | null;
    suspect: boolean;
    suspect_reasons: string[];
  } | null;
  healthkit: {
    resting_hr: number | null;
    hrv_ms: number | null;
    sleep_sec: number | null;
    workouts_last_48h: Array<{
      type: string;
      start: string;
      duration_sec: number;
      energy: number | null;
    }>;
  } | null;
  body: {
    latest_weight_lb: number | null;
    hume: {
      measured_at: string;
      body_fat_pct: number | null;
      lean_mass: number;
      skeletal_muscle_mass: number | null;
      visceral_fat: number | null;
      bmr: number | null;
      is_partial: boolean;
    } | null;
  } | null;
  missing_sources: MissingSource[];
  suspect_night: boolean;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function computeStats(values: number[]): { mean: number | null; sd: number | null; n: number } {
  const n = values.length;
  if (n === 0) return { mean: null, sd: null, n: 0 };
  const mean = values.reduce((a, b) => a + b, 0) / n;
  const variance = values.reduce((acc, v) => acc + (v - mean) ** 2, 0) / n;
  return { mean: round2(mean), sd: round2(Math.sqrt(variance)), n };
}

function buildNumericTrend(
  dayMap: Map<string, number>,
  sevenDays: string[],
  baselineDays: string[]
): NumericTrendSeries | null {
  const daily = sevenDays.map((d) => (dayMap.has(d) ? round2(dayMap.get(d)!) : null));
  const nonNull7 = daily.filter((v): v is number => v !== null);
  const baselineVals = baselineDays
    .map((d) => dayMap.get(d))
    .filter((v): v is number => v !== undefined);

  if (nonNull7.length === 0 && baselineVals.length === 0) {
    return null;
  }

  const mean7d = nonNull7.length > 0 ? round2(nonNull7.reduce((a, b) => a + b, 0) / nonNull7.length) : null;
  return {
    daily,
    mean_7d: mean7d,
    baseline: computeStats(baselineVals)
  };
}

export async function getDataQualityStatus(
  db: FitnessDb,
  now: Date = new Date()
): Promise<DataQualityStatus> {
  const [params, settings, ouraRecords, hkMetrics, bodyMetrics, humeEntries] = await Promise.all([
    getEffectiveParameters(db),
    loadIntegrationSettings(db),
    db.getAll("oura_daily"),
    db.getAll("healthkit_metrics"),
    db.getAll("body_metrics"),
    db.getAll("hume_entries")
  ]);

  const staleHours = params.find((p) => p.definition.key === "hae_stale_hours")?.value ?? 36;
  const staleMs = staleHours * 60 * 60 * 1000;
  const nowMs = now.getTime();

  // Oura freshness & suspect night
  const sortedOura = [...ouraRecords].sort((a, b) => b.day.localeCompare(a.day));
  const latestOura: OuraDailyRecord | undefined = sortedOura[0];
  const ouraLastMs = latestOura ? Date.parse(latestOura.fetched_at) : NaN;
  const ouraStale =
    !latestOura ||
    Number.isNaN(ouraLastMs) ||
    nowMs - ouraLastMs > staleMs ||
    settings.oura_status === "needs_reauth" ||
    settings.oura_status === "permission_error";

  // HealthKit freshness
  let latestHkMs = 0;
  for (const m of hkMetrics) {
    const ms = Date.parse(m.measured_at);
    if (!Number.isNaN(ms) && ms > latestHkMs) latestHkMs = ms;
  }
  const healthkitStale = latestHkMs === 0 || nowMs - latestHkMs > staleMs;

  // Body / Hume freshness
  let latestBodyMs = 0;
  for (const b of bodyMetrics) {
    const ms = Date.parse(b.measured_at);
    if (!Number.isNaN(ms) && ms > latestBodyMs) latestBodyMs = ms;
  }
  for (const h of humeEntries) {
    const ms = Date.parse(h.measured_at);
    if (!Number.isNaN(ms) && ms > latestBodyMs) latestBodyMs = ms;
  }
  const bodyStale = latestBodyMs === 0;

  const missingSources: MissingSource[] = [];
  if (ouraStale) missingSources.push("oura");
  if (healthkitStale) missingSources.push("healthkit");
  if (bodyStale) missingSources.push("body");

  const banners: DataQualityBanner[] = [];
  if (settings.oura_status === "needs_reauth") {
    banners.push({
      source: "oura",
      level: "warn",
      title: "Reconnect Oura",
      detail: settings.oura_last_error ?? "Your Oura session expired and needs reconnection.",
      actionLabel: "Open Integrations",
      actionType: "open-integrations"
    });
  } else if (settings.oura_status === "permission_error") {
    banners.push({
      source: "oura",
      level: "warn",
      title: "Oura membership or permission issue",
      detail: "Previous Oura data is kept as stale until permissions are restored.",
      actionLabel: "Open Integrations",
      actionType: "open-integrations"
    });
  } else if (ouraStale) {
    banners.push({
      source: "oura",
      level: "info",
      title: latestOura ? "Oura data is stale" : "Oura Ring not synced",
      detail: latestOura
        ? `Last Oura sync is older than ${staleHours}h (data-quality mark only).`
        : "Connect Oura Ring or import Apple Health data for readiness and sleep trends.",
      actionLabel: "Sync / Connect",
      actionType: "open-integrations"
    });
  }

  if (healthkitStale) {
    banners.push({
      source: "healthkit",
      level: "info",
      title: latestHkMs > 0 ? "Apple Health data is stale" : "Apple Health not imported",
      detail:
        latestHkMs > 0
          ? `Last Health Auto Export reading is older than ${staleHours}h (data-quality mark only).`
          : "Import a Health Auto Export JSON file to include weight, sleep, HRV, and workouts.",
      actionLabel: "Import JSON",
      actionType: "import-hae"
    });
  }

  if (bodyStale) {
    banners.push({
      source: "body",
      level: "info",
      title: "No body composition entry yet",
      detail: "Log your weekly Hume Pod metrics so body fat and lean mass trends are tracked.",
      actionLabel: "Log Hume Pod",
      actionType: "open-hume"
    });
  }

  return {
    missing_sources: missingSources,
    oura_stale: ouraStale,
    healthkit_stale: healthkitStale,
    body_stale: bodyStale,
    suspect_night: {
      is_suspect: Boolean(latestOura?.suspect),
      day: latestOura?.day ?? null,
      reasons: latestOura?.suspect_reasons ?? []
    },
    banners
  };
}

export async function computeSevenDayTrendsAndReadings(
  db: FitnessDb,
  currentTrainingDay: string,
  now: Date = new Date()
): Promise<{ trends_7d: SevenDayTrends; readings: ReadingsSnapshot; quality: DataQualityStatus }> {
  const [params, ouraRecords, hkMetrics, hkWorkouts, bodyMetrics, humeEntries, recoveryCalls, strengthScore, quality, latestHume] =
    await Promise.all([
      getEffectiveParameters(db),
      db.getAll("oura_daily"),
      db.getAll("healthkit_metrics"),
      db.getAll("healthkit_workouts"),
      db.getAll("body_metrics"),
      db.getAll("hume_entries"),
      db.getAll("recovery_calls"),
      computeCompositeStrengthScore(db),
      getDataQualityStatus(db, now),
      getLatestHumeEntry(db)
    ]);

  const baselineNights = Math.max(7, Math.round(params.find((p) => p.definition.key === "baseline_nights")?.value ?? 30));

  const sevenDays: string[] = [];
  for (let i = 6; i >= 0; i--) {
    sevenDays.push(addDaysIso(currentTrainingDay, -i));
  }
  const baselineDays: string[] = [];
  for (let i = baselineNights - 1; i >= 0; i--) {
    baselineDays.push(addDaysIso(currentTrainingDay, -i));
  }

  // Build per-day maps
  const weightMap = new Map<string, number>();
  const bodyFatMap = new Map<string, number>();
  const sleepMap = new Map<string, number>();
  const hrvMap = new Map<string, number>();
  const restingHrMap = new Map<string, number>();
  const readinessMap = new Map<string, number>();
  const tempDevMap = new Map<string, number>();

  // HealthKit metrics first (Oura overlays sleep/HRV/RHR when present)
  const sortedHk = [...hkMetrics].sort((a, b) => Date.parse(a.measured_at) - Date.parse(b.measured_at));
  let latestHkRhr: number | null = null;
  let latestHkHrv: number | null = null;
  let latestHkSleep: number | null = null;

  for (const m of sortedHk) {
    const k = m.metric_name.toLowerCase();
    if (k === "weight_body_mass" || k === "body_mass" || k === "weight") {
      weightMap.set(m.day, m.canonical_value);
    } else if (k === "body_fat_percentage") {
      bodyFatMap.set(m.day, m.canonical_value);
    } else if (k.includes("sleep")) {
      sleepMap.set(m.day, m.canonical_value);
      latestHkSleep = m.canonical_value;
    } else if (k.includes("hrv") || k.includes("heart_rate_variability")) {
      hrvMap.set(m.day, m.canonical_value);
      latestHkHrv = m.canonical_value;
    } else if (k.includes("resting_heart_rate")) {
      restingHrMap.set(m.day, m.canonical_value);
      latestHkRhr = m.canonical_value;
    }
  }

  // Body metrics & Hume entries
  const sortedBody = [...bodyMetrics].sort((a, b) => Date.parse(a.measured_at) - Date.parse(b.measured_at));
  let latestWeightLb: number | null = null;
  for (const b of sortedBody) {
    const day = b.measured_at.slice(0, 10);
    if (b.weight_lb !== null) {
      weightMap.set(day, b.weight_lb);
      latestWeightLb = b.weight_lb;
    }
    if (b.body_fat_pct !== null) {
      bodyFatMap.set(day, b.body_fat_pct);
    }
  }
  const sortedHume = [...humeEntries].sort((a, b) => Date.parse(a.measured_at) - Date.parse(b.measured_at));
  for (const h of sortedHume) {
    const day = h.measured_at.slice(0, 10);
    if (h.body_fat_pct !== null) {
      bodyFatMap.set(day, h.body_fat_pct);
    }
    if (h.weight_lb !== null) {
      weightMap.set(day, h.weight_lb);
      latestWeightLb = h.weight_lb;
    }
  }

  // Oura daily records
  const sortedOura = [...ouraRecords].sort((a, b) => a.day.localeCompare(b.day));
  for (const o of sortedOura) {
    if (o.total_sleep_sec !== null) sleepMap.set(o.day, o.total_sleep_sec);
    if (o.hrv_avg !== null) hrvMap.set(o.day, o.hrv_avg);
    if (o.resting_hr !== null) restingHrMap.set(o.day, o.resting_hr);
    if (o.readiness_score !== null) readinessMap.set(o.day, o.readiness_score);
    if (o.temp_deviation !== null) tempDevMap.set(o.day, o.temp_deviation);
  }

  // Recovery calls (last 7 days)
  const recoveryByDay = new Map<string, RecoveryLevel>();
  for (const rc of recoveryCalls) {
    recoveryByDay.set(rc.day, rc.level);
  }
  const recoverySeries: Array<RecoveryLevel | null> = sevenDays.map((d) => recoveryByDay.get(d) ?? null);

  const trends_7d: SevenDayTrends = {
    weight: buildNumericTrend(weightMap, sevenDays, baselineDays),
    body_fat: buildNumericTrend(bodyFatMap, sevenDays, baselineDays),
    recovery: recoverySeries,
    composite_strength_score: strengthScore.scorePct,
    sleep: buildNumericTrend(sleepMap, sevenDays, baselineDays),
    hrv: buildNumericTrend(hrvMap, sevenDays, baselineDays),
    resting_hr: buildNumericTrend(restingHrMap, sevenDays, baselineDays),
    readiness: buildNumericTrend(readinessMap, sevenDays, baselineDays),
    temperature_deviation: buildNumericTrend(tempDevMap, sevenDays, baselineDays)
  };

  const latestOura = sortedOura[sortedOura.length - 1] ?? null;
  const cutoff48h = now.getTime() - 48 * 60 * 60 * 1000;
  const recentWorkouts: HealthKitWorkoutRecord[] = hkWorkouts.filter(
    (w) => !Number.isNaN(Date.parse(w.start)) && Date.parse(w.start) >= cutoff48h
  );

  const readings: ReadingsSnapshot = {
    oura: latestOura
      ? {
          day: latestOura.day,
          readiness_score: latestOura.readiness_score,
          sleep_score: latestOura.sleep_score,
          hrv_avg: latestOura.hrv_avg,
          resting_hr: latestOura.resting_hr,
          total_sleep_sec: latestOura.total_sleep_sec,
          efficiency: latestOura.efficiency,
          temp_deviation: latestOura.temp_deviation,
          suspect: latestOura.suspect,
          suspect_reasons: latestOura.suspect_reasons
        }
      : null,
    healthkit:
      latestHkRhr !== null || latestHkHrv !== null || latestHkSleep !== null || recentWorkouts.length > 0
        ? {
            resting_hr: latestHkRhr,
            hrv_ms: latestHkHrv,
            sleep_sec: latestHkSleep,
            workouts_last_48h: recentWorkouts.map((w) => ({
              type: w.type,
              start: w.start,
              duration_sec: w.duration,
              energy: w.energy
            }))
          }
        : null,
    body:
      latestWeightLb !== null || latestHume !== null
        ? {
            latest_weight_lb: latestWeightLb,
            hume: latestHume
              ? {
                  measured_at: latestHume.entry.measured_at,
                  body_fat_pct: latestHume.entry.body_fat_pct,
                  lean_mass: latestHume.entry.lean_mass,
                  skeletal_muscle_mass: latestHume.entry.skeletal_muscle_mass,
                  visceral_fat: latestHume.entry.visceral_fat,
                  bmr: latestHume.entry.bmr,
                  is_partial: latestHume.entry.is_partial
                }
              : null
          }
        : null,
    missing_sources: quality.missing_sources,
    suspect_night: quality.suspect_night.is_suspect
  };

  return { trends_7d, readings, quality };
}
