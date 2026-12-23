import { FitnessDb } from "../db/client.ts";
import type { ApprovedGap } from "../db/schema.ts";
import { addDaysIso } from "../db/dates.ts";
import {
  COVERAGE_GROUPS,
  type CoverageGroup,
  type GoalType,
  type TodayTarget
} from "../db/enums.ts";
import { computeSevenDayTrendsAndReadings, type ReadingsSnapshot, type SevenDayTrends } from "../data/trends.ts";
import { getFlaggedInjuries } from "../injuries/injuries.ts";
import { getActivePrimaryGoal, listActiveEquipment } from "../onboarding/service.ts";
import { normalizeGoalRecord } from "../onboarding/goals.ts";
import { getEffectiveParameters, type EffectiveParameter } from "../parameters/engine.ts";
import { barWeight, barbellTotals, isBarbell, isPlateSet, platePairs } from "../equipment/loads.ts";
import { PAIN_AVOID_MAX, buildInjuryPolicy } from "../injuries/policy.ts";
import { inferMovementMeta, movementMetaFromPlans } from "../plans/movementMeta.ts";
import { loadWeekSchedule, mondayOf, pendingScheduleChange } from "../plans/schedule.ts";
import { getSplitDefinition, resolvePreferredSplit } from "../plans/splits.ts";
import { loadTrainingHistory } from "../plans/trainingHistory.ts";
import type { WeeklySkeletonDay } from "../plans/types.ts";
import {
  EIGHT_COACHES,
  METHODOLOGY_VERSION,
  REQUEST_SCHEMA_VERSION,
  RULEBOOK_VERSION
} from "./config.ts";
import { renderRulebookLines } from "./prompt.ts";
import {
  buildPersonalRecordsForGrok,
  derivePersonalRecords,
  type GrokPersonalRecord
} from "../services/personalRecords.ts";

/**
 * CL-60: lower-back coverage visibility. Lower back is NOT an 11th coverage group
 * (COVERAGE_GROUPS stays at the spec's ten); this only tells Grok whether the lower back /
 * spinal erectors already received direct or compound stimulus.
 */
export interface LowerBackCoverage {
  covered_this_week: boolean;
  last_hit_date: string | null;
  stimulus_movements: string[];
}

const LOWER_BACK_DIRECT_PATTERNS: readonly RegExp[] = [
  /\bback extensions?\b/,
  /\bhyperextensions?\b/,
  /\breverse hypers?( extensions?)?\b/,
  /\bsupermans?\b/,
  /\bbird ?dogs?\b/,
  /\bgood mornings?\b/,
  /\bjefferson curls?\b/
];

const LOWER_BACK_COMPOUND_PATTERNS: readonly RegExp[] = [
  /\bdeadlifts?\b/,
  /\brdls?\b/,
  /\bbarbell rows?\b/,
  /\bbent over rows?\b/,
  /\bpendlay rows?\b/,
  /\bt ?bar rows?\b/,
  /\bmeadows rows?\b/,
  /\bback squats?\b/,
  /\bfront squats?\b/,
  /\bsafety (squat )?bar squats?\b/,
  /\btransformer bar squats?\b/,
  /\bkettlebell swings?\b/,
  /\bhip thrusts?\b/,
  /\brack pulls?\b/,
  /\bfarmers? (carry|carries|walks?)\b/
];

