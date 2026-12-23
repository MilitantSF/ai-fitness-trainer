import { FitnessDb } from "../db/client.ts";
import { formatIsoWithOffset, isValidTrainingDate } from "../db/dates.ts";
import {
  ADDITIONAL_GOAL_TYPES,
  AESTHETIC_PRESETS,
  COVERAGE_GROUPS,
  isEnumValue,
  type AdditionalGoalType,
  type AestheticPreset,
  type CoverageGroup,
  type EquipmentLoadBasis,
  type GoalType,
  type SexValue
} from "../db/enums.ts";
import {
  MAX_TARGET_MUSCLE_GROUPS,
  isValidPriorityOrder,
  normalizeAdditionalGoals,
  normalizeTargetMuscleGroups,
  priorityOrderFromPrimary
} from "./goals.ts";
import type { EquipmentRecord, GoalRecord, ProfileRecord } from "../db/schema.ts";
import { capMinTrainingDays } from "../parameters/engine.ts";
import { layoutProblem, resolvePreferredSplit } from "../plans/splits.ts";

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
  /** CL-52: preferred split key; resolved against the saved days/week. Omit to keep the stored value. */
  preferred_split?: string | null;
  /** Weekday per session, or null for automatic. Omit to keep the stored value. */
  weekday_layout?: string[] | null;
}

/** Checks a weekday choice against the split. Null means automatic days. */
function checkedLayout(days: number | null, layout: readonly string[] | null | undefined): string[] | null {
  if (!layout || layout.length === 0) return null;
  const problem = layoutProblem(days, layout);
  if (problem) throw new Error(problem);
  return [...layout];
}

/** CL-12: default available training days per week (matches min_training_days = 3). */
export const DEFAULT_AVAILABLE_DAYS_PER_WEEK = 3;

