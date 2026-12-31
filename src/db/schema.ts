import {
  assertEnumValue,
  isEnumValue,
  assertPainRating,
  BACKUP_SNAPSHOT_KINDS,
  BODY_AREAS,
  BODY_METRIC_SOURCES,
  CARDIO_EFFORTS,
  CARDIO_KINDS,
  CORE_ADDONS,
  CORE_MOVEMENTS,
  DAY_KINDS,
  DAY_OVERRIDE_KINDS,
  EQUIPMENT_LOAD_BASES,
  GOAL_TYPES,
  ADDITIONAL_GOAL_TYPES,
  AESTHETIC_PRESETS,
  COVERAGE_GROUPS,
  HUME_FAT_INDICATORS,
  HUME_LEAN_INDICATORS,
  HUME_SEGMENTS,
  INJURY_SEVERITIES,
  INJURY_SOURCES,
  INJURY_STATUSES,
  LOAD_BASES,
  PARAMETER_ENFORCEMENTS,
  PARAMETER_GROUPS,
  PARAMETER_KINDS,
  PARAMETER_VALUE_TYPES,
  PROPOSAL_STATUSES,
  PUSHBACK_ACTIONS,
  PUSHBACK_TARGET_KINDS,
  RECOVERY_LEVELS,
  SECRET_NAMES,
  SESSION_TYPES,
  SET_TYPES,
  SEX_VALUES,
  STOP_REASONS,
  VALIDATOR_ORIGINS,
  VALIDATOR_SEVERITIES,
  WORKOUT_LOG_KINDS,
  WORKOUT_LOG_STATES,
  WORKOUT_PLAN_STATES,
  type BackupSnapshotKind,
  type BodyArea,
  type BodyMetricSource,
  type CardioEffort,
  type CardioKind,
  type CoreAddon,
  type CoreMovement,
  type CoverageGroup,
  type FallbackSlot,
  type TodayTarget,
  type DayKind,
  type DayOverrideKind,
  type EquipmentLoadBasis,
  type GoalType,
  type AdditionalGoalType,
  type AestheticPreset,
  type HumeFatIndicator,
  type HumeLeanIndicator,
  type HumeSegment,
  type InjurySeverity,
  type InjurySource,
  type InjuryStatus,
  type LoadBasis,
  type ParameterEnforcement,
  type ParameterGroup,
  type ParameterKind,
  type ParameterValueType,
  type ProposalStatus,
  type PushbackAction,
  type PushbackTargetKind,
  type RecoveryLevel,
  type SecretName,
  type SessionType,
  type SetType,
  type SexValue,
  type StopReason,
  type ValidatorOrigin,
  type ValidatorSeverity,
  type WorkoutLogKind,
  type WorkoutLogState,
  type WorkoutPlanState
} from "./enums.ts";
import type { CooldownMovement, WarmupMovement } from "../plans/types.ts";

export const DB_NAME = "fitness-trainer";
/** v2 adds the local beta capture stores (grok_workout_captures, beta_session_events, beta_export_bundles). */
export const DB_VERSION = 2;

export const INTERNAL_CRYPTO_KEY_RECORD_NAME = "__webcrypto_aes_gcm_key__";

export interface ProfileRecord {
  id?: number;
  name: string;
  birth_date: string | null;
  sex: SexValue;
  height_in: number | null;
  timezone: string;
  unit_pref: "lb" | "kg";
  experience: string | null;
  available_days_per_week: number | null;
  /** CL-52: preferred training split key for the chosen days/week (see src/plans/splits.ts). Optional on legacy records. */
  preferred_split?: string | null;
  /** Weekday of each session in split order (Push, Pull, Legs, then the rest). Null = automatic. */
  weekday_layout?: string[] | null;
  parameters_version: number;
  onboarding_completed_at: string | null;
  /** Optional target body weight in lb (displayed on Body Composition card & sent in Grok goal block). */
  target_weight_lb?: number | null;
  current_training_day: string;
  training_day_started_at: string;
}

export interface GoalRecord {
  id?: number;
  /** Kept in sync with priority_order[0] for backward compatibility. */
  goal_type: GoalType;
  target_description: string | null;
  is_primary: boolean;
  active: boolean;
  /** CL-15/CL-20: ranked primary priorities (permutation of the 3 core goals). Optional on legacy records. */
  priority_order?: GoalType[];
  /** CL-19/CL-20: unranked additional training goals. Optional on legacy records. */
  additional_goals?: AdditionalGoalType[];
  /** CL-21/CL-20: physique preset, or null when none chosen. Optional on legacy records. */
  aesthetic_preset?: AestheticPreset | null;
  /** CL-39/CL-20: optional target muscle groups (max 2 from COVERAGE_GROUPS). Optional on legacy records. */
  target_muscle_groups?: CoverageGroup[];
}

export interface OnboardingResponseRecord {
  question_key: string;
  answer: unknown;
  answered_at: string;
}

/** Structured equipment profile (CL-22), mirroring equipment-preload.json profile fields. */
export interface EquipmentProfile {
  type: string;
  primary_movements: string[];
  load_specs: string;
  distinguishing_features: string[];
  unknown: string[];
}

/**
 * Per-station load mode for multi-station equipment (e.g. the Rogue FM-6, whose
 * 2:1 functional trainer pulleys and dual-stack lat pulldown / low row have
 * different load ranges and increments).
 */
