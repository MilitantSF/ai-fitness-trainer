import { FitnessDb } from "../db/client.ts";
import { getDataEpoch } from "../db/dataEpoch.ts";
import { formatIsoWithOffset, toLocalIsoDate } from "../db/dates.ts";
import type { BodyMetricRecord, HealthKitMetricRecord, HealthKitWorkoutRecord } from "../db/schema.ts";
import { setAppSetting, type HaeLastImportSummary } from "./settingsStore.ts";

const KG_TO_LB = 2.2046226218;

export interface HaeImportResult {
  summary: HaeLastImportSummary;
  warnings: string[];
}

interface RawHaeMetricEntry {
  date?: string;
  qty?: number;
  value?: number;
  Avg?: number;
  avg?: number;
  asleep?: number;
  totalSleep?: number;
  inBed?: number;
  source?: string;
}

interface RawHaeMetricGroup {
  name?: string;
  units?: string;
  data?: RawHaeMetricEntry[];
}

interface RawHaeWorkout {
  name?: string;
  type?: string;
  start?: string;
  end?: string;
  duration?: number;
  metadata?: unknown;
  fitness_ai_previous_workouts?: unknown;
  activeEnergyBurned?: { qty?: number; units?: string } | number;
  avgHeartRate?: { qty?: number } | number;
  maxHeartRate?: { qty?: number } | number;
  heartRateData?: Array<{ Avg?: number; Max?: number; qty?: number }>;
}

function normalizeMetricName(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "");
}

/**
 * Converts a Health Auto Export reading to canonical units (§2.2):
 * - weight & mass -> lb
 * - durations -> seconds
 * - HRV -> ms
 * - body fat -> percentage (0-100)
 */
export function toCanonicalValue(
  metricName: string,
  value: number,
  units: string
): { canonical: number; canonicalUnits: string } {
  const u = units.trim().toLowerCase();
  const m = normalizeMetricName(metricName);

  // Weight / mass metrics
  if (
    m.includes("weight") ||
    m.includes("mass") ||
    u === "kg" ||
    u === "kilogram" ||
    u === "kilograms" ||
    u === "lb" ||
    u === "lbs" ||
    u === "pound" ||
    u === "pounds"
  ) {
    if (u === "kg" || u === "kilogram" || u === "kilograms") {
      return { canonical: Math.round(value * KG_TO_LB * 100) / 100, canonicalUnits: "lb" };
    }
    if (u === "g" || u === "gram" || u === "grams") {
      return { canonical: Math.round((value / 1000) * KG_TO_LB * 100) / 100, canonicalUnits: "lb" };
    }
    return { canonical: Math.round(value * 100) / 100, canonicalUnits: "lb" };
  }

  // HRV
  if (m.includes("hrv") || m.includes("heart_rate_variability")) {
    if (u === "s" || u === "sec" || u === "seconds") {
      return { canonical: Math.round(value * 1000 * 10) / 10, canonicalUnits: "ms" };
    }
    return { canonical: Math.round(value * 10) / 10, canonicalUnits: "ms" };
  }

  // Sleep / durations
  if (
    m.includes("sleep") ||
    m.includes("duration") ||
    m.includes("time_in_bed") ||
    m.includes("exercise_time") ||
    u === "hr" ||
    u === "hrs" ||
    u === "hour" ||
    u === "hours" ||
    u === "min" ||
    u === "mins" ||
    u === "minute" ||
    u === "minutes" ||
    u === "s" ||
    u === "sec" ||
    u === "seconds"
  ) {
    if (u === "hr" || u === "hrs" || u === "hour" || u === "hours") {
      return { canonical: Math.round(value * 3600), canonicalUnits: "s" };
    }
    if (u === "min" || u === "mins" || u === "minute" || u === "minutes") {
      return { canonical: Math.round(value * 60), canonicalUnits: "s" };
    }
    return { canonical: Math.round(value), canonicalUnits: "s" };
  }

  // Body fat percentage
  if (m.includes("body_fat")) {
    const pct = value > 0 && value <= 1 ? value * 100 : value;
    return { canonical: Math.round(pct * 100) / 100, canonicalUnits: "%" };
  }

  return { canonical: Math.round(value * 100) / 100, canonicalUnits: units || "unit" };
}