export interface AddEquipmentInput {
  name: string;
  brand?: string | null;
  model_number?: string | null;
  is_cardio?: boolean;
  load_basis?: EquipmentLoadBasis;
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
  if (input.sex !== "male" && input.sex !== "female") {
    throw new Error("Please choose Male or Female for sex.");
  }
  if (!Number.isFinite(input.height_in) || input.height_in < 36 || input.height_in > 96) {
    throw new Error("Height must be between 36 and 96 inches.");
  }
  if (
    input.weight_lb !== undefined &&
    input.weight_lb !== null &&
    (!Number.isFinite(input.weight_lb) || input.weight_lb <= 0)
  ) {
    throw new Error("Current weight must be a positive number.");
  }
  if (
    input.available_days_per_week !== undefined &&
    input.available_days_per_week !== null &&
    (!Number.isInteger(input.available_days_per_week) ||
      input.available_days_per_week < 3 ||
      input.available_days_per_week > 6)
  ) {
    throw new Error("Available days per week must be an integer from 3 to 6.");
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
  // CL-52: keep preferred_split valid for the saved days/week (mismatched/legacy keys → day-count default).
  updated.preferred_split = resolvePreferredSplit(
    updated.available_days_per_week,
    input.preferred_split !== undefined ? input.preferred_split : existing.preferred_split
  );

  // A stored choice made for another day count no longer fits, so it returns to automatic.
  updated.weekday_layout =
    input.weekday_layout !== undefined
      ? checkedLayout(updated.available_days_per_week, input.weekday_layout)
      : existing.weekday_layout && layoutProblem(updated.available_days_per_week, existing.weekday_layout) === null
        ? existing.weekday_layout
        : null;

  await db.put("profile", updated);
  await capMinTrainingDays(db, updated.available_days_per_week);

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

export interface GoalStepInput {
  /** Legacy single-goal input; used only when priority_order is omitted. */
  goal_type?: GoalType;
  priority_order?: GoalType[];
  additional_goals?: AdditionalGoalType[];
  aesthetic_preset?: AestheticPreset | null;
  target_muscle_groups?: CoverageGroup[];
  target_description?: string | null;
}

/**
 * Saves Onboarding Step 3 (Primary Training Priorities): ranked priority_order,
 * binary additional_goals, aesthetic_preset, and optional free-text detail.
 * goal_type is always stored as priority_order[0].
 * Accepts the legacy (db, goalType, targetDescription) call form.
 */
export async function saveGoalStep(
  db: FitnessDb,
  goal: GoalType | GoalStepInput,
  targetDescription: string | null = null,
  now: Date = new Date()
): Promise<GoalRecord> {
  const input: GoalStepInput =
    typeof goal === "string" ? { goal_type: goal, target_description: targetDescription } : goal;

  let order: GoalType[];
  if (input.priority_order !== undefined) {
    if (!isValidPriorityOrder(input.priority_order)) {
      throw new Error("Please rank Strength, Hypertrophy, and Endurance, each exactly once.");
    }
    order = [...input.priority_order];
  } else if (input.goal_type !== undefined) {
    if (!isEnumValue(["strength", "hypertrophy", "endurance_general"] as const, input.goal_type)) {
      throw new Error("Please choose a valid primary training goal.");
    }
    order = priorityOrderFromPrimary(input.goal_type);
  } else {
    throw new Error("Please rank your primary training priorities.");
  }

  const additional = input.additional_goals ?? [];
  if (
    !Array.isArray(additional) ||
    !additional.every((g) => isEnumValue(ADDITIONAL_GOAL_TYPES, g))
  ) {
    throw new Error("Additional training goals must be Mobility, Calisthenics, or Plyometrics.");
  }

  const preset = input.aesthetic_preset ?? null;
  if (preset !== null && !isEnumValue(AESTHETIC_PRESETS, preset)) {
    throw new Error("Please choose a physique goal from the list, or leave it blank.");
  }

  const rawMuscles = input.target_muscle_groups ?? [];
  if (
    !Array.isArray(rawMuscles) ||
    !rawMuscles.every((m) => isEnumValue(COVERAGE_GROUPS, m))
  ) {
    throw new Error("Please choose valid target muscle groups.");
  }
  const uniqueMuscles = [...new Set(rawMuscles)];
  if (uniqueMuscles.length > MAX_TARGET_MUSCLE_GROUPS) {
    throw new Error("You can select up to 2 target muscle groups.");
  }
  const targetMuscles = normalizeTargetMuscleGroups(uniqueMuscles);

  const target = input.target_description?.trim() ? input.target_description.trim() : null;

  const existing = await db.getAll("goals");
  for (const g of existing) {
    if (g.active) {
      await db.put("goals", { ...g, active: false });
    }
  }

  const record: GoalRecord = {
    goal_type: order[0]!,
    priority_order: order,
    additional_goals: normalizeAdditionalGoals(additional),
    aesthetic_preset: preset,
    target_muscle_groups: targetMuscles,
    target_description: target,
    is_primary: true,
    active: true
  };
  const id = Number(await db.add("goals", record));
  record.id = id;

  await db.put("onboarding_responses", {
    question_key: "step_3_goal",
    answer: {
      goal_type: record.goal_type,
      priority_order: record.priority_order,
      additional_goals: record.additional_goals,
      aesthetic_preset: record.aesthetic_preset,
      target_muscle_groups: record.target_muscle_groups,
      target_description: record.target_description
    },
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
    throw new Error("Equipment item name is required.");
  }
  const brand = input.brand?.trim() ? input.brand.trim() : null;
  const modelNumber = input.model_number?.trim() ? input.model_number.trim() : null;
  const loadOptions =
    input.load_options_lb && input.load_options_lb.length > 0
      ? [...new Set(input.load_options_lb)].sort((a, b) => a - b)
      : null;

  const minLoad =
    input.min_load !== undefined
      ? input.min_load
      : loadOptions
        ? loadOptions[0] ?? null
        : null;
  const maxLoad =
    input.max_load !== undefined
      ? input.max_load
      : loadOptions
        ? loadOptions[loadOptions.length - 1] ?? null
        : null;

  const record: EquipmentRecord = {
    name,
    is_cardio: input.is_cardio ?? false,
    load_basis: input.load_basis ?? "total",
    load_options_lb: loadOptions,
    min_load: minLoad,
    max_load: maxLoad,
    added_at: formatIsoWithOffset(now),
    removed_at: null,
    notes: input.notes?.trim() ? input.notes.trim() : null,
    ...(brand !== null ? { brand } : {}),
    ...(modelNumber !== null ? { model_number: modelNumber } : {})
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
  // Every step saved from now on uses the 8-step numbering.
  await db.put("onboarding_responses", {
    question_key: ONBOARDING_STEP_SCHEME_KEY,
    answer: ONBOARDING_STEP_COUNT,
    answered_at: formatIsoWithOffset(now)
  });
}

/** Review Item 2: marks that the saved step uses the 8-step numbering (Steps 4-6 merged into Connections). */
export const ONBOARDING_STEP_SCHEME_KEY = "onboarding_step_scheme";
export const ONBOARDING_STEP_COUNT = 8;

/**
 * Maps a step saved under the old 10-step numbering to the 8-step numbering:
 * old 4 (xAI), 5 (Oura) and 6 (Apple Health) all become 4 (Connections); old 7-10 shift down by 2.
 */
export function migrateLegacyOnboardingStep(step: number): number {
  if (step <= 3) return step;
  if (step <= 6) return 4;
  return Math.min(step - 2, ONBOARDING_STEP_COUNT);
}

export async function getSavedOnboardingStepNumber(db: FitnessDb): Promise<number> {
  const resp = await db.get("onboarding_responses", ONBOARDING_STEP_KEY);
  const val = resp?.answer;
  const scheme = await db.get("onboarding_responses", ONBOARDING_STEP_SCHEME_KEY);
  if (scheme?.answer !== ONBOARDING_STEP_COUNT) {
    // Saved before the Connections merge: translate once, then record the new scheme.
    const legacy = typeof val === "number" && Number.isInteger(val) && val >= 1 && val <= 10 ? val : 1;
    const migrated = migrateLegacyOnboardingStep(legacy);
    const ts = formatIsoWithOffset(new Date());
    if (resp && migrated !== legacy) {
      await db.put("onboarding_responses", { question_key: ONBOARDING_STEP_KEY, answer: migrated, answered_at: ts });
    }
    await db.put("onboarding_responses", { question_key: ONBOARDING_STEP_SCHEME_KEY, answer: ONBOARDING_STEP_COUNT, answered_at: ts });
    return migrated;
  }
  return typeof val === "number" && Number.isInteger(val) && val >= 1 && val <= ONBOARDING_STEP_COUNT ? val : 1;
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
  await saveOnboardingStepNumber(db, ONBOARDING_STEP_COUNT, now);
  return updated;
}

/**
 * CL-52: saves the split and weekday choices from Settings → Profile & Goals. A week that is
 * already generated keeps its own copy of the schedule, so edits show up from next Monday.
 */
export async function saveSchedule(
  db: FitnessDb,
  input: { preferred_split: string; weekday_layout: string[] | null }
): Promise<ProfileRecord> {
  const existing = (await db.getAll("profile"))[0];
  if (!existing) throw new Error("Profile not seeded yet.");
  const updated: ProfileRecord = {
    ...existing,
    preferred_split: resolvePreferredSplit(existing.available_days_per_week, input.preferred_split),
    weekday_layout: checkedLayout(existing.available_days_per_week, input.weekday_layout)
  };
  await db.put("profile", updated);
  return updated;
}
