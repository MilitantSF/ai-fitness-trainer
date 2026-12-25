import type {
  CardioEffort,
  CoverageGroup,
  DayKind,
  FallbackSlot,
  GoalType,
  LoadBasis,
  SessionType,
  SetType,
  TodayTarget
} from "../db/enums.ts";

export interface PlannedSet {
  set_number: number;
  set_type: SetType;
  rep_min: number;
  rep_max: number;
  load: number;
  load_basis: LoadBasis;
  rest_sec: number;
  rpe_target: number;
}

export interface PlannedExercise {
  movement_name: string;
  movement_key: string;
  exercise_order: number;
  category: "main" | "accessory";
  movement_pattern: string;
  equipment_used: string[];
  load_basis: LoadBasis;
  primary_groups: CoverageGroup[];
  secondary_groups: CoverageGroup[];
  unilateral: boolean;
  note: string | null;
  sets: PlannedSet[];
}

export interface PlannedCardio {
  equipment_name: string;
  minutes: number;
  effort: CardioEffort;
  timing: "after_resistance" | "before_resistance" | "own_session";
}

export interface PlannedWarmup {
  equipment_name: string;
  minutes: number;
}

/** One warm-up entry: a machine opener or a drill that fits the day. */
export interface WarmupMovement {
  name: string;
  cue?: string | null;
  /** "5 min", "10 per side". */
  duration_or_reps: string;
  equipment?: string | null;
  /** The easy machine opener. It mirrors the plan's `warmup` and is logged as warm-up cardio. */
  primer?: boolean;
  done?: boolean;
  skipped?: boolean;
}

/** One light, general stretch after the last lift. */
export interface CooldownMovement {
  name: string;
  cue?: string | null;
  duration_or_reps: string;
  done?: boolean;
  skipped?: boolean;
}

export interface WeeklySkeletonDay {
  weekday: "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun";
  date: string;
  day_label: string;
  day_kind: DayKind;
  today_target: TodayTarget | null;
  fallback_slot: FallbackSlot;
  hard_groups: CoverageGroup[];
  light_groups?: CoverageGroup[];
  short_label?: string;
  addon?: string;
  user_extra_day?: boolean;
  user_removed_day?: boolean;
}

export interface WorkoutPlanPayload {
  source: "grok" | "fixture" | "fallback" | "calibration";
  fallback_tier?:
    | "history_menu"
    | "widened_history"
    | "safe_standard"
    | "mobility_recovery"
    | "cardio_only"
    | "rest_day";
  day: string;
  goal_type: GoalType;
  session_type: SessionType;
  day_label: string;
  day_kind: DayKind;
  today_target: TodayTarget | null;
  fallback_slot: FallbackSlot;
  hard_groups: CoverageGroup[];
  est_minutes: number;
  warmup: PlannedWarmup | null;
  cardio_session: PlannedCardio | null;
  /** Missing on plans saved before the 3-phase workout; filled in when the session starts. */
  warmup_movements?: WarmupMovement[];
  cooldown_movements?: CooldownMovement[];
  exercises: PlannedExercise[];
  grok_summary: string;
  weekly_skeleton?: WeeklySkeletonDay[];
}

export interface FallbackCandidate {
  id: string;
  label: string;
  subtitle: string;
  tier: NonNullable<WorkoutPlanPayload["fallback_tier"]>;
  plan: WorkoutPlanPayload;
}
