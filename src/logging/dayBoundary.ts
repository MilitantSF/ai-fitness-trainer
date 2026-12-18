import { FitnessDb } from "../db/client.ts";
import { formatIsoWithOffset, formatTrainingDate } from "../db/dates.ts";
import type { ProfileRecord } from "../db/schema.ts";

const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;

export interface DayBoundaryStatus {
  currentTrainingDay: string;
  startedAt: string;
  hoursElapsed: number;
  shouldPromptRollover: boolean;
  hasInProgressWorkout: boolean;
}

function nextYmd(ymd: string): string {
  const [y, m, d] = ymd.split("-").map(Number);
  const dt = new Date(y!, (m ?? 1) - 1, (d ?? 1) + 1);
  return formatTrainingDate(dt);
}

/**
 * Checks the 24-hour rolling training day boundary (§3.4).
 * A training day is never cut at midnight; it stays open until the user rolls it over
 * or 24 hours have elapsed. Never closes an in-progress workout automatically.
 */
export async function getDayBoundaryStatus(
  db: FitnessDb,
  now: Date = new Date()
): Promise<DayBoundaryStatus> {
  const [profiles, inProgressLogs] = await Promise.all([
    db.getAll("profile"),
    db.getByIndex("workout_logs", "state", "in_progress")
  ]);

  const profile = profiles[0];
  const currentTrainingDay = profile?.current_training_day ?? formatTrainingDate(now);
  const startedAt = profile?.training_day_started_at ?? formatIsoWithOffset(now);

  const startedMs = Date.parse(startedAt);
  const elapsedMs = Number.isNaN(startedMs) ? 0 : Math.max(0, now.getTime() - startedMs);
  const hoursElapsed = Math.round((elapsedMs / (60 * 60 * 1000)) * 10) / 10;

  return {
    currentTrainingDay,
    startedAt,
    hoursElapsed,
    shouldPromptRollover: elapsedMs >= TWENTY_FOUR_HOURS_MS,
    hasInProgressWorkout: inProgressLogs.length > 0
  };
}

/**
 * Rolls over to a new training day (§3.4).
 * If a workout is in progress and confirmWithInProgress is not true, throws so the UI
 * asks the user first — an in-progress workout is never closed by rollover.
 */
export async function rolloverTrainingDay(
  db: FitnessDb,
  options: { confirmWithInProgress?: boolean; now?: Date } = {}
): Promise<ProfileRecord> {
  const now = options.now ?? new Date();
  const inProgress = await db.getByIndex("workout_logs", "state", "in_progress");
  if (inProgress.length > 0 && !options.confirmWithInProgress) {
    throw new Error(
      "A workout is still in progress. Confirm before starting a new training day (your in-progress workout will remain open)."
    );
  }

  const profiles = await db.getAll("profile");
  const profile = profiles[0];
  if (!profile) {
    throw new Error("Profile record not initialized.");
  }

  const calendarToday = formatTrainingDate(now);
  const nextDay =
    calendarToday > profile.current_training_day
      ? calendarToday
      : nextYmd(profile.current_training_day);

  const updated: ProfileRecord = {
    ...profile,
    current_training_day: nextDay,
    training_day_started_at: formatIsoWithOffset(now)
  };
  await db.put("profile", updated);
  return updated;
}