export interface EquipmentLoadMode {
  id: string;
  label: string;
  load_basis: EquipmentLoadBasis;
  min_load_lb: number;
  max_load_lb: number;
  increment_lb: number;
  load_options_lb: number[];
}

export interface EquipmentRecord {
  id?: number;
  name: string;
  is_cardio: boolean;
  load_basis: EquipmentLoadBasis;
  load_options_lb: number[] | null;
  min_load: number | null;
  max_load: number | null;
  added_at: string;
  removed_at: string | null;
  notes: string | null;
  // CL-22: optional structured preset metadata. Absent on manually typed and legacy
  // records, which stay fully valid (backward-compatible).
  preset_id?: string | null;
  brand?: string | null;
  model_number?: string | null;
  profile?: EquipmentProfile | null;
  // Per-station load modes. When present and non-empty, the top-level
  // load_options_lb / min_load / max_load are null so no validator applies a
  // merged range across stations. Absent on single-station, manual, and legacy records.
  load_modes?: EquipmentLoadMode[] | null;
}

export interface InjuryRatingEntry {
  rated_at: string;
  pain_rating: number;
  context: "set" | "pre_workout";
}

export interface InjuryRecord {
  id?: number;
  body_area: BodyArea;
  description: string | null;
  severity: InjurySeverity;
  status: InjuryStatus;
  source: InjurySource;
  restrictions: string[];
  reported_at: string;
  resolved_at: string | null;
  rating_history: InjuryRatingEntry[];
}

export interface MovementHistoryRecord {
  id?: number;
  movement_key: string;
  movement_name: string;
  date: string;
  log_id: number;
  log_kind: WorkoutLogKind;
  equipment_used: string[];
  load_basis: LoadBasis;
  sets: unknown[];
  top_load: number;
  prescribed: Record<string, unknown> | null;
  user_override: Record<string, unknown> | null;
  too_easy: boolean;
  skipped: boolean;
  pain_flag_area: string | null;
  pain_rating: number | null;
  /** Muscle groups and pattern from the plan that produced this row. Absent on older rows. */
  primary_groups?: CoverageGroup[];
  secondary_groups?: CoverageGroup[];
  movement_pattern?: string | null;
}

export interface ProgressionStateRecord {
  movement_key: string;
  last_load: number;
  load_basis: LoadBasis;
  last_reps_by_set: number[];
  consecutive_successes: number;
  consecutive_misses: number;
  too_easy_count: number;
  next_suggested_load: number | null;
}

export interface CalibrationResultRecord {
  id?: number;
  movement_key: string;
  movement_name: string;
  load: number;
  load_basis: LoadBasis;
  reps: number;
  rpe: number;
  logged_at: string;
}

export interface WorkoutPlanRecord {
  id?: number;
  date: string;
  state: WorkoutPlanState;
  attempt_no: number;
  goal_type: GoalType;
  session_type: SessionType;
  day_label: string;
  day_kind: DayKind;
  est_minutes: number;
  plan_json: unknown;
  used_default_plan: boolean;
  fallback_kind: string | null;
  parameters_version: number;
  grok_summary: string | null;
}

/** The schedule settings a week was generated with. Later edits apply from the next week. */
export interface WeekScheduleConfig {
  days_per_week: number;
  preferred_split: string;
  weekday_layout: string[] | null;
  target_muscle_groups: CoverageGroup[];
}

export interface WeeklyPlanRecord {
  id?: number;
  week_start: string;
  days_per_week: number;
  split_key: string;
  reason: string | null;
  cardio_note: string | null;
  week_concern: string | null;
  recovery_override_reason: string | null;
  parameters_version: number;
  schedule?: WeekScheduleConfig;
}

export interface WeeklyPlanDayRecord {
  id?: number;
  weekly_plan_id: number;
  weekday: string;
  day_label: string;
  day_kind: DayKind;
  hard_groups: CoverageGroup[];
  light_groups: CoverageGroup[];
  leg_focused: boolean;
  core_addon: CoreAddon;
  core_movement: CoreMovement | null;
  warmup: unknown | null;
  cardio: unknown | null;
  user_extra_day: boolean;
  user_removed_day: boolean;
}

export interface PlanProposalRecord {
  id?: number;
  proposed_days_per_week: number;
  proposed_split_key: string;
  proposed_templates: unknown[];
  proposed_start_date: string;
  start_reason: string | null;
  reason: string | null;
  status: ProposalStatus;
  decided_at: string | null;
  effective_start_date: string | null;
  /** When an approved change was written to the profile. Null while it waits for its start date. */
  applied_at?: string | null;
}

/** The session a dragged day now holds. Null on the record means the day became a rest day. */
export interface MovedDaySession {
  day_label: string;
  day_kind: DayKind;
  today_target: TodayTarget | null;
  fallback_slot: FallbackSlot;
  hard_groups: CoverageGroup[];
  light_groups: CoverageGroup[];
  short_label?: string;
  addon?: string;
  /** Details Grok already planned for this session, which travel with it. */
  plan_details?: Pick<WeeklyPlanDayRecord, "leg_focused" | "core_addon" | "core_movement" | "warmup" | "cardio">;
}

/** One muscle on one pair of dates the user accepted as closer together than recommended. */
export interface ApprovedGap {
  muscle_group: CoverageGroup;
  dates: [string, string];
}

