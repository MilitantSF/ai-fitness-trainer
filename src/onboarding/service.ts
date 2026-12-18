import { FitnessDb } from "../db/client.ts";
import { formatIsoWithOffset, isValidTrainingDate } from "../db/dates.ts";
import type { EquipmentLoadBasis, GoalType, SexValue } from "../db/enums.ts";
import type { EquipmentRecord, GoalRecord, ProfileRecord } from "../db/schema.ts";

export const ONBOARDING_STEP_KEY = "onboarding_current_step";

export interface ProfileStepInput {
  name: string;
  birth_date: string;
  height_in: number;
  weight_lb?: number | null;
  sex: SexValue;
  unit_pref?: "lb" | "kg";
  timezone?: string;
  available_days_per_week?: number | null;
  experience?: string | null;
}

export interface AddEquipmentInput {
  name: string;
  is_cardio: boolean;
  load_basis: EquipmentLoadBasis;
  load_options_lb?: number[] | null;
  min_load?: number | null;
  max_load?: number | null;
  notes?: string | null;
}

export function computeAgeYears(birthDateYmd: string, now: Date = new Date()): number {
  const [y, m, d] = birthDateYmd.split("-").map(Number);
  if (y === undefined || m === undefined || d === undefined) return Number.NaN;
  let age = now.getFullYear() - y;
  const monthDiff = now.getMonth() + 1 - m;
  if (monthDiff < 0 || (monthDiff === 0 && now.getDate() < d)) {
    age -= 1;
  }
  return age;
}

/**
 * Parses a comma- or space-separated list of positive numbers into sorted unique load options.
 */
export function parseLoadOptions(raw: string): number[] | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const nums = trimmed
    .split(/[\s,;]+/)
    .map((s) => Number(s))
    .filter((n) => Number.isFinite(n) && n >= 0);
  if (nums.length === 0) return null;
  return [...new Set(nums)].sort((a, b) => a - b);
}

/**
 * Validates and saves Onboarding Step 2 (Profile) (§4.1).
 */
export async function saveProfileStep(
  db: FitnessDb,
  input: ProfileStepInput,
  now: Date = new Date()
): Promise<ProfileRecord> {
  const name = input.name.trim();
  if (!name) {
    throw new Error("Name is required.");
  }
  if (!isValidTrainingDate(input.birth_date)) {
    throw new Error("Valid birth date (YYYY-MM-DD) is required.");
  }
  const age = computeAgeYears(input.birth_date, now);
  if (!Number.isFinite(age) || age < 18 || age > 100) {
    throw new Error(`Age must be between 18 and 100 (computed ${age}).`);
  }
  if (!Number.isFinite(input.height_in) || input.height_in < 36 || input.height_in > 96) {
    throw new Error("Height must be between 36 and 96 inches.");
  }
  if (
    input.weight_lb !== undefined &&
    input.weight_lb !== null &&
    (!Number.isFinite(input.weight_lb) || input.weight_lb < 50 || input.weight_lb > 600)
  ) {
    throw new Error("Current weight must be between 50 and 600 lb.");
  }
  if (
    input.available_days_per_week !== undefined &&
    input.available_days_per_week !== null &&
    (!Number.isInteger(input.available_days_per_week) ||
      input.available_days_per_week < 1 ||
      input.available_days_per_week > 7)
  ) {
    throw new Error("Available days per week must be an integer from 1 to 7.");
  }

  const profiles = await db.getAll("profile");
  const existing = profiles[0];
  if (!existing) {
    throw new Error("Profile not seeded yet.");
  }

  const ts = formatIsoWithOffset(now);
  const updated: ProfileRecord = {
    ...existing,
    name,
    birth_date: input.birth_date,
    height_in: input.height_in,
    sex: input.sex,
    unit_pref: input.unit_pref ?? "lb",
    timezone: input.timezone || existing.timezone,
    available_days_per_week: input.available_days_per_week ?? null,
    experience: input.experience?.trim() ? input.experience.trim() : null
  };

  await db.put("profile", updated);

  if (input.weight_lb !== undefined && input.weight_lb !== null) {
    await db.add("body_metrics", {
      measured_at: ts,
      weight_lb: input.weight_lb,
      body_fat_pct: null,
      lean_mass_lb: null,
      source: "manual"
    });
  }

  await db.put("onboarding_responses", {
    question_key: "step_2_profile",
    answer: {
      name: updated.name,
      birth_date: updated.birth_date,
      height_in: updated.height_in,
      weight_lb: input.weight_lb ?? null,
      sex: updated.sex,
      available_days_per_week: updated.available_days_per_week
    },
    answered_at: ts
  });

  return updated;
}

