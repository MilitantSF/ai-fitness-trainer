import { FitnessDb } from "../db/client.ts";
import { formatIsoWithOffset, formatTrainingDate } from "../db/dates.ts";

export interface DayBoundaryStatus {
  currentTrainingDay: string;
  startedAt: string;
  hoursElapsed: number;
  shouldPromptRollover: boolean;
  hasInProgressWorkout: boolean;
}

/**
 * Keeps the active training day on the device's real local calendar date.
 * If the saved day differs from today (it lagged behind overnight, or an older manual
 * "Start New Day" pushed it ahead), it is moved to today. An in-progress workout is
 * never touched, so a late-night session stays open to finish after midnight.
 * Returns the real local calendar date (YYYY-MM-DD).
 */
export async function syncCurrentTrainingDay(db: FitnessDb, now: Date = new Date()): Promise<string> {
  const calendarToday = formatTrainingDate(now);
  const profile = (await db.getAll("profile"))[0];
  if (profile && profile.current_training_day !== calendarToday) {
    await db.put("profile", {
      ...profile,
      current_training_day: calendarToday,
      training_day_started_at: formatIsoWithOffset(now)
    });
  }
  return calendarToday;
}

/**
 * Reports the active training day, which always follows the real local calendar date.
 * There is no manual rollover and no rollover prompt any more.
 */
export async function getDayBoundaryStatus(
  db: FitnessDb,
  now: Date = new Date()
): Promise<DayBoundaryStatus> {
  const [currentTrainingDay, inProgressLogs] = await Promise.all([
    syncCurrentTrainingDay(db, now),
    db.getByIndex("workout_logs", "state", "in_progress")
  ]);

  const profile = (await db.getAll("profile"))[0];
  const startedAt = profile?.training_day_started_at ?? formatIsoWithOffset(now);
  const startedMs = Date.parse(startedAt);
  const elapsedMs = Number.isNaN(startedMs) ? 0 : Math.max(0, now.getTime() - startedMs);
  const hoursElapsed = Math.round((elapsedMs / (60 * 60 * 1000)) * 10) / 10;

  return {
    currentTrainingDay,
    startedAt,
    hoursElapsed,
    shouldPromptRollover: false,
    hasInProgressWorkout: inProgressLogs.length > 0
  };
}