export interface UserDayOverrideRecord {
  id?: number;
  kind: DayOverrideKind;
  date: string;
  target_muscle_groups: string[];
  note: string | null;
  status: string;
  /** moved_day only: what this date holds after the drag. */
  session?: MovedDaySession | null;
  /** moved_day only: spacing the user confirmed with Move Anyway. */
  approved_gaps?: ApprovedGap[];
  /** moved_day only: the schedule settings this week was arranged from. */
  schedule?: WeekScheduleConfig;
}

export interface UserPushbackRecord {
  id?: number;
  target_kind: PushbackTargetKind;
  action: PushbackAction;
  note: string | null;
  created_at: string;
}

export interface WorkoutLogRecord {
  id?: number;
  client_uuid: string;
  plan_id: number | null;
  date: string;
  kind: WorkoutLogKind;
  state: WorkoutLogState;
  started_at: string;
  ended_at: string | null;
  session_rpe: number | null;
  stop_reason: StopReason | null;
  notes: string | null;
  /** False for stretching and recovery sessions, which never count as training days. */
  counts_as_training?: boolean;
  /** Muscle groups the plan meant to train hard. */
  planned_hard_groups?: CoverageGroup[];
  /** The session's own warm-up and cool-down, with what was done or skipped. */
  warmup_movements?: WarmupMovement[];
  cooldown_movements?: CooldownMovement[];
}

export interface LoggedMovementRecord {
  id?: number;
  log_id: number;
  movement_key: string;
  movement_name: string;
  exercise_order: number;
  too_easy: boolean;
  skipped: boolean;
  substituted_for_key: string | null;
  pain_flag_area: string | null;
  pain_rating: number | null;
  /**
   * CL-24: prescribed rest (seconds) copied from the plan when the session starts,
   * so calibration / fallback / unplanned sessions (plan_id null) keep it too.
   */
  prescribed_rest_sec?: number | null;
  /** Copied from the plan at start, so sessions without a stored plan keep them too. */
  equipment_used?: string[];
  prescribed?: { load: number; rep_min: number; rep_max: number; rpe_target: number } | null;
  primary_groups?: CoverageGroup[];
  secondary_groups?: CoverageGroup[];
  movement_pattern?: string | null;
  category?: "main" | "accessory" | null;
}

export interface LoggedSetRecord {
  id?: number;
  client_uuid: string;
  logged_movement_id: number;
  set_number: number;
  set_type: SetType;
  reps: number;
  target_reps: number | null;
  load: number;
  load_basis: LoadBasis;
  completed: boolean;
  rpe: number | null;
  pain_flag: boolean;
  pain_rating: number | null;
  client_logged_at: string;
}

export interface LoggedCardioRecord {
  id?: number;
  log_id: number;
  equipment_name: string;
  kind: CardioKind;
  minutes: number;
  effort: CardioEffort;
}

export interface OuraDailyRecord {
  id?: number;
  day: string;
  readiness_score: number | null;
  sleep_score: number | null;
  hrv_avg: number | null;
  resting_hr: number | null;
  total_sleep_sec: number | null;
  stage_seconds: Record<string, number> | null;
  efficiency: number | null;
  temp_deviation: number | null;
  suspect: boolean;
  suspect_reasons: string[];
  oura_status: string | null;
  raw_json: unknown;
  fetched_at: string;
}

export interface HealthKitMetricRecord {
  id?: number;
  metric_name: string;
  value: number;
  units: string;
  canonical_value: number;
  source: string;
  measured_at: string;
  day: string;
}

export interface HealthKitWorkoutRecord {
  id?: number;
  type: string;
  start: string;
  end: string;
  duration: number;
  energy: number | null;
  avg_hr: number | null;
  max_hr: number | null;
  /** HKMetadataKeySyncIdentifier, or HKExternalUUID when the sync identifier is absent. */
  sync_identifier?: string;
  sync_version?: number;
}

export interface BodyMetricRecord {
  id?: number;
  measured_at: string;
  weight_lb: number | null;
  body_fat_pct: number | null;
  lean_mass_lb: number | null;
  source: BodyMetricSource;
}

export interface HumeEntryRecord {
  id?: number;
  measured_at: string;
  weight_lb: number | null;
  body_fat_pct: number | null;
  lean_mass: number;
  skeletal_muscle_mass: number | null;
  visceral_fat: number | null;
  bmr: number | null;
  is_partial: boolean;
}

export interface HumeSegmentRecord {
  id?: number;
  entry_id: number;
  segment: HumeSegment;
  lean_lb: number;
  lean_indicator: HumeLeanIndicator;
  fat_pct: number;
  fat_indicator: HumeFatIndicator;
}

export interface RecoveryCallRecord {
  id?: number;
  day: string;
  level: RecoveryLevel;
  reason: string | null;
  deload: boolean;
}

export interface ParameterDefinitionRecord {
  key: string;
  grp: ParameterGroup;
  label: string;
  description: string;
  kind: ParameterKind;
  enforcement: ParameterEnforcement;
  value_type: ParameterValueType;
  unit: string;
  default_value: number;
  default_on: boolean;
  min_value: number;
  max_value: number;
  rule_ref: string;
  sort_order: number;
}

export interface UserParameterRecord {
  key: string;
  value: number;
  enabled: boolean;
  reason: string | null;
  updated_at: string;
}