function normalizeTimestamp(rawDate: string): { iso: string; day: string } | null {
  // Health Auto Export dates often look like "2026-12-18 07:30:00 -0800" or ISO-8601
  const normalized = rawDate
    .trim()
    .replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})\s*([+-]\d{2})(\d{2})$/, "$1T$2$3:$4")
    .replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})$/, "$1T$2");
  const parsed = new Date(normalized);
  if (Number.isNaN(parsed.getTime())) return null;
  const iso = formatIsoWithOffset(parsed);
  const day = /^d{4}-d{2}-d{2}/.test(rawDate.trim())
    ? rawDate.trim().slice(0, 10)
    : toLocalIsoDate(parsed);
  return { iso, day };
}

function extractNumeric(entry: RawHaeMetricEntry): number | null {
  for (const candidate of [entry.qty, entry.value, entry.Avg, entry.avg, entry.totalSleep, entry.asleep, entry.inBed]) {
    if (typeof candidate === "number" && Number.isFinite(candidate)) return candidate;
  }
  return null;
}

interface WorkoutDescription {
  name?: unknown;
  type?: unknown;
  start?: unknown;
  end?: unknown;
  duration?: unknown;
}

function objectOrNull(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function workoutSyncIdentifier(metadata: unknown): string | undefined {
  const m = objectOrNull(metadata);
  if (!m) return undefined;
  for (const value of [m.HKMetadataKeySyncIdentifier, m.HKExternalUUID]) {
    if (typeof value === "string" && value.trim() !== "") return value;
  }
  return undefined;
}

function workoutSyncVersion(metadata: unknown): number | undefined {
  const value = objectOrNull(metadata)?.HKMetadataKeySyncVersion;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

/** Higher sync version wins; missing or tied versions favor the later arrival. */
function laterWorkoutWins(existing: number | undefined, incoming: number | undefined): boolean {
  return !(existing !== undefined && incoming !== undefined && incoming < existing);
}

function workoutDuration(w: WorkoutDescription, startIso: string, endIso: string): number {
  // Duration in seconds (HAE exports seconds by default; if <= 0 compute from start/end)
  return typeof w.duration === "number" && Number.isFinite(w.duration) && w.duration > 0
    ? Math.round(w.duration)
    : Math.max(0, Math.round((Date.parse(endIso) - Date.parse(startIso)) / 1000));
}

function workoutFallbackKey(w: { type: string; start: string; duration: number }): string {
  return JSON.stringify([w.type, w.start, w.duration]);
}

/** Keys of earlier versions collapsed by the relay, used only to replace records saved before IDs were stored. */
function previousWorkoutKeys(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const keys: string[] = [];
  for (const item of value) {
    const previous = objectOrNull(item);
    if (!previous || typeof previous.start !== "string") continue;
    const start = normalizeTimestamp(previous.start);
    const end = typeof previous.end === "string" ? normalizeTimestamp(previous.end) : start;
    if (!start || !end) continue;
    const type = String(previous.name ?? previous.type ?? "Workout").trim() || "Workout";
    keys.push(workoutFallbackKey({
      type,
      start: start.iso,
      duration: workoutDuration(previous, start.iso, end.iso)
    }));
  }
  return keys;
}

const importQueues = new WeakMap<FitnessDb, Promise<unknown>>();

/** Serialize manual and automatic imports so concurrent imports cannot create duplicates. */
export function importHealthAutoExportJson(
  db: FitnessDb,
  rawJson: string,
  filename = "health-auto-export.json",
  now: Date = new Date()
): Promise<HaeImportResult> {
  const epoch = getDataEpoch(db);
  const previous = importQueues.get(db) ?? Promise.resolve();
  const task = previous.catch(() => undefined).then(() => {
    if (getDataEpoch(db) !== epoch) throw new Error("App data changed before the health import completed.");
    return importHealthAutoExportJsonNow(db, rawJson, filename, now);
  });
  importQueues.set(db, task);
  void task.finally(() => {
    if (importQueues.get(db) === task) importQueues.delete(db);
  }).catch(() => undefined);
  return task;
}

export async function waitForHealthAutoExportImports(db: FitnessDb): Promise<void> {
  try {
    await importQueues.get(db);
  } catch {
    // A failed import does not prevent resetting or restoring data.
  }
}

async function importHealthAutoExportJsonNow(
  db: FitnessDb,
  rawJson: string,
  filename = "health-auto-export.json",
  now: Date = new Date()
): Promise<HaeImportResult> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error("Selected file is not valid JSON.");
  }

  if (!parsed || typeof parsed !== "object") {
    throw new Error("Health Auto Export JSON must be an object.");
  }

  const root = parsed as {
    data?: { metrics?: RawHaeMetricGroup[]; workouts?: RawHaeWorkout[] };
    metrics?: RawHaeMetricGroup[];
    workouts?: RawHaeWorkout[];
  };

  const metricGroups = root.data?.metrics ?? root.metrics ?? [];
  const rawWorkouts = root.data?.workouts ?? root.workouts ?? [];

  if (!Array.isArray(metricGroups) && !Array.isArray(rawWorkouts)) {
    throw new Error("No metrics or workouts arrays found in this Health Auto Export file.");
  }

  const warnings: string[] = [];
  const existingMetrics = await db.getAll("healthkit_metrics");
  const metricDedupeSet = new Set(
    existingMetrics.map((m) => `${m.metric_name}|${m.measured_at}|${m.source}`)
  );

  const existingWorkouts = await db.getAll("healthkit_workouts");
  const storedWorkouts = new Map<number, HealthKitWorkoutRecord>();
  for (const workout of existingWorkouts) {
    if (workout.id !== undefined) storedWorkouts.set(workout.id, workout);
  }

  const collapseWorkoutMatches = async (
    matches: HealthKitWorkoutRecord[],
    winner: HealthKitWorkoutRecord,
    changed: boolean
  ): Promise<void> => {
    const primaryId = matches[0]!.id!;
    if (changed || matches.length > 1) {
      const saved = { ...winner, id: primaryId };
      await db.put("healthkit_workouts", saved);
      storedWorkouts.set(primaryId, saved);
      for (const extra of matches.slice(1)) {
        await db.delete("healthkit_workouts", extra.id!);
        storedWorkouts.delete(extra.id!);
      }
    }
  };

  // Collapse any duplicates already stored with the same source identifier.
  const identifiedWorkouts = new Map<string, HealthKitWorkoutRecord[]>();
  for (const workout of storedWorkouts.values()) {
    if (!workout.sync_identifier) continue;
    const group = identifiedWorkouts.get(workout.sync_identifier);
    if (group) group.push(workout);
    else identifiedWorkouts.set(workout.sync_identifier, [workout]);
  }
  for (const group of identifiedWorkouts.values()) {
    if (group.length < 2) continue;
    let winner = group[0]!;
    for (const candidate of group.slice(1)) {
      if (laterWorkoutWins(winner.sync_version, candidate.sync_version)) winner = candidate;
    }
    await collapseWorkoutMatches(group, winner, true);
  }

  const existingBody = await db.getAll("body_metrics");
  const bodyByTimestamp = new Map<string, BodyMetricRecord>();
  for (const b of existingBody) {
    if (b.source === "apple_health") {
      bodyByTimestamp.set(b.measured_at, b);
    }
  }

  let metricsAdded = 0;
  let metricsSkipped = 0;
  let workoutsAdded = 0;
  let workoutsSkipped = 0;
  let latestMeasuredMs = 0;
  let latestMeasuredAt: string | null = null;

  for (const group of Array.isArray(metricGroups) ? metricGroups : []) {
    if (!group || typeof group.name !== "string" || !Array.isArray(group.data)) continue;
    const metricName = normalizeMetricName(group.name);
    const units = typeof group.units === "string" ? group.units : "";

    for (const entry of group.data) {
      if (!entry || typeof entry.date !== "string") continue;
      const ts = normalizeTimestamp(entry.date);
      if (!ts) {
        warnings.push(`Skipped unparseable timestamp for ${metricName}: ${entry.date}`);
        continue;
      }
      const numVal = extractNumeric(entry);
      if (numVal === null) continue;

      const source = typeof entry.source === "string" && entry.source.trim() ? entry.source.trim() : "apple_health";
      const dedupeKey = `${metricName}|${ts.iso}|${source}`;

      const ms = Date.parse(ts.iso);
      if (!Number.isNaN(ms) && ms > latestMeasuredMs) {
        latestMeasuredMs = ms;
        latestMeasuredAt = ts.iso;
      }

      if (metricDedupeSet.has(dedupeKey)) {
        metricsSkipped += 1;
        continue;
      }

      const { canonical } = toCanonicalValue(metricName, numVal, units);
      const record: HealthKitMetricRecord = {
        metric_name: metricName,
        value: numVal,
        units,
        canonical_value: canonical,
        source,
        measured_at: ts.iso,
        day: ts.day
      };

      await db.add("healthkit_metrics", record);
      metricDedupeSet.add(dedupeKey);
      metricsAdded += 1;

      // Mirror weight / body fat / lean mass into body_metrics (apple_health)
      if (
        metricName === "weight_body_mass" ||
        metricName === "body_mass" ||
        metricName === "weight" ||
        metricName === "body_fat_percentage" ||
        metricName === "lean_body_mass"
      ) {
        const existing = bodyByTimestamp.get(ts.iso);
        const bodyRec: BodyMetricRecord = existing
          ? { ...existing }
          : {
              measured_at: ts.iso,
              weight_lb: null,
              body_fat_pct: null,
              lean_mass_lb: null,
              source: "apple_health"
            };
        if (metricName === "body_fat_percentage") bodyRec.body_fat_pct = canonical;
        else if (metricName === "lean_body_mass") bodyRec.lean_mass_lb = canonical;
        else bodyRec.weight_lb = canonical;

        const savedId = await db.put("body_metrics", bodyRec);
        bodyRec.id = Number(savedId);
        bodyByTimestamp.set(ts.iso, bodyRec);
      }
    }
  }

  for (const w of Array.isArray(rawWorkouts) ? rawWorkouts : []) {
    if (!w || typeof w.start !== "string") continue;
    const startTs = normalizeTimestamp(w.start);
    const endTs = typeof w.end === "string" ? normalizeTimestamp(w.end) : startTs;
    if (!startTs || !endTs) continue;

    const workoutType = String(w.name ?? w.type ?? "Workout").trim() || "Workout";
    const ms = Date.parse(endTs.iso);
    if (!Number.isNaN(ms) && ms > latestMeasuredMs) {
      latestMeasuredMs = ms;
      latestMeasuredAt = endTs.iso;
    }

    const durationSec = workoutDuration(w, startTs.iso, endTs.iso);

    const energy =
      typeof w.activeEnergyBurned === "number"
        ? w.activeEnergyBurned
        : typeof w.activeEnergyBurned?.qty === "number"
          ? w.activeEnergyBurned.qty
          : null;

    const avgHr =
      typeof w.avgHeartRate === "number"
        ? w.avgHeartRate
        : typeof w.avgHeartRate?.qty === "number"
          ? w.avgHeartRate.qty
          : null;

    const maxHr =
      typeof w.maxHeartRate === "number"
        ? w.maxHeartRate
        : typeof w.maxHeartRate?.qty === "number"
          ? w.maxHeartRate.qty
          : null;

    const rec: HealthKitWorkoutRecord = {
      type: workoutType,
      start: startTs.iso,
      end: endTs.iso,
      duration: durationSec,
      energy: energy !== null ? Math.round(energy) : null,
      avg_hr: avgHr !== null ? Math.round(avgHr) : null,
      max_hr: maxHr !== null ? Math.round(maxHr) : null
    };

    const syncIdentifier = workoutSyncIdentifier(w.metadata);
    const syncVersion = workoutSyncVersion(w.metadata);
    const fallbackKey = workoutFallbackKey(rec);

    if (!syncIdentifier) {
      const duplicate = Array.from(storedWorkouts.values()).some(
        (existing) => workoutFallbackKey(existing) === fallbackKey
      );
      if (duplicate) {
        workoutsSkipped += 1;
        continue;
      }
    } else {
      rec.sync_identifier = syncIdentifier;
      if (syncVersion !== undefined) rec.sync_version = syncVersion;

      const unidentifiedKeys = new Set([
        fallbackKey,
        ...previousWorkoutKeys(w.fitness_ai_previous_workouts)
      ]);
      const matches = Array.from(storedWorkouts.values()).filter((existing) =>
        existing.sync_identifier
          ? existing.sync_identifier === syncIdentifier
          : unidentifiedKeys.has(workoutFallbackKey(existing))
      );
      if (matches.length > 0) {
        const identified = matches.find((existing) => existing.sync_identifier === syncIdentifier);
        const useIncoming = !identified || laterWorkoutWins(identified.sync_version, rec.sync_version);
        await collapseWorkoutMatches(matches, useIncoming ? rec : identified!, useIncoming);
        workoutsSkipped += 1;
        continue;
      }
    }

    const savedId = Number(await db.add("healthkit_workouts", rec));
    storedWorkouts.set(savedId, { ...rec, id: savedId });
    workoutsAdded += 1;
  }

  const summary: HaeLastImportSummary = {
    imported_at: formatIsoWithOffset(now),
    filename,
    metrics_added: metricsAdded,
    metrics_skipped: metricsSkipped,
    workouts_added: workoutsAdded,
    workouts_skipped: workoutsSkipped,
    latest_measured_at: latestMeasuredAt
  };

  await setAppSetting(db, "hae_last_import", summary);
  return { summary, warnings };
}
