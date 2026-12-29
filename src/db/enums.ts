export const BODY_AREAS = [
  "neck",
  "shoulder_l",
  "shoulder_r",
  "elbow_l",
  "elbow_r",
  "wrist_l",
  "wrist_r",
  "upper_back",
  "lower_back",
  "hip_l",
  "hip_r",
  "knee_l",
  "knee_r",
  "ankle_l",
  "ankle_r",
  "chest",
  "core",
  "other"
] as const;
export type BodyArea = (typeof BODY_AREAS)[number];

export const COVERAGE_GROUPS = [
  "chest",
  "upper_back_lats",
  "shoulders",
  "biceps",
  "triceps",
  "quads",
  "hamstrings",
  "glutes",
  "calves",
  "core"
] as const;
export type CoverageGroup = (typeof COVERAGE_GROUPS)[number];

export const GOAL_TYPES = ["strength", "hypertrophy", "endurance_general"] as const;
export type GoalType = (typeof GOAL_TYPES)[number];

/** CL-19: binary a la carte additional training goals (no ranking). */
export const ADDITIONAL_GOAL_TYPES = ["mobility", "calisthenics", "plyometrics"] as const;
export type AdditionalGoalType = (typeof ADDITIONAL_GOAL_TYPES)[number];

/** CL-21: aesthetic / physique goal presets, in display order. */
export const AESTHETIC_PRESETS = [
  "instagram_body",
  "beach_shred",
  "athletic_toned",
  "body_recomposition"
] as const;
export type AestheticPreset = (typeof AESTHETIC_PRESETS)[number];

export const TODAY_TARGETS = ["push", "pull", "legs", "core", "stretching"] as const;
export type TodayTarget = (typeof TODAY_TARGETS)[number];

export const FALLBACK_SLOTS = ["push", "pull", "legs", "upper", "lower", "full body"] as const;
export type FallbackSlot = (typeof FALLBACK_SLOTS)[number];

export const LOAD_BASES = ["per_hand", "total", "bodyweight"] as const;
export type LoadBasis = (typeof LOAD_BASES)[number];

export const EQUIPMENT_LOAD_BASES = ["per_hand", "total", "bodyweight", "none"] as const;
export type EquipmentLoadBasis = (typeof EQUIPMENT_LOAD_BASES)[number];

export const INJURY_SEVERITIES = ["mild", "moderate", "severe"] as const;
export type InjurySeverity = (typeof INJURY_SEVERITIES)[number];

export const INJURY_STATUSES = ["active", "recovering", "resolved"] as const;
export type InjuryStatus = (typeof INJURY_STATUSES)[number];

export const INJURY_SOURCES = ["onboarding", "pain_flag", "manual"] as const;
export type InjurySource = (typeof INJURY_SOURCES)[number];

export const HUME_SEGMENTS = ["Right Arm", "Left Arm", "Torso", "Right Leg", "Left Leg"] as const;
export type HumeSegment = (typeof HUME_SEGMENTS)[number];

export const HUME_LEAN_INDICATORS = ["Low", "Standard", "High"] as const;
export type HumeLeanIndicator = (typeof HUME_LEAN_INDICATORS)[number];

export const HUME_FAT_INDICATORS = ["Very Low", "Low", "Standard", "High", "Very High"] as const;
export type HumeFatIndicator = (typeof HUME_FAT_INDICATORS)[number];

export const SEX_VALUES = ["female", "male", "unspecified"] as const;
export type SexValue = (typeof SEX_VALUES)[number];

export const WORKOUT_PLAN_STATES = [
  "requested",
  "generated",
  "validated",
  "rejected",
  "fallback",
  "started",
  "completed",
  "skipped"
] as const;
export type WorkoutPlanState = (typeof WORKOUT_PLAN_STATES)[number];

export const WORKOUT_LOG_KINDS = ["prescribed", "unplanned", "fallback", "calibration"] as const;
export type WorkoutLogKind = (typeof WORKOUT_LOG_KINDS)[number];

export const WORKOUT_LOG_STATES = ["in_progress", "completed", "abandoned"] as const;
export type WorkoutLogState = (typeof WORKOUT_LOG_STATES)[number];

export const STOP_REASONS = ["symptom", "pain", "time", "other"] as const;
export type StopReason = (typeof STOP_REASONS)[number];

export const DAY_KINDS = ["training", "rest", "cardio_only"] as const;
export type DayKind = (typeof DAY_KINDS)[number];

