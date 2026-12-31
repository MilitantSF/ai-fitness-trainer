import type { FitnessDb } from "../db/client.ts";
import { addDaysIso, formatIsoWithOffset, formatTrainingDate } from "../db/dates.ts";
import type { BetaBundleTrigger, BetaExportBundleRecord } from "../db/schema.ts";
import { getAppSetting, setAppSetting } from "../data/settingsStore.ts";
import { buildBetaReport } from "./report.ts";
import { newId, pruneOldest } from "./redact.ts";
import { uploadPendingBetaReports } from "./upload.ts";

export const BETA_BUNDLE_RETENTION = 30;
export const BETA_MIDNIGHT_SETTING = "beta_midnight_auto_export";
export const BETA_POST_WORKOUT_SETTING = "beta_post_workout_auto_export";

/** Both automatic snapshots default ON for the beta week. */
export async function loadBetaAutoExportSettings(db: FitnessDb): Promise<{ midnight: boolean; postWorkout: boolean }> {
  const [midnight, postWorkout] = await Promise.all([
    getAppSetting<boolean>(db, BETA_MIDNIGHT_SETTING, true),
    getAppSetting<boolean>(db, BETA_POST_WORKOUT_SETTING, true)
  ]);
  return { midnight: midnight !== false, postWorkout: postWorkout !== false };
}

export async function setBetaAutoExportSetting(db: FitnessDb, which: "midnight" | "post_workout", on: boolean): Promise<void> {
  await setAppSetting(db, which === "midnight" ? BETA_MIDNIGHT_SETTING : BETA_POST_WORKOUT_SETTING, on);
}

async function saveBundle(db: FitnessDb, trigger: BetaBundleTrigger, date: string, now: Date): Promise<BetaExportBundleRecord> {
  const report = await buildBetaReport(db, now);
  const record: BetaExportBundleRecord = {
    id: newId(),
    date,
    trigger,
    created_at: formatIsoWithOffset(now),
    filename: report.filename,
    bundle_json: report.json,
    summary: report.summary
  };
  await db.add("beta_export_bundles", record);
  await pruneOldest(db, "beta_export_bundles", BETA_BUNDLE_RETENTION);
  // Post-workout and manual reports upload right away while the app is open.
  // Midnight reports upload on the next launch/resume. Silent; never throws.
  if (trigger !== "midnight") void uploadPendingBetaReports(db);
  return record;
}

export async function listBetaBundles(db: FitnessDb): Promise<BetaExportBundleRecord[]> {
  const all = await db.getAll("beta_export_bundles");
  return all.sort((a, b) => b.created_at.localeCompare(a.created_at));
}

/** Saves a fresh manual snapshot and returns it. */
export async function saveManualBetaBundle(db: FitnessDb, now: Date = new Date()): Promise<BetaExportBundleRecord> {
  return saveBundle(db, "manual", formatTrainingDate(now), now);
}

let midnightChain: Promise<unknown> = Promise.resolve();

/**
 * Saves the previous local day's midnight snapshot if it is missing.
 * Runs at local midnight and on boot/resume, so a phone asleep at midnight
 * catches up when the app opens. At most one midnight snapshot per date.
 */
export function runMidnightBetaSnapshot(db: FitnessDb, now: Date = new Date()): Promise<{ created: boolean; date: string; reason?: string }> {
  const run = midnightChain.then(async () => {
    const date = addDaysIso(formatTrainingDate(now), -1);
    const settings = await loadBetaAutoExportSettings(db);
    if (!settings.midnight) return { created: false, date, reason: "disabled" };
    const existing = await db.getByIndex("beta_export_bundles", "date", date);
    if (existing.some((b) => b.trigger === "midnight")) return { created: false, date, reason: "exists" };
    await saveBundle(db, "midnight", date, now);
    return { created: true, date };
  });
  midnightChain = run.catch(() => undefined);
  return run;
}

/** Saves a snapshot right after a workout is completed, when the toggle is on. Never throws. */
export async function runPostWorkoutBetaSnapshot(db: FitnessDb, now: Date = new Date()): Promise<BetaExportBundleRecord | null> {
  try {
    const settings = await loadBetaAutoExportSettings(db);
    if (!settings.postWorkout) return null;
    return await saveBundle(db, "post_workout", formatTrainingDate(now), now);
  } catch {
    return null;
  }
}