export interface ParameterChangeRecord {
  id?: number;
  key: string;
  old_value: number;
  new_value: number;
  old_enabled: boolean;
  new_enabled: boolean;
  reason: string | null;
  changed_at: string;
}

export interface ParameterSnapshotRecord {
  version: number;
  snapshot_json: string;
  created_at: string;
}

export interface GrokRunRecord {
  id?: number;
  idempotency_key: string;
  attempt_no: number;
  schema_version: string;
  model: string;
  request_json: string;
  response_json: string | null;
  http_status: number | null;
  latency_ms: number | null;
  tokens: Record<string, number> | null;
  outcome: string;
  error_class: string | null;
  validation_errors: unknown[];
  zdr_header: string | null;
  parameters_version: number;
  flag_response: string | null;
  created_at: string;
}

export interface ValidatorFlagRecord {
  id?: number;
  rule: string;
  severity: ValidatorSeverity;
  origin: ValidatorOrigin;
  subject_date: string;
  movement_key: string | null;
  detail: string;
  shown_to_user_at: string | null;
  user_ack: boolean;
  shown_to_grok_at: string | null;
  grok_response: string | null;
}

export interface DebugLogRecord {
  id?: number;
  timestamp: string;
  service: string;
  endpoint: string;
  http_status: number | null;
  latency_ms: number | null;
  zdr_header: string | null;
  raw_response: string;
}

export interface BackupSnapshotRecord {
  id?: number;
  created_at: string;
  kind: BackupSnapshotKind;
  data_json: string;
  size_bytes: number;
}

/** Local beta capture of one Grok workout generation (success, rejected, or failed). Never leaves the device except in a user-shared beta report. */
export interface GrokWorkoutCaptureRecord {
  id: string;
  created_at: string;
  day: string;
  attempt_no: number;
  kind: "initial" | "repair";
  model: string;
  http_status: number | null;
  latency_ms: number | null;
  context_snapshot: unknown;
  raw_output: string | null;
  parsed_workout: unknown | null;
  validation_summary: {
    outcome: "validated" | "rejected" | "error" | "parse_failed";
    passed: boolean;
    error_class: string | null;
    error_message: string | null;
    blocking_errors: unknown[];
    warnings: unknown[];
    normalizations: string[];
  };
}

export type BetaSessionEventCategory =
  | "navigation"
  | "ui_state"
  | "notice"
  | "error"
  | "widget"
  | "screen"
  | "calendar"
  | "interaction";

/** One timestamped entry in the local beta session replay. */
export interface BetaSessionEventRecord {
  id: string;
  created_at: string;
  category: BetaSessionEventCategory;
  name: string;
  detail: unknown;
}

export type BetaBundleTrigger = "midnight" | "post_workout" | "manual";

/** A saved, dated beta report snapshot. */
export interface BetaExportBundleRecord {
  id: string;
  date: string;
  trigger: BetaBundleTrigger;
  created_at: string;
  filename: string;
  bundle_json: string;
  summary: Record<string, number>;
}

export interface SecretCiphertextRecord {
  name: SecretName;
  ciphertext: ArrayBuffer;
  iv: Uint8Array;
  expires_at: string | null;
}

export interface SecretKeyRecord {
  name: typeof INTERNAL_CRYPTO_KEY_RECORD_NAME;
  key: CryptoKey;
  created_at: string;
}

export type SecretStoreRecord = SecretCiphertextRecord | SecretKeyRecord;

export interface StoreRecordMap {
  profile: ProfileRecord;
  goals: GoalRecord;
  onboarding_responses: OnboardingResponseRecord;
  equipment: EquipmentRecord;
  injuries: InjuryRecord;
  movement_history: MovementHistoryRecord;
  progression_state: ProgressionStateRecord;
  calibration_results: CalibrationResultRecord;
  workout_plans: WorkoutPlanRecord;
  weekly_plans: WeeklyPlanRecord;
  weekly_plan_days: WeeklyPlanDayRecord;
  plan_proposals: PlanProposalRecord;
  user_day_overrides: UserDayOverrideRecord;
  user_pushback: UserPushbackRecord;
  workout_logs: WorkoutLogRecord;
  logged_movements: LoggedMovementRecord;
  logged_sets: LoggedSetRecord;
  logged_cardio: LoggedCardioRecord;
  oura_daily: OuraDailyRecord;
  healthkit_metrics: HealthKitMetricRecord;
  healthkit_workouts: HealthKitWorkoutRecord;
  body_metrics: BodyMetricRecord;
  hume_entries: HumeEntryRecord;
  hume_segments: HumeSegmentRecord;
  recovery_calls: RecoveryCallRecord;
  parameter_definitions: ParameterDefinitionRecord;
  user_parameters: UserParameterRecord;
  parameter_changes: ParameterChangeRecord;
  parameter_snapshots: ParameterSnapshotRecord;
  grok_runs: GrokRunRecord;
  validator_flags: ValidatorFlagRecord;
  debug_log: DebugLogRecord;
  backup_snapshots: BackupSnapshotRecord;
  grok_workout_captures: GrokWorkoutCaptureRecord;
  beta_session_events: BetaSessionEventRecord;
  beta_export_bundles: BetaExportBundleRecord;
  secrets: SecretStoreRecord;
}

export type StoreName = keyof StoreRecordMap;