export const SESSION_TYPES = [
  "strength",
  "hypertrophy",
  "endurance_general",
  "full_body",
  "recovery",
  "mobility",
  "cardio",
  "rest"
] as const;
export type SessionType = (typeof SESSION_TYPES)[number];

export const CORE_ADDONS = ["none", "light", "heavy"] as const;
export type CoreAddon = (typeof CORE_ADDONS)[number];

export const CORE_MOVEMENTS = [
  "anti_extension",
  "anti_rotation",
  "anti_lateral_flexion",
  "flexion"
] as const;
export type CoreMovement = (typeof CORE_MOVEMENTS)[number];

export const PROPOSAL_STATUSES = ["pending", "approved", "declined"] as const;
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];

export const DAY_OVERRIDE_KINDS = ["extra_day", "remove_day", "moved_day"] as const;
export type DayOverrideKind = (typeof DAY_OVERRIDE_KINDS)[number];

export const PUSHBACK_TARGET_KINDS = [
  "day_count",
  "split",
  "cardio",
  "extra_day_target",
  "exercise",
  "load",
  "other"
] as const;
export type PushbackTargetKind = (typeof PUSHBACK_TARGET_KINDS)[number];

export const PUSHBACK_ACTIONS = ["declined", "modified"] as const;
export type PushbackAction = (typeof PUSHBACK_ACTIONS)[number];

export const SET_TYPES = ["warmup", "working", "backoff"] as const;
export type SetType = (typeof SET_TYPES)[number];

export const CARDIO_KINDS = ["dedicated", "warmup"] as const;
export type CardioKind = (typeof CARDIO_KINDS)[number];

export const CARDIO_EFFORTS = ["easy", "moderate"] as const;
export type CardioEffort = (typeof CARDIO_EFFORTS)[number];

export const BODY_METRIC_SOURCES = ["apple_health", "manual"] as const;
export type BodyMetricSource = (typeof BODY_METRIC_SOURCES)[number];

export const RECOVERY_LEVELS = ["green", "yellow", "red", "unknown"] as const;
export type RecoveryLevel = (typeof RECOVERY_LEVELS)[number];

export const PARAMETER_KINDS = ["rigid", "soft"] as const;
export type ParameterKind = (typeof PARAMETER_KINDS)[number];

export const PARAMETER_ENFORCEMENTS = ["block", "flag", "guidance", "setting"] as const;
export type ParameterEnforcement = (typeof PARAMETER_ENFORCEMENTS)[number];

export const PARAMETER_VALUE_TYPES = ["integer", "number"] as const;
export type ParameterValueType = (typeof PARAMETER_VALUE_TYPES)[number];

export const PARAMETER_GROUPS = [
  "Week structure",
  "Cardio and warm-up",
  "Intensity",
  "Progression",
  "Volume",
  "Reps and rest",
  "Core",
  "Pain and safety",
  "Split and day-count proposals",
  "Data and Grok calls"
] as const;
export type ParameterGroup = (typeof PARAMETER_GROUPS)[number];

export const VALIDATOR_SEVERITIES = ["advisory", "blocking"] as const;
export type ValidatorSeverity = (typeof VALIDATOR_SEVERITIES)[number];

export const VALIDATOR_ORIGINS = ["grok_output", "user_override"] as const;
export type ValidatorOrigin = (typeof VALIDATOR_ORIGINS)[number];

export const BACKUP_SNAPSHOT_KINDS = ["daily", "manual_export", "pre_restore"] as const;
export type BackupSnapshotKind = (typeof BACKUP_SNAPSHOT_KINDS)[number];

export const SECRET_NAMES = [
  "xai_api_key",
  "oura_access_token",
  "oura_refresh_token",
  "hae_relay_token"
] as const;
export type SecretName = (typeof SECRET_NAMES)[number];

export function isEnumValue<T extends readonly string[]>(
  allowed: T,
  value: unknown
): value is T[number] {
  return typeof value === "string" && (allowed as readonly string[]).includes(value);
}

export function assertEnumValue<T extends readonly string[]>(
  fieldName: string,
  allowed: T,
  value: unknown
): asserts value is T[number] {
  if (!isEnumValue(allowed, value)) {
    throw new Error(
      `Invalid enum value for ${fieldName}: ${String(value)}. Expected one of: ${allowed.join(", ")}`
    );
  }
}

export function assertPainRating(fieldName: string, value: unknown): void {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 10) {
    throw new Error(`Invalid ${fieldName}: expected integer 1–10, received ${String(value)}`);
  }
}
