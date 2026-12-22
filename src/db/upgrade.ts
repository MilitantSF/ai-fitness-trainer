import { repairWarmupPrescriptions } from "../logging/logger.ts";
import { applyDueProposals } from "../grok/planEngine.ts";
import { resolvePreferredSplit } from "../plans/splits.ts";
import { activeTargetMuscles, findStoredWeek, mondayOf, scheduleConfigFromProfile } from "../plans/schedule.ts";
import type { FitnessDb } from "./client.ts";

/** Brings older saved data up to date. Safe to run on every start and after a restore. */
export async function upgradeStoredData(db: FitnessDb): Promise<void> {
  await repairWarmupPrescriptions(db);

  const profile = (await db.getAll("profile"))[0];
  if (!profile) return;

  // A week generated before schedules were saved with it takes the profile's schedule as it is now.
  const found = await findStoredWeek(db, mondayOf(profile.current_training_day));
  if (found && !found.week.schedule) {
    await db.put("weekly_plans", {
      ...found.week,
      schedule: scheduleConfigFromProfile(profile, await activeTargetMuscles(db))
    });
  }

  // CL-52: older split choices become PPL with the closest add-ons.
  if (profile.preferred_split && profile.available_days_per_week !== null) {
    const key = resolvePreferredSplit(profile.available_days_per_week, profile.preferred_split);
    if (key !== profile.preferred_split) await db.put("profile", { ...profile, preferred_split: key });
  }

  await applyDueProposals(db, profile.current_training_day);
}