export interface IndexSpec {
  name: string;
  keyPath: string | string[];
  unique?: boolean;
}

export interface StoreSpec {
  name: StoreName;
  keyPath: string;
  autoIncrement: boolean;
  indexes?: IndexSpec[];
}

export const STORE_SPECS: readonly StoreSpec[] = [
  { name: "profile", keyPath: "id", autoIncrement: true },
  { name: "goals", keyPath: "id", autoIncrement: true, indexes: [{ name: "active", keyPath: "active" }] },
  { name: "onboarding_responses", keyPath: "question_key", autoIncrement: false },
  { name: "equipment", keyPath: "id", autoIncrement: true, indexes: [{ name: "name", keyPath: "name" }] },
  {
    name: "injuries",
    keyPath: "id",
    autoIncrement: true,
    indexes: [
      { name: "status", keyPath: "status" },
      { name: "body_area", keyPath: "body_area" }
    ]
  },
  {
    name: "movement_history",
    keyPath: "id",
    autoIncrement: true,
    indexes: [
      { name: "movement_key", keyPath: "movement_key" },
      { name: "date", keyPath: "date" },
      { name: "by_movement_date", keyPath: ["movement_key", "date"] }
    ]
  },
  { name: "progression_state", keyPath: "movement_key", autoIncrement: false },
  {
    name: "calibration_results",
    keyPath: "id",
    autoIncrement: true,
    indexes: [{ name: "movement_key", keyPath: "movement_key" }]
  },
  {
    name: "workout_plans",
    keyPath: "id",
    autoIncrement: true,
    indexes: [
      { name: "date", keyPath: "date" },
      { name: "state", keyPath: "state" }
    ]
  },
  {
    name: "weekly_plans",
    keyPath: "id",
    autoIncrement: true,
    indexes: [{ name: "week_start", keyPath: "week_start" }]
  },
  {
    name: "weekly_plan_days",
    keyPath: "id",
    autoIncrement: true,
    indexes: [
      { name: "weekly_plan_id", keyPath: "weekly_plan_id" },
      { name: "weekday", keyPath: "weekday" }
    ]
  },
  {
    name: "plan_proposals",
    keyPath: "id",
    autoIncrement: true,
    indexes: [{ name: "status", keyPath: "status" }]
  },
  {
    name: "user_day_overrides",
    keyPath: "id",
    autoIncrement: true,
    indexes: [
      { name: "date", keyPath: "date" },
      { name: "status", keyPath: "status" }
    ]
  },
  {
    name: "user_pushback",
    keyPath: "id",
    autoIncrement: true,
    indexes: [{ name: "created_at", keyPath: "created_at" }]
  },
  {
    name: "workout_logs",
    keyPath: "id",
    autoIncrement: true,
    indexes: [
      { name: "client_uuid", keyPath: "client_uuid", unique: true },
      { name: "date", keyPath: "date" },
      { name: "state", keyPath: "state" }
    ]
  },
  {
    name: "logged_movements",
    keyPath: "id",
    autoIncrement: true,
    indexes: [
      { name: "log_id", keyPath: "log_id" },
      { name: "movement_key", keyPath: "movement_key" }
    ]
  },
  {
    name: "logged_sets",
    keyPath: "id",
    autoIncrement: true,
    indexes: [
      { name: "client_uuid", keyPath: "client_uuid", unique: true },
      { name: "logged_movement_id", keyPath: "logged_movement_id" }
    ]
  },
  {
    name: "logged_cardio",
    keyPath: "id",
    autoIncrement: true,
    indexes: [{ name: "log_id", keyPath: "log_id" }]
  },
  {
    name: "oura_daily",
    keyPath: "id",
    autoIncrement: true,
    indexes: [{ name: "day", keyPath: "day", unique: true }]
  },
  {
    name: "healthkit_metrics",
    keyPath: "id",
    autoIncrement: true,
    indexes: [
      { name: "day", keyPath: "day" },
      { name: "dedupe", keyPath: ["metric_name", "measured_at", "source"], unique: true }
    ]
  },
  {
    name: "healthkit_workouts",
    keyPath: "id",
    autoIncrement: true,
    indexes: [{ name: "start", keyPath: "start" }]
  },
  {
    name: "body_metrics",
    keyPath: "id",
    autoIncrement: true,
    indexes: [{ name: "measured_at", keyPath: "measured_at" }]
  },
  {
    name: "hume_entries",
    keyPath: "id",
    autoIncrement: true,
    indexes: [{ name: "measured_at", keyPath: "measured_at" }]
  },
  {
    name: "hume_segments",
    keyPath: "id",
    autoIncrement: true,
    indexes: [{ name: "entry_id", keyPath: "entry_id" }]
  },
  {
    name: "recovery_calls",
    keyPath: "id",
    autoIncrement: true,
    indexes: [{ name: "day", keyPath: "day" }]
  },
  {
    name: "parameter_definitions",
    keyPath: "key",
    autoIncrement: false,
    indexes: [
      { name: "grp", keyPath: "grp" },
      { name: "sort_order", keyPath: "sort_order", unique: true }
    ]
  },
  { name: "user_parameters", keyPath: "key", autoIncrement: false },
  {
    name: "parameter_changes",
    keyPath: "id",
    autoIncrement: true,
    indexes: [
      { name: "key", keyPath: "key" },
      { name: "changed_at", keyPath: "changed_at" }
    ]
  },
  {
    name: "parameter_snapshots",
    keyPath: "version",
    autoIncrement: false,
    indexes: [{ name: "created_at", keyPath: "created_at" }]
  },
  {
    name: "grok_runs",
    keyPath: "id",
    autoIncrement: true,
    indexes: [
      { name: "idempotency_key", keyPath: "idempotency_key" },
      { name: "created_at", keyPath: "created_at" }
    ]
  },
  {
    name: "validator_flags",
    keyPath: "id",
    autoIncrement: true,
    indexes: [
      { name: "subject_date", keyPath: "subject_date" },
      { name: "severity", keyPath: "severity" }
    ]
  },
  {
    name: "debug_log",
    keyPath: "id",
    autoIncrement: true,
    indexes: [
      { name: "timestamp", keyPath: "timestamp" },
      { name: "service", keyPath: "service" }
    ]
  },
  {
    name: "backup_snapshots",
    keyPath: "id",
    autoIncrement: true,
    indexes: [
      { name: "kind", keyPath: "kind" },
      { name: "created_at", keyPath: "created_at" }
    ]
  },
  { name: "secrets", keyPath: "name", autoIncrement: false },
  {
    name: "grok_workout_captures",
    keyPath: "id",
    autoIncrement: false,
    indexes: [{ name: "created_at", keyPath: "created_at" }]
  },
  {
    name: "beta_session_events",
    keyPath: "id",
    autoIncrement: false,
    indexes: [
      { name: "created_at", keyPath: "created_at" },
      { name: "category", keyPath: "category" }
    ]
  },
  {
    name: "beta_export_bundles",
    keyPath: "id",
    autoIncrement: false,
    indexes: [
      { name: "created_at", keyPath: "created_at" },
      { name: "date", keyPath: "date" }
    ]
  }
] as const;