function normalizeMovementText(value: string): string {
  return String(value ?? "")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * CL-60: true when a movement (by name or key) gives the lower back / spinal erectors
 * meaningful direct stimulus (back extension, bird-dog, good morning, ...) or compound/indirect
 * stimulus (deadlifts/RDLs, bent-over/barbell rows, heavy squats, kettlebell swings, ...).
 */
export function isLowerBackStimulusMovement(movementNameOrKey: string): boolean {
  const text = normalizeMovementText(movementNameOrKey);
  if (!text) return false;
  return (
    LOWER_BACK_DIRECT_PATTERNS.some((re) => re.test(text)) ||
    LOWER_BACK_COMPOUND_PATTERNS.some((re) => re.test(text))
  );
}

const WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
type Weekday = (typeof WEEKDAYS)[number];

export interface GrokRequestPayload {
  schema_version: typeof REQUEST_SCHEMA_VERSION;
  request_id: string;
  idempotency_key: string;
  generated_for: {
    user_id: string;
    day: string;
    weekday: Weekday;
    timezone: string;
  };
  system: {
    rulebook: {
      rulebook_version: string;
      rules: Array<{ id: string; key: string; rigid: boolean; text: string }>;
    };
    methodology: {
      methodology_version: string;
      status: "approved";
      content: ReadonlyArray<{ specialty: string; coach: string }>;
    };
  };
  user: {
    name: string;
    age_years: number | null;
    height_in: number | null;
    body_weight_lb: number | null;
    sex: string;
    experience: string | null;
    injuries: Array<{
      body_area: string;
      severity: string;
      status: string;
      restrictions: string[];
    }>;
    days_per_week: number;
    /** CL-52: user's chosen training split for their days/week (PPL plus any add-on days). */
    preferred_split: {
      key: string;
      label: string;
      description: string;
      /** True when the user picked the weekdays. Grok must keep them. */
      user_chosen_days: boolean;
      day_template: Array<{
        weekday: string;
        day_label: string;
        day_kind: string;
        hard_groups: string[];
        light_groups: string[];
      }>;
    };
  };
  goal: {
    goal_type: GoalType;
    priority_order: GoalType[];
    additional_goals: string[];
    aesthetic_preset: string | null;
    target_muscle_groups: CoverageGroup[];
    rest_range_sec: {
      main: [number, number] | null;
      accessory: [number, number] | null;
    };
  };
  equipment: Array<{
    name: string;
    brand: string | null;
    model_number: string | null;
    load_options_lb: number[] | null;
    load_basis: string;
    is_cardio: boolean;
    load_modes: Array<{
      id: string;
      label: string;
      load_basis: string;
      min_load_lb: number;
      max_load_lb: number;
      increment_lb: number;
      load_options_lb: number[];
    }> | null;
    /** Barbells only: the empty bar, and every total the owned plates can make. */
    bar_weight_lb?: number;
    loadable_totals_lb?: number[];
    /** Plate sets only: pairs owned per plate size. */
    plate_pairs?: Record<string, number> | null;
  }>;
  today_target: TodayTarget | null;
  /** CL-51: true only when the user tapped Generate Stretching Session (today_target "stretching" alone is also the default rest-day skeleton target). */
  stretching_session_requested?: boolean;
  movement_history_catalog: Array<{
    movement_key: string;
    movement_name: string;
    date: string;
    log_kind: string;
    equipment_used: string[];
    load_basis: string;
    top_load: number;
    sets: unknown[];
    user_override: Record<string, unknown> | null;
    pain_flag_area: string | null;
    pain_rating: number | null;
  }>;
  calibration_results: Array<{
    movement_key: string;
    movement_name: string;
    load: number;
    load_basis: string;
    reps: number;
    rpe: number;
  }>;
  recent_logs: Array<{
    day: string;
    kind: string;
    session_rpe: number | null;
    stop_reason: string | null;
    movements: Array<{
      movement_key: string;
      movement_name: string;
      sets: Array<{
        reps: number;
        target_reps: number | null;
        load: number;
        completed: boolean;
        rpe: number | null;
        pain_flag: boolean;
      }>;
    }>;
  }>;
  progression: Array<{
    movement_key: string;
    last_load: number;
    consecutive_successes: number;
    consecutive_misses: number;
    eligible_for_increase: boolean;
    /** Next loadable weight on this equipment. Use this when eligible. */
    next_suggested_load: number | null;
    max_next_load: number;
  }>;
  readings: ReadingsSnapshot;
  trends_7d: SevenDayTrends;
  status: {
    user_reports: Array<{ kind: string; detail: string; since: string }>;
    deload_active: boolean;
    days_away: number;
  };
  constraints: {
    rpe_max: number | null;
    max_sets_per_exercise: number | null;
    weekly_sets_remaining: Record<CoverageGroup, number> | null;
    banned_movement_keys: string[];
    banned_body_areas: string[];
    /** Areas rated 7-8: keep the movement, lighter. */
    modify_body_areas: string[];
    weekly_days: { min: number; max: number | null };
    cardio_plan: {
      dedicated_session_min_minutes: number;
      warmup_max_minutes: number;
      soft_target_sessions_per_week: number | null;
      cardio_equipment: string[];
    };
    pain_policy: string;
    pain_ratings: Array<{ body_area: string; pain_rating: number; rated_at: string }>;
  };
  parameters: {
    version: number;
    rigid: {
      min_training_days: number;
      min_gap_days_same_muscle: number;
      min_cardio_minutes: number;
      max_warmup_minutes: number;
    };
    soft: Record<string, number | null>;
  };
  weekly_plan_context: {
    week_start: string;
    /** All 7 calendar dates of the current week, Monday → Sunday (V19a: weekly_plan.days must have one entry per date). */
    week_dates: Array<{ weekday: Weekday; date: string }>;
    current_weekly_plan: unknown | null;
    previous_week_days_per_week: number | null;
    today_day: unknown | null;
    /** True once this week was generated or the user arranged it. Only the user can change its day order. */
    week_locked: boolean;
    /** True when the user dragged sessions to other days in the calendar this week. */
    user_arranged: boolean;
    /** Exact muscle and date pairs the user confirmed as closer together than the rest gap. */
    user_approved_gaps: ApprovedGap[];
    /** The week's sessions as the user last arranged them, before extra and removed days. Binding when week_locked is true. */
    week_days: WeekDaySummary[];
    /** A saved schedule change that starts next Monday, or null. */
    next_week_schedule: { starts_on: string; label: string; description: string } | null;
    training_days_done_this_week: number;
    training_days_left_this_week: number;
    current_split_key: string;
    split_started_week: string;
    /** Completed working sets per muscle, last week and this week so far. */
    volume?: {
      last_week_sets: Partial<Record<CoverageGroup, number>>;
      this_week_sets: Partial<Record<CoverageGroup, number>>;
    };
    weeks_on_current_split: number;
    progress: {
      adherence_pct: number;
      main_lifts_progressed: number;
      significant_progress: boolean;
    };
  };
  muscle_group_history: Array<{
    day: string;
    hard_groups: CoverageGroup[];
    light_groups: CoverageGroup[];
    /** True only when the user added this day by hand. */
    user_extra_day: boolean;
  }>;
  coverage_so_far: Array<{
    muscle_group: CoverageGroup;
    worked_as_primary: number;
    worked_as_secondary: number;
  }>;
  /** CL-60: visibility only — whether lower back / spinal erectors got direct or compound stimulus this week. */
  lower_back_coverage: LowerBackCoverage;
  /** CL-62: compact personal-record summary (most recently trained movements, capped) for load calibration. */
  personal_records: GrokPersonalRecord[];
  user_day_overrides: Array<{
    override_id: number;
    kind: string;
    weekday: Weekday;
    date: string;
    target_muscle_groups: string[];
    note: string | null;
  }>;
  proposal_context: {
    pending_proposal: unknown | null;
    last_declined_proposal: unknown | null;
    /** Approved, waiting for its start date. */
    approved_upcoming: { days_per_week: number; split_key: string; starts_on: string } | null;
  };
  user_pushback: Array<{
    target_kind: string;
    action: string;
    note: string | null;
  }>;
  advisory_flags: Array<{
    flag_id: number;
    rule: string;
    origin: string;
    subject_date: string;
    detail: string;
    user_ack: boolean;
  }>;
}

function barbellFields(
  bar: Parameters<typeof barbellTotals>[0],
  plates: Parameters<typeof barbellTotals>[1]
): { bar_weight_lb: number; loadable_totals_lb?: number[] } {
  const totals = barbellTotals(bar, plates);
  return {
    bar_weight_lb: barWeight(bar),
    ...(totals?.exact ? { loadable_totals_lb: totals.totals } : {})
  };
}

function getWeekdayForIso(isoDate: string): Weekday {
  const [y, m, d] = isoDate.split("-").map(Number);
  const dt = new Date(Date.UTC(y ?? 2026, (m ?? 1) - 1, d ?? 1));
  const idx = (dt.getUTCDay() + 6) % 7; // Mon=0 .. Sun=6
  return WEEKDAYS[idx]!;
}

export interface WeekDaySummary {
  weekday: Weekday;
  date: string;
  day_label: string;
  day_kind: string;
  today_target: TodayTarget | null;
  hard_groups: CoverageGroup[];
  light_groups: CoverageGroup[];
}

/** "Let Grok Decide" days are sent open; the offline stand-in is only for offline plans. */
function summarizeDay(d: WeeklySkeletonDay): WeekDaySummary {
  const open = d.addon === "grok" && !d.user_extra_day;
  return {
    weekday: d.weekday,
    date: d.date,
    day_label: open ? "Let Grok Decide" : d.day_label,
    day_kind: d.day_kind,
    today_target: open ? null : d.today_target,
    hard_groups: open ? [] : [...d.hard_groups],
    light_groups: open ? [] : [...(d.light_groups ?? [])]
  };
}

function computeAgeYears(birthDate: string | null, now: Date): number | null {
  if (!birthDate) return null;
  const [y, m, d] = birthDate.split("-").map(Number);
  if (!y || !m || !d) return null;
  let age = now.getFullYear() - y;
  if (now.getMonth() + 1 < m || (now.getMonth() + 1 === m && now.getDate() < d)) {
    age -= 1;
  }
  return age >= 0 ? age : null;
}

export async function buildGrokRequestPayload(
  db: FitnessDb,
  currentTrainingDay: string,
  attemptNo = 1,
  options?: { now?: Date; requestId?: string; todayTargetOverride?: TodayTarget | null }
): Promise<{ payload: GrokRequestPayload; parameters: EffectiveParameter[] }> {
  const now = options?.now ?? new Date();
  const requestId = options?.requestId ?? globalThis.crypto.randomUUID();

  const [
    profiles,
    goalRec,
    equipmentList,
    parameters,
    flaggedInjuries,
    movementHistory,
    calibrationResults,
    progressionRecords,
    workoutLogs,
    loggedMovements,
    loggedSets,
    loggedCardio,
    workoutPlans,
    weeklyPlans,
    overrides,
    proposals,
    pushbacks,
    flags,
    trendsBundle,
    schedule,
    trained,
    recoveryCalls,
    scheduleChange
  ] = await Promise.all([
    db.getAll("profile"),
    getActivePrimaryGoal(db),
    listActiveEquipment(db),
    getEffectiveParameters(db),
    getFlaggedInjuries(db),
    db.getAll("movement_history"),
    db.getAll("calibration_results"),
    db.getAll("progression_state"),
    db.getAll("workout_logs"),
    db.getAll("logged_movements"),
    db.getAll("logged_sets"),
    db.getAll("logged_cardio"),
    db.getAll("workout_plans"),
    db.getAll("weekly_plans"),
    db.getAll("user_day_overrides"),
    db.getAll("plan_proposals"),
    db.getAll("user_pushback"),
    db.getAll("validator_flags"),
    computeSevenDayTrendsAndReadings(db, currentTrainingDay, now),
    loadWeekSchedule(db, currentTrainingDay),
    loadTrainingHistory(db),
    db.getAll("recovery_calls"),
    pendingScheduleChange(db, currentTrainingDay)
  ]);

  const profile = profiles[0]!;
  const paramMap = new Map(parameters.map((p) => [p.definition.key, p]));
  const paramVal = (key: string): number | null => {
    const p = paramMap.get(key);
    if (!p) return null;
    if (p.definition.kind === "rigid") return p.value;
    return p.enabled ? p.value : null;
  };

  const softParams: Record<string, number | null> = {};
  for (const p of parameters) {
    if (p.definition.kind === "soft") {
      softParams[p.definition.key] = p.enabled ? p.value : null;
    }
  }

  const rigidParams = {
    min_training_days: paramMap.get("min_training_days")?.value ?? 3,
    min_gap_days_same_muscle: paramMap.get("min_gap_days_same_muscle")?.value ?? 2,
    min_cardio_minutes: paramMap.get("min_cardio_minutes")?.value ?? 15,
    max_warmup_minutes: paramMap.get("max_warmup_minutes")?.value ?? 10
  };

  const normalizedGoal = goalRec
    ? normalizeGoalRecord(goalRec)
    : {
        goal_type: "hypertrophy" as GoalType,
        priority_order: ["hypertrophy", "strength", "endurance_general"] as GoalType[],
        additional_goals: [],
        aesthetic_preset: null,
        target_muscle_groups: []
      };

  const restMainMin = paramVal("rest_main_min_sec");
  const restMainMax = paramVal("rest_main_max_sec");
  const restAccMin = paramVal("rest_accessory_min_sec");
  const restAccMax = paramVal("rest_accessory_max_sec");

  const historyDaysSent = paramVal("history_days_sent") ?? 14;
  const historyCutoff = addDaysIso(currentTrainingDay, -historyDaysSent);

  // Movement history catalog: last history_days_sent days + latest record of any older movement
  const sortedHistory = [...movementHistory].sort((a, b) => b.date.localeCompare(a.date));
  const includedHistory: typeof sortedHistory = [];
  const seenOlderKeys = new Set<string>();
  for (const h of sortedHistory) {
    if (h.date >= historyCutoff) {
      includedHistory.push(h);
      seenOlderKeys.add(h.movement_key);
    } else if (!seenOlderKeys.has(h.movement_key)) {
      includedHistory.push(h);
      seenOlderKeys.add(h.movement_key);
    }
  }

  // Recent completed logs
  const completedLogs = workoutLogs
    .filter((l) => l.state === "completed" && l.date >= historyCutoff)
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, historyDaysSent);

  const movsByLog = new Map<number, typeof loggedMovements>();
  for (const m of loggedMovements) {
    const list = movsByLog.get(m.log_id) ?? [];
    list.push(m);
    movsByLog.set(m.log_id, list);
  }
  const setsByMov = new Map<number, typeof loggedSets>();
  for (const s of loggedSets) {
    const list = setsByMov.get(s.logged_movement_id) ?? [];
    list.push(s);
    setsByMov.set(s.logged_movement_id, list);
  }

  const recentLogs = completedLogs.map((l) => ({
    day: l.date,
    kind: l.kind,
    session_rpe: l.session_rpe,
    stop_reason: l.stop_reason,
    movements: (movsByLog.get(l.id!) ?? [])
      .sort((a, b) => a.exercise_order - b.exercise_order)
      .map((m) => ({
        movement_key: m.movement_key,
        movement_name: m.movement_name,
        sets: (setsByMov.get(m.id!) ?? [])
          .sort((a, b) => a.set_number - b.set_number)
          .map((s) => ({
            reps: s.reps,
            target_reps: s.target_reps,
            load: s.load,
            completed: s.completed,
            rpe: s.rpe,
            pain_flag: s.pain_flag
          }))
      }))
  }));

  // Progression eligibility
  const loadStepPct = paramVal("load_step_pct") ?? 5;
  const sessionsAtTop = paramVal("load_step_sessions_at_top") ?? 2;
  const progression = progressionRecords.map((p) => {
    const eligible = p.load_basis !== "bodyweight" && p.last_load > 0 && p.consecutive_successes >= sessionsAtTop;
    // The cap is never below the next weight the equipment can actually be set to (H3).
    const maxNext = eligible
      ? Math.max(Math.round(p.last_load * (1 + loadStepPct / 100) * 10) / 10, p.next_suggested_load ?? 0)
      : p.last_load;
    return {
      movement_key: p.movement_key,
      last_load: p.last_load,
      consecutive_successes: p.consecutive_successes,
      consecutive_misses: p.consecutive_misses,
      eligible_for_increase: eligible,
      next_suggested_load: p.next_suggested_load,
      max_next_load: maxNext
    };
  });

  // CL-60: lower-back coverage visibility from completed logged workouts.
  const lowerBackHits: Array<{ date: string; name: string }> = [];
  for (const l of workoutLogs) {
    if (l.state !== "completed" || l.date > currentTrainingDay || l.date < historyCutoff) continue;
    for (const m of movsByLog.get(l.id!) ?? []) {
      if (m.skipped) continue;
      const sets = setsByMov.get(m.id!) ?? [];
      if (sets.length > 0 && !sets.some((st) => st.completed)) continue;
      if (isLowerBackStimulusMovement(m.movement_name) || isLowerBackStimulusMovement(m.movement_key)) {
        lowerBackHits.push({ date: l.date, name: m.movement_name });
      }
    }
  }
  lowerBackHits.sort((a, b) => a.date.localeCompare(b.date));

  // CL-62: compact personal records derived from logged sets/cardio (no separate store).
  const metaByKey = movementMetaFromPlans(workoutPlans);
  const prGroupsByKey = new Map<string, CoverageGroup[]>();
  for (const m of loggedMovements) {
    const groups = m.primary_groups?.length
      ? m.primary_groups
      : (metaByKey.get(m.movement_key) ?? inferMovementMeta(m.movement_name)).primary;
    if (groups.length > 0) prGroupsByKey.set(m.movement_key, groups);
  }
  const personalRecords = buildPersonalRecordsForGrok(
    derivePersonalRecords({
      logs: workoutLogs,
      movements: loggedMovements,
      sets: loggedSets,
      cardio: loggedCardio,
      groupsByMovementKey: prGroupsByKey
    })
  );

  // Week & skeleton context
  const weekStart = schedule.week_start;
  const weekday = getWeekdayForIso(currentTrainingDay);
  const sortedWeeklyPlans = [...weeklyPlans].sort((a, b) => b.week_start.localeCompare(a.week_start));
  const currentWeekly = sortedWeeklyPlans.find((w) => w.week_start === weekStart) ?? null;
  const prevWeekly = sortedWeeklyPlans.find((w) => w.week_start < weekStart) ?? null;
  const splitDef = getSplitDefinition(schedule.config.days_per_week, schedule.config.preferred_split, {
    targets: schedule.config.target_muscle_groups,
    layout: schedule.config.weekday_layout
  });
  const weekDays = schedule.days.map(summarizeDay);
  const todayDay = weekDays.find((d) => d.weekday === weekday) ?? null;
  const todayTarget: TodayTarget | null =
    options?.todayTargetOverride !== undefined ? options.todayTargetOverride : (todayDay?.today_target ?? null);

  const trainedDates = [...new Set(trained.sessions.map((s) => s.date))].sort();
  const doneThisWeek = new Set(trainedDates.filter((d) => d >= weekStart && d <= currentTrainingDay));
  const isTraining = (d: { day_kind: string }) => d.day_kind !== "rest";
  const trainingDaysDone = doneThisWeek.size;
  const trainingDaysLeft = weekDays.filter(
    (d) => isTraining(d) && d.date >= currentTrainingDay && !doneThisWeek.has(d.date)
  ).length;

  // Adherence: finished weeks when there are any, else what was due so far this week.
  const pastWeeks = sortedWeeklyPlans.filter((w) => w.week_start < weekStart).slice(0, 4);
  let plannedCount = 0;
  let doneCount = 0;
  if (pastWeeks.length > 0) {
    for (const w of pastWeeks) {
      plannedCount += w.days_per_week;
      doneCount += Math.min(
        w.days_per_week,
        trainedDates.filter((d) => mondayOf(d) === w.week_start).length
      );
    }
  } else {
    plannedCount = weekDays.filter(
      (d) => isTraining(d) && (d.date < currentTrainingDay || doneThisWeek.has(d.date))
    ).length;
    doneCount = Math.min(plannedCount, trainingDaysDone);
  }
  const adherencePct = plannedCount === 0 ? 100 : Math.round((doneCount / plannedCount) * 100);

  // Consecutive weeks on this same split, counting this one.
  const splitOf = (w: (typeof weeklyPlans)[number]) =>
    w.schedule?.preferred_split ?? resolvePreferredSplit(w.days_per_week, w.split_key);
  let weeksOnSplit = 1;
  let splitStarted = weekStart;
  for (;;) {
    const before = addDaysIso(splitStarted, -7);
    const w = weeklyPlans.find((x) => x.week_start === before);
    if (!w || splitOf(w) !== splitDef.key) break;
    splitStarted = before;
    weeksOnSplit += 1;
  }

  // The rigid minimum can never ask for more lifting days than this week has room for.
  const startDates = [profile.onboarding_completed_at?.slice(0, 10), trainedDates[0]].filter(
    (d): d is string => Boolean(d)
  );
  const firstDay = startDates.length > 0 ? startDates.sort()[0]! : null;
  const isFirstWeek = firstDay !== null && firstDay > weekStart && mondayOf(firstDay) === weekStart;
  const liftingDays = splitDef.day_template.filter((d) => d.day_kind === "training").length;
  const roomThisWeek = isFirstWeek
    ? splitDef.day_template.filter(
        (d, i) => d.day_kind === "training" && addDaysIso(weekStart, i) >= firstDay
      ).length
    : liftingDays;
  const effectiveMinDays = Math.min(
    rigidParams.min_training_days,
    // A week the user arranged sets its own count, for example after swapping a removed day.
    schedule.arranged ? schedule.base.filter((d) => d.day_kind === "training").length : liftingDays,
    schedule.config.days_per_week,
    liftingDays,
    roomThisWeek
  );

  const lowerBackThisWeek = lowerBackHits.filter((h) => h.date >= weekStart);
  const lowerBackCoverage: LowerBackCoverage = {
    covered_this_week: lowerBackThisWeek.length > 0,
    last_hit_date: lowerBackHits.length > 0 ? lowerBackHits[lowerBackHits.length - 1]!.date : null,
    stimulus_movements: [...new Set(lowerBackThisWeek.map((h) => h.name))]
  };

  // Muscle group history across week boundary (last 7 days)
  const userExtraDates = new Set(
    overrides.filter((o) => o.status === "active" && o.kind === "extra_day").map((o) => o.date)
  );
  const muscleGroupHistory = trained.days
    .filter((d) => d.day < currentTrainingDay && d.day >= addDaysIso(currentTrainingDay, -7))
    .map((d) => ({
      day: d.day,
      hard_groups: d.hard_groups,
      light_groups: d.light_groups,
      user_extra_day: userExtraDates.has(d.day)
    }));

  // Coverage so far Monday to yesterday
  const coverageCounts = new Map<CoverageGroup, { primary: number; secondary: number }>();
  for (const g of COVERAGE_GROUPS) coverageCounts.set(g, { primary: 0, secondary: 0 });
  for (const h of muscleGroupHistory) {
    if (h.day >= weekStart && h.day < currentTrainingDay) {
      for (const g of h.hard_groups) coverageCounts.get(g)!.primary += 1;
      for (const g of h.light_groups) coverageCounts.get(g)!.secondary += 1;
    }
  }
  const coverageSoFar = COVERAGE_GROUPS.map((g) => ({
    muscle_group: g,
    worked_as_primary: coverageCounts.get(g)!.primary,
    worked_as_secondary: coverageCounts.get(g)!.secondary
  }));

  // Pain ratings & banned areas
  const painRatings: Array<{ body_area: string; pain_rating: number; rated_at: string }> = [];
  const policy = buildInjuryPolicy(flaggedInjuries);
  for (const inj of flaggedInjuries) {
    const latest = inj.rating_history[inj.rating_history.length - 1];
    if (latest) painRatings.push({ body_area: inj.body_area, pain_rating: latest.pain_rating, rated_at: latest.rated_at });
  }

  // A movement stays flagged until it is next done without pain.
  const latestByKey = new Map<string, (typeof movementHistory)[number]>();
  for (const h of [...movementHistory].sort((a, b) => a.date.localeCompare(b.date) || a.log_id - b.log_id)) {
    if (!h.skipped || h.pain_rating !== null) latestByKey.set(h.movement_key, h);
  }
  const bannedMovementKeys = [...latestByKey.values()]
    .filter((h) => h.date >= historyCutoff && h.pain_rating !== null && h.pain_rating <= PAIN_AVOID_MAX)
    .map((h) => h.movement_key);

  // What the user reported in the last two days, and any deload Grok called this week.
  const userReports = workoutLogs
    .filter(
      (l) =>
        l.state === "completed" &&
        l.date <= currentTrainingDay &&
        l.date >= addDaysIso(currentTrainingDay, -1) &&
        (l.stop_reason === "symptom" || l.stop_reason === "pain")
    )
    .map((l) => ({
      kind: String(l.stop_reason),
      detail: l.notes?.trim() || `Workout stopped early (${l.stop_reason}).`,
      since: l.date
    }));
  const lastRecovery = recoveryCalls
    .filter((c) => c.day < currentTrainingDay && c.day >= weekStart)
    .sort((a, b) => b.day.localeCompare(a.day) || (b.id ?? 0) - (a.id ?? 0))[0];

  // Days away since last completed workout
  const lastLogDate = trainedDates[trainedDates.length - 1] ?? null;
  const daysAway = lastLogDate
    ? Math.max(0, Math.round((Date.parse(currentTrainingDay) - Date.parse(lastLogDate)) / (24 * 60 * 60 * 1000)))
    : 0;

  // Proposals, overrides, pushbacks, advisory flags
  const pendingProposal = proposals.find((p) => p.status === "pending") ?? null;
  const lastDeclinedProposal =
    proposals
      .filter((p) => p.status === "declined")
      .sort((a, b) => (b.decided_at ?? "").localeCompare(a.decided_at ?? ""))[0] ?? null;

  const approved = proposals
    .filter((p) => p.status === "approved" && p.applied_at === null)
    .sort((a, b) => (b.decided_at ?? "").localeCompare(a.decided_at ?? ""))[0];

  // This week only, newest per date. Next week's changes are sent when that week is planned.
  const overridesByDate = new Map(
    overrides
      .filter((o) => o.status === "active" && o.kind !== "moved_day" && mondayOf(o.date) === weekStart)
      .map((o) => [o.date, o])
  );
  const activeOverrides = [...overridesByDate.values()]
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((o) => ({
      override_id: o.id ?? 0,
      kind: o.kind,
      weekday: getWeekdayForIso(o.date),
      date: o.date,
      target_muscle_groups: o.target_muscle_groups,
      note: o.note
    }));

  const unseenFlags = flags
    .filter((f) => f.severity === "advisory" && f.shown_to_grok_at === null)
    .slice(0, 30)
    .map((f) => ({
      flag_id: f.id ?? 0,
      rule: f.rule,
      origin: f.origin,
      subject_date: f.subject_date,
      detail: f.detail,
      user_ack: f.user_ack
    }));

  const weeklyMax = paramVal("weekly_sets_per_muscle_max");
  const setsBetween = (from: string, before: string) => {
    const out: Partial<Record<CoverageGroup, number>> = {};
    for (const d of trained.days) {
      if (d.day < from || d.day >= before) continue;
      for (const g of COVERAGE_GROUPS) if (d.sets_by_group[g]) out[g] = (out[g] ?? 0) + d.sets_by_group[g]!;
    }
    return out;
  };
  const volume = {
    last_week_sets: setsBetween(addDaysIso(weekStart, -7), weekStart),
    this_week_sets: setsBetween(weekStart, currentTrainingDay)
  };
  const weeklySetsRemaining =
    weeklyMax !== null
      ? (Object.fromEntries(
          COVERAGE_GROUPS.map((g) => [g, Math.max(0, weeklyMax - (volume.this_week_sets[g] ?? 0))])
        ) as Record<CoverageGroup, number>)
      : null;

  const userId = `user-${profile.id ?? 1}`;

  const payload: GrokRequestPayload = {
    schema_version: REQUEST_SCHEMA_VERSION,
    request_id: requestId,
    idempotency_key: `${userId}:${currentTrainingDay}:${attemptNo}`,
    generated_for: {
      user_id: userId,
      day: currentTrainingDay,
      weekday,
      timezone: profile.timezone
    },
    system: {
      rulebook: {
        rulebook_version: RULEBOOK_VERSION,
        rules: renderRulebookLines(parameters)
      },
      methodology: {
        methodology_version: METHODOLOGY_VERSION,
        status: "approved",
        content: EIGHT_COACHES
      }
    },
    user: {
      name: profile.name || "Athlete",
      age_years: computeAgeYears(profile.birth_date, now),
      height_in: profile.height_in,
      body_weight_lb: trendsBundle.readings.body?.latest_weight_lb ?? null,
      sex: profile.sex,
      experience: profile.experience,
      injuries: flaggedInjuries.map((inj) => ({
        body_area: inj.body_area,
        severity: inj.severity,
        status: inj.status,
        restrictions: inj.restrictions
      })),
      days_per_week: schedule.config.days_per_week,
      preferred_split: {
        key: splitDef.key,
        label: splitDef.label,
        description: schedule.arranged
          ? weekDays
              .filter(isTraining)
              .map((d) => d.weekday[0]!.toUpperCase() + d.weekday.slice(1) + ": " + d.day_label)
              .join(", ")
          : splitDef.description,
        user_chosen_days: schedule.config.weekday_layout !== null,
        // The same week the app shows, so the template and today_day always agree.
        day_template: weekDays.map((d) => ({
          weekday: d.weekday,
          day_label: d.day_label,
          day_kind: d.day_kind,
          hard_groups: d.hard_groups,
          light_groups: d.light_groups
        }))
      }
    },
    goal: {
      goal_type: normalizedGoal.goal_type,
      priority_order: normalizedGoal.priority_order,
      additional_goals: normalizedGoal.additional_goals,
      aesthetic_preset: normalizedGoal.aesthetic_preset,
      target_muscle_groups: normalizedGoal.target_muscle_groups,
      rest_range_sec: {
        main: restMainMin !== null && restMainMax !== null ? [restMainMin, restMainMax] : null,
        accessory: restAccMin !== null && restAccMax !== null ? [restAccMin, restAccMax] : null
      }
    },
    equipment: equipmentList.map((e) => ({
      name: e.name,
      brand: e.brand ?? null,
      model_number: e.model_number ?? null,
      load_options_lb: e.load_options_lb,
      load_basis: e.load_basis,
      is_cardio: e.is_cardio,
      load_modes: e.load_modes ?? null,
      ...(isBarbell(e) ? barbellFields(e, equipmentList.filter(isPlateSet)) : {}),
      ...(isPlateSet(e) ? { plate_pairs: platePairs(e) } : {})
    })),
    today_target: todayTarget,
    ...(options?.todayTargetOverride === "stretching" ? { stretching_session_requested: true } : {}),
    movement_history_catalog: includedHistory.map((h) => ({
      movement_key: h.movement_key,
      movement_name: h.movement_name,
      date: h.date,
      log_kind: h.log_kind,
      equipment_used: h.equipment_used,
      load_basis: h.load_basis,
      top_load: h.top_load,
      sets: h.sets,
      user_override: h.user_override,
      pain_flag_area: h.pain_flag_area,
      pain_rating: h.pain_rating
    })),
    calibration_results:
      movementHistory.length === 0
        ? calibrationResults.map((c) => ({
            movement_key: c.movement_key,
            movement_name: c.movement_name,
            load: c.load,
            load_basis: c.load_basis,
            reps: c.reps,
            rpe: c.rpe
          }))
        : [],
    recent_logs: recentLogs,
    progression,
    readings: trendsBundle.readings,
    trends_7d: trendsBundle.trends_7d,
    status: {
      user_reports: userReports,
      deload_active: lastRecovery?.deload === true,
      days_away: daysAway
    },
    constraints: {
      rpe_max: paramVal("rpe_max"),
      max_sets_per_exercise: paramVal("max_sets_per_exercise"),
      weekly_sets_remaining: weeklySetsRemaining,
      banned_movement_keys: bannedMovementKeys,
      banned_body_areas: [...policy.avoid],
      modify_body_areas: [...policy.modify],
      weekly_days: {
        min: effectiveMinDays,
        max: paramVal("max_training_days")
      },
      cardio_plan: {
        dedicated_session_min_minutes: rigidParams.min_cardio_minutes,
        warmup_max_minutes: rigidParams.max_warmup_minutes,
        soft_target_sessions_per_week: paramVal("cardio_sessions_per_week"),
        cardio_equipment: equipmentList.filter((e) => e.is_cardio).map((e) => e.name)
      },
      pain_policy: "1-10 feel-good scale: 9-10 clears, 7-8 modify (-15-20% load, RPE<=6, written reason), 1-6 avoid the aggravating movement.",
      pain_ratings: painRatings
    },
    parameters: {
      version: profile.parameters_version,
      rigid: rigidParams,
      soft: softParams
    },
    weekly_plan_context: {
      week_start: weekStart,
      week_dates: WEEKDAYS.map((wd, i) => ({ weekday: wd, date: addDaysIso(weekStart, i) })),
      current_weekly_plan: currentWeekly ? { ...currentWeekly, days: schedule.storedDays } : null,
      previous_week_days_per_week: prevWeekly?.days_per_week ?? null,
      today_day: todayDay,
      week_locked: schedule.locked,
      user_arranged: schedule.arranged,
      user_approved_gaps: schedule.approvedGaps,
      week_days: schedule.base.map(summarizeDay),
      next_week_schedule: scheduleChange,
      training_days_done_this_week: trainingDaysDone,
      training_days_left_this_week: trainingDaysLeft,
      current_split_key: splitDef.key,
      split_started_week: splitStarted,
      volume,
      weeks_on_current_split: weeksOnSplit,
      progress: {
        adherence_pct: adherencePct,
        main_lifts_progressed: progression.filter((p) => p.eligible_for_increase).length,
        significant_progress: progression.filter((p) => p.eligible_for_increase).length >= 2
      }
    },
    muscle_group_history: muscleGroupHistory,
    coverage_so_far: coverageSoFar,
    lower_back_coverage: lowerBackCoverage,
    personal_records: personalRecords,
    user_day_overrides: activeOverrides,
    proposal_context: {
      pending_proposal: pendingProposal,
      last_declined_proposal: lastDeclinedProposal,
      approved_upcoming: approved
        ? {
            days_per_week: approved.proposed_days_per_week,
            split_key: approved.proposed_split_key,
            starts_on: approved.effective_start_date ?? approved.proposed_start_date
          }
        : null
    },
    user_pushback: pushbacks.slice(-20).map((pb) => ({
      target_kind: pb.target_kind,
      action: pb.action,
      note: pb.note
    })),
    advisory_flags: unseenFlags
  };

  return { payload, parameters };
}