/**
 * Saves Onboarding Step 3 (Primary Goal) (§4.1).
 */
export async function saveGoalStep(
  db: FitnessDb,
  goalType: GoalType,
  targetDescription: string | null = null,
  now: Date = new Date()
): Promise<GoalRecord> {
  const existing = await db.getAll("goals");
  for (const g of existing) {
    if (g.active) {
      await db.put("goals", { ...g, active: false });
    }
  }

  const record: GoalRecord = {
    goal_type: goalType,
    target_description: targetDescription?.trim() ? targetDescription.trim() : null,
    is_primary: true,
    active: true
  };
  const id = Number(await db.add("goals", record));
  record.id = id;

  await db.put("onboarding_responses", {
    question_key: "step_3_goal",
    answer: { goal_type: goalType, target_description: record.target_description },
    answered_at: formatIsoWithOffset(now)
  });

  return record;
}

export async function getActivePrimaryGoal(db: FitnessDb): Promise<GoalRecord | null> {
  const all = await db.getAll("goals");
  return all.find((g) => g.is_primary && g.active) ?? null;
}

/**
 * Adds a typed-only home equipment entry (§2.5, §4.1 step 7, §5.2).
 */
export async function addTypedEquipment(
  db: FitnessDb,
  input: AddEquipmentInput,
  now: Date = new Date()
): Promise<EquipmentRecord> {
  const name = input.name.trim();
  if (!name) {
    throw new Error("Equipment name cannot be empty.");
  }

  const options = input.load_options_lb ?? null;
  const minLoad =
    input.min_load !== undefined && input.min_load !== null
      ? input.min_load
      : options && options.length > 0
        ? options[0]!
        : null;
  const maxLoad =
    input.max_load !== undefined && input.max_load !== null
      ? input.max_load
      : options && options.length > 0
        ? options[options.length - 1]!
        : null;

  const record: EquipmentRecord = {
    name,
    is_cardio: input.is_cardio,
    load_basis: input.load_basis,
    load_options_lb: options,
    min_load: minLoad,
    max_load: maxLoad,
    added_at: formatIsoWithOffset(now),
    removed_at: null,
    notes: input.notes?.trim() ? input.notes.trim() : null
  };

  const id = Number(await db.add("equipment", record));
  record.id = id;
  return record;
}

/**
 * Soft-removes an equipment item (sets removed_at) so past movement history remains intact (§5.2).
 */
export async function softRemoveEquipment(
  db: FitnessDb,
  equipmentId: number,
  now: Date = new Date()
): Promise<EquipmentRecord> {
  const existing = await db.get("equipment", equipmentId);
  if (!existing) {
    throw new Error(`Equipment #${equipmentId} not found.`);
  }
  const updated: EquipmentRecord = {
    ...existing,
    removed_at: formatIsoWithOffset(now)
  };
  await db.put("equipment", updated);
  return updated;
}

export async function listActiveEquipment(db: FitnessDb): Promise<EquipmentRecord[]> {
  const all = await db.getAll("equipment");
  return all.filter((e) => e.removed_at === null);
}

export async function saveOnboardingStepNumber(
  db: FitnessDb,
  step: number,
  now: Date = new Date()
): Promise<void> {
  await db.put("onboarding_responses", {
    question_key: ONBOARDING_STEP_KEY,
    answer: step,
    answered_at: formatIsoWithOffset(now)
  });
}

export async function getSavedOnboardingStepNumber(db: FitnessDb): Promise<number> {
  const resp = await db.get("onboarding_responses", ONBOARDING_STEP_KEY);
  const val = resp?.answer;
  return typeof val === "number" && Number.isInteger(val) && val >= 1 && val <= 10 ? val : 1;
}

export async function completeOnboarding(
  db: FitnessDb,
  now: Date = new Date()
): Promise<ProfileRecord> {
  const profiles = await db.getAll("profile");
  const profile = profiles[0];
  if (!profile) {
    throw new Error("Profile not initialized.");
  }
  const ts = formatIsoWithOffset(now);
  const updated: ProfileRecord = {
    ...profile,
    onboarding_completed_at: profile.onboarding_completed_at ?? ts
  };
  await db.put("profile", updated);
  await saveOnboardingStepNumber(db, 10, now);
  return updated;
}