export const ALL_STORE_NAMES: readonly StoreName[] = STORE_SPECS.map((s) => s.name);

function isStringArray(value: unknown): boolean {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}

/** CL-22: optional structured equipment fields must be well-typed when present. */
export function validateOptionalEquipmentProfile(r: EquipmentRecord): void {
  for (const key of ["preset_id", "brand", "model_number"] as const) {
    const v = r[key];
    if (v !== undefined && v !== null && typeof v !== "string") {
      throw new Error("Invalid equipment." + key + ": expected string or null.");
    }
  }
  const p = r.profile;
  if (p === undefined || p === null) return;
  if (typeof p !== "object" || Array.isArray(p)) {
    throw new Error("Invalid equipment.profile: expected object or null.");
  }
  if (typeof p.type !== "string" || typeof p.load_specs !== "string") {
    throw new Error("Invalid equipment.profile: type and load_specs must be strings.");
  }
  for (const key of ["primary_movements", "distinguishing_features", "unknown"] as const) {
    if (!isStringArray(p[key])) {
      throw new Error("Invalid equipment.profile." + key + ": expected an array of strings.");
    }
  }
}

function isFiniteNumber(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value);
}

/** Per-station load modes must be well-typed when present. */
export function validateOptionalEquipmentLoadModes(r: EquipmentRecord): void {
  const modes = r.load_modes;
  if (modes === undefined || modes === null) return;
  if (!Array.isArray(modes)) {
    throw new Error("Invalid equipment.load_modes: expected an array or null.");
  }
  const ids = new Set<string>();
  modes.forEach((m, i) => {
    const at = "equipment.load_modes[" + i + "]";
    if (typeof m !== "object" || m === null || Array.isArray(m)) {
      throw new Error("Invalid " + at + ": expected object.");
    }
    if (typeof m.id !== "string" || m.id.trim() === "") {
      throw new Error("Invalid " + at + ".id: expected non-empty string.");
    }
    if (ids.has(m.id)) {
      throw new Error("Invalid " + at + ".id: duplicate load mode id.");
    }
    ids.add(m.id);
    if (typeof m.label !== "string" || m.label.trim() === "") {
      throw new Error("Invalid " + at + ".label: expected non-empty string.");
    }
    assertEnumValue(at + ".load_basis", EQUIPMENT_LOAD_BASES, m.load_basis);
    for (const key of ["min_load_lb", "max_load_lb", "increment_lb"] as const) {
      if (!isFiniteNumber(m[key]) || m[key] <= 0) {
        throw new Error("Invalid " + at + "." + key + ": expected a positive number.");
      }
    }
    if (m.min_load_lb > m.max_load_lb) {
      throw new Error("Invalid " + at + ": min_load_lb exceeds max_load_lb.");
    }
    if (
      !Array.isArray(m.load_options_lb) ||
      m.load_options_lb.length === 0 ||
      !m.load_options_lb.every((v) => isFiniteNumber(v) && v > 0)
    ) {
      throw new Error("Invalid " + at + ".load_options_lb: expected a non-empty array of positive numbers.");
    }
  });
}

export function validateRecordForWrite<S extends StoreName>(
  store: S,
  record: StoreRecordMap[S]
): void {
  switch (store) {
    case "profile": {
      const r = record as ProfileRecord;
      assertEnumValue("profile.sex", SEX_VALUES, r.sex);
      if (r.target_weight_lb !== undefined && r.target_weight_lb !== null) {
        if (typeof r.target_weight_lb !== "number" || !Number.isFinite(r.target_weight_lb) || r.target_weight_lb < 50 || r.target_weight_lb > 600) {
          throw new Error("Invalid profile.target_weight_lb: expected a number between 50 and 600 or null.");
        }
      }
      break;
    }
    case "goals": {
      const r = record as GoalRecord;
      assertEnumValue("goals.goal_type", GOAL_TYPES, r.goal_type);
      if (r.priority_order !== undefined) {
        const order = r.priority_order;
        if (
          !Array.isArray(order) ||
          order.length !== GOAL_TYPES.length ||
          new Set(order).size !== GOAL_TYPES.length ||
          !order.every((g) => isEnumValue(GOAL_TYPES, g))
        ) {
          throw new Error(
            "Invalid goals.priority_order: expected each of strength, hypertrophy, endurance_general exactly once."
          );
        }
        if (order[0] !== r.goal_type) {
          throw new Error("Invalid goals.goal_type: must equal priority_order[0].");
        }
      }
      if (r.additional_goals !== undefined) {
        const extra = r.additional_goals;
        if (
          !Array.isArray(extra) ||
          new Set(extra).size !== extra.length ||
          !extra.every((g) => isEnumValue(ADDITIONAL_GOAL_TYPES, g))
        ) {
          throw new Error(
            "Invalid goals.additional_goals: expected unique values from mobility, calisthenics, plyometrics."
          );
        }
      }
      if (r.aesthetic_preset !== undefined && r.aesthetic_preset !== null) {
        assertEnumValue("goals.aesthetic_preset", AESTHETIC_PRESETS, r.aesthetic_preset);
      }
      if (r.target_muscle_groups !== undefined) {
        const muscles = r.target_muscle_groups;
        if (
          !Array.isArray(muscles) ||
          muscles.length > 2 ||
          new Set(muscles).size !== muscles.length ||
          !muscles.every((m) => isEnumValue(COVERAGE_GROUPS, m))
        ) {
          throw new Error(
            "Invalid goals.target_muscle_groups: expected up to 2 unique coverage groups."
          );
        }
      }
      if (
        r.target_description !== undefined &&
        r.target_description !== null &&
        typeof r.target_description !== "string"
      ) {
        throw new Error("Invalid goals.target_description: expected string or null.");
      }
      break;
    }
    case "equipment": {
      const r = record as EquipmentRecord;
      assertEnumValue("equipment.load_basis", EQUIPMENT_LOAD_BASES, r.load_basis);
      validateOptionalEquipmentProfile(r);
      validateOptionalEquipmentLoadModes(r);
      break;
    }
    case "injuries": {
      const r = record as InjuryRecord;
      assertEnumValue("injuries.body_area", BODY_AREAS, r.body_area);
      assertEnumValue("injuries.severity", INJURY_SEVERITIES, r.severity);
      assertEnumValue("injuries.status", INJURY_STATUSES, r.status);
      assertEnumValue("injuries.source", INJURY_SOURCES, r.source);
      for (const entry of r.rating_history) {
        assertPainRating("injuries.rating_history[].pain_rating", entry.pain_rating);
      }
      break;
    }
    case "movement_history": {
      const r = record as MovementHistoryRecord;
      assertEnumValue("movement_history.log_kind", WORKOUT_LOG_KINDS, r.log_kind);
      assertEnumValue("movement_history.load_basis", LOAD_BASES, r.load_basis);
      if (r.pain_rating !== null) {
        assertPainRating("movement_history.pain_rating", r.pain_rating);
      }
      break;
    }
    case "progression_state": {
      const r = record as ProgressionStateRecord;
      assertEnumValue("progression_state.load_basis", LOAD_BASES, r.load_basis);
      break;
    }
    case "calibration_results": {
      const r = record as CalibrationResultRecord;
      assertEnumValue("calibration_results.load_basis", LOAD_BASES, r.load_basis);
      break;
    }
    case "workout_plans": {
      const r = record as WorkoutPlanRecord;
      assertEnumValue("workout_plans.state", WORKOUT_PLAN_STATES, r.state);
      assertEnumValue("workout_plans.goal_type", GOAL_TYPES, r.goal_type);
      assertEnumValue("workout_plans.session_type", SESSION_TYPES, r.session_type);
      assertEnumValue("workout_plans.day_kind", DAY_KINDS, r.day_kind);
      break;
    }
    case "weekly_plan_days": {
      const r = record as WeeklyPlanDayRecord;
      assertEnumValue("weekly_plan_days.day_kind", DAY_KINDS, r.day_kind);
      assertEnumValue("weekly_plan_days.core_addon", CORE_ADDONS, r.core_addon);
      if (r.core_movement !== null) {
        assertEnumValue("weekly_plan_days.core_movement", CORE_MOVEMENTS, r.core_movement);
      }
      break;
    }
    case "plan_proposals": {
      const r = record as PlanProposalRecord;
      assertEnumValue("plan_proposals.status", PROPOSAL_STATUSES, r.status);
      break;
    }
    case "user_day_overrides": {
      const r = record as UserDayOverrideRecord;
      assertEnumValue("user_day_overrides.kind", DAY_OVERRIDE_KINDS, r.kind);
      break;
    }
    case "user_pushback": {
      const r = record as UserPushbackRecord;
      assertEnumValue("user_pushback.target_kind", PUSHBACK_TARGET_KINDS, r.target_kind);
      assertEnumValue("user_pushback.action", PUSHBACK_ACTIONS, r.action);
      break;
    }
    case "workout_logs": {
      const r = record as WorkoutLogRecord;
      assertEnumValue("workout_logs.kind", WORKOUT_LOG_KINDS, r.kind);
      assertEnumValue("workout_logs.state", WORKOUT_LOG_STATES, r.state);
      if (r.stop_reason !== null) {
        assertEnumValue("workout_logs.stop_reason", STOP_REASONS, r.stop_reason);
      }
      break;
    }
    case "logged_movements": {
      const r = record as LoggedMovementRecord;
      if (r.pain_rating !== null) {
        assertPainRating("logged_movements.pain_rating", r.pain_rating);
      }
      break;
    }
    case "logged_sets": {
      const r = record as LoggedSetRecord;
      assertEnumValue("logged_sets.set_type", SET_TYPES, r.set_type);
      assertEnumValue("logged_sets.load_basis", LOAD_BASES, r.load_basis);
      if (r.pain_rating !== null) {
        assertPainRating("logged_sets.pain_rating", r.pain_rating);
      }
      break;
    }
    case "logged_cardio": {
      const r = record as LoggedCardioRecord;
      assertEnumValue("logged_cardio.kind", CARDIO_KINDS, r.kind);
      assertEnumValue("logged_cardio.effort", CARDIO_EFFORTS, r.effort);
      break;
    }
    case "body_metrics": {
      const r = record as BodyMetricRecord;
      assertEnumValue("body_metrics.source", BODY_METRIC_SOURCES, r.source);
      break;
    }
    case "hume_entries": {
      const r = record as HumeEntryRecord;
      if (r.weight_lb !== null && (typeof r.weight_lb !== "number" || !Number.isFinite(r.weight_lb) || r.weight_lb < 50 || r.weight_lb > 600)) {
        throw new Error("Invalid hume_entries.weight_lb: expected a number between 50 and 600 or null.");
      }
      if (r.body_fat_pct !== null && (typeof r.body_fat_pct !== "number" || !Number.isFinite(r.body_fat_pct) || r.body_fat_pct < 2 || r.body_fat_pct > 75)) {
        throw new Error("Invalid hume_entries.body_fat_pct: expected a number between 2 and 75 or null.");
      }
      if (typeof r.lean_mass !== "number" || !Number.isFinite(r.lean_mass) || r.lean_mass <= 0) {
        throw new Error("Invalid hume_entries.lean_mass: expected a positive number.");
      }
      if (r.skeletal_muscle_mass !== null && (typeof r.skeletal_muscle_mass !== "number" || !Number.isFinite(r.skeletal_muscle_mass) || r.skeletal_muscle_mass <= 0)) {
        throw new Error("Invalid hume_entries.skeletal_muscle_mass: expected a positive number or null.");
      }
      if (r.visceral_fat !== null && (typeof r.visceral_fat !== "number" || !Number.isFinite(r.visceral_fat) || r.visceral_fat < 0)) {
        throw new Error("Invalid hume_entries.visceral_fat: expected a non-negative number or null.");
      }
      if (r.bmr !== null && (typeof r.bmr !== "number" || !Number.isFinite(r.bmr) || r.bmr <= 0)) {
        throw new Error("Invalid hume_entries.bmr: expected a positive number or null.");
      }
      break;
    }
    case "hume_segments": {
      const r = record as HumeSegmentRecord;
      assertEnumValue("hume_segments.segment", HUME_SEGMENTS, r.segment);
      assertEnumValue("hume_segments.lean_indicator", HUME_LEAN_INDICATORS, r.lean_indicator);
      assertEnumValue("hume_segments.fat_indicator", HUME_FAT_INDICATORS, r.fat_indicator);
      break;
    }
    case "recovery_calls": {
      const r = record as RecoveryCallRecord;
      assertEnumValue("recovery_calls.level", RECOVERY_LEVELS, r.level);
      break;
    }
    case "parameter_definitions": {
      const r = record as ParameterDefinitionRecord;
      assertEnumValue("parameter_definitions.grp", PARAMETER_GROUPS, r.grp);
      assertEnumValue("parameter_definitions.kind", PARAMETER_KINDS, r.kind);
      assertEnumValue("parameter_definitions.enforcement", PARAMETER_ENFORCEMENTS, r.enforcement);
      assertEnumValue("parameter_definitions.value_type", PARAMETER_VALUE_TYPES, r.value_type);
      break;
    }
    case "validator_flags": {
      const r = record as ValidatorFlagRecord;
      assertEnumValue("validator_flags.severity", VALIDATOR_SEVERITIES, r.severity);
      assertEnumValue("validator_flags.origin", VALIDATOR_ORIGINS, r.origin);
      break;
    }
    case "backup_snapshots": {
      const r = record as BackupSnapshotRecord;
      assertEnumValue("backup_snapshots.kind", BACKUP_SNAPSHOT_KINDS, r.kind);
      break;
    }
    case "secrets": {
      const r = record as SecretStoreRecord;
      if (r.name !== INTERNAL_CRYPTO_KEY_RECORD_NAME) {
        assertEnumValue("secrets.name", SECRET_NAMES, r.name);
      }
      break;
    }
    default:
      break;
  }
}
