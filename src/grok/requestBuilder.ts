import { FitnessDb } from "../db/client.ts";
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
import { buildWeeklyFixtureSkeleton } from "../plans/fixtures.ts";
import { getSplitDefinition } from "../plans/splits.ts";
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
    /** CL-52: user's chosen training split for their days/week ("adaptive" = Let Grok Decide). */
    preferred_split: {
      key: string;
      label: string;
      description: string;
      day_template: Array<{
        weekday: string;
        day_label: string;
        day_kind: string;
        hard_groups: string[];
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
    training_days_done_this_week: number;
    training_days_left_this_week: number;
    current_split_key: string;
    split_started_week: string;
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

function getWeekdayForIso(isoDate: string): Weekday {
  const [y, m, d] = isoDate.split("-").map(Number);
  const dt = new Date(Date.UTC(y ?? 2026, (m ?? 1) - 1, d ?? 1));
  const idx = (dt.getUTCDay() + 6) % 7; // Mon=0 .. Sun=6
  return WEEKDAYS[idx]!;
}

function getMondayOfWeek(isoDate: string): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  const dt = new Date(Date.UTC(y ?? 2026, (m ?? 1) - 1, d ?? 1));
  const offset = (dt.getUTCDay() + 6) % 7;
  return addDaysIso(isoDate, -offset);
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
    weeklyPlanDays,
    overrides,
    proposals,
    pushbacks,
    flags,
    trendsBundle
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
    db.getAll("weekly_plan_days"),
    db.getAll("user_day_overrides"),
    db.getAll("plan_proposals"),
    db.getAll("user_pushback"),
    db.getAll("validator_flags"),
    computeSevenDayTrendsAndReadings(db, currentTrainingDay, now)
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
    const eligible = p.consecutive_successes >= sessionsAtTop;
    const maxNext = eligible
      ? Math.round(p.last_load * (1 + loadStepPct / 100) * 10) / 10
      : p.last_load;
    return {
      movement_key: p.movement_key,
      last_load: p.last_load,
      consecutive_successes: p.consecutive_successes,
      consecutive_misses: p.consecutive_misses,
      eligible_for_increase: eligible,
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
  const prGroupsByKey = new Map<string, CoverageGroup[]>();
  for (const p of workoutPlans) {
    const planPayload = p.plan_json as { exercises?: Array<{ movement_key?: string; movement_name?: string; primary_groups?: CoverageGroup[] }> } | null;
    for (const ex of planPayload?.exercises ?? []) {
      if (!ex || !Array.isArray(ex.primary_groups) || ex.primary_groups.length === 0) continue;
      const key = ex.movement_key ?? "";
      if (key) prGroupsByKey.set(key, ex.primary_groups);
    }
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
  const weekStart = getMondayOfWeek(currentTrainingDay);
  const weekday = getWeekdayForIso(currentTrainingDay);
  const sortedWeeklyPlans = [...weeklyPlans].sort((a, b) => b.week_start.localeCompare(a.week_start));
  const currentWeekly = sortedWeeklyPlans.find((w) => w.week_start === weekStart) ?? null;
  const prevWeekly = sortedWeeklyPlans.find((w) => w.week_start < weekStart) ?? null;

  const currentWeekDays = currentWeekly
    ? weeklyPlanDays.filter((d) => d.weekly_plan_id === currentWeekly.id)
    : [];
  const todayDayFromPlan = currentWeekDays.find((d) => d.weekday === weekday) ?? null;
  const skeleton = buildWeeklyFixtureSkeleton(
    currentTrainingDay,
    profile.available_days_per_week,
    profile.preferred_split,
    normalizedGoal.target_muscle_groups
  );
  const splitDef = getSplitDefinition(profile.available_days_per_week, profile.preferred_split);
  const todaySkeleton = skeleton.find((d) => d.weekday === weekday) ?? null;

  const todayTarget: TodayTarget | null =
    options?.todayTargetOverride !== undefined
      ? options.todayTargetOverride
      : todaySkeleton?.today_target ?? null;

  const thisWeekCompletedDates = new Set(
    workoutLogs
      .filter((l) => l.state === "completed" && l.date >= weekStart && l.date <= currentTrainingDay)
      .map((l) => l.date)
  );
  const plannedDaysPerWeek = currentWeekly?.days_per_week ?? profile.available_days_per_week ?? 3;
  const trainingDaysDone = thisWeekCompletedDates.size;
  const trainingDaysLeft = Math.max(0, plannedDaysPerWeek - trainingDaysDone);

  const lowerBackThisWeek = lowerBackHits.filter((h) => h.date >= weekStart);
  const lowerBackCoverage: LowerBackCoverage = {
    covered_this_week: lowerBackThisWeek.length > 0,
    last_hit_date: lowerBackHits.length > 0 ? lowerBackHits[lowerBackHits.length - 1]!.date : null,
    stimulus_movements: [...new Set(lowerBackThisWeek.map((h) => h.name))]
  };

  // Muscle group history across week boundary (last 7 days)
  const muscleGroupHistory: Array<{ day: string; hard_groups: CoverageGroup[]; light_groups: CoverageGroup[] }> = [];
  const weekDaysByPlanId = new Map<number, typeof weeklyPlanDays>();
  for (const wd of weeklyPlanDays) {
    const arr = weekDaysByPlanId.get(wd.weekly_plan_id) ?? [];
    arr.push(wd);
    weekDaysByPlanId.set(wd.weekly_plan_id, arr);
  }
  for (const wp of sortedWeeklyPlans.slice(0, 2)) {
    const days = weekDaysByPlanId.get(wp.id!) ?? [];
    for (const d of days) {
      const idx = WEEKDAYS.indexOf(d.weekday as Weekday);
      if (idx < 0) continue;
      const iso = addDaysIso(wp.week_start, idx);
      if (iso < currentTrainingDay && iso >= addDaysIso(currentTrainingDay, -7) && d.day_kind === "training") {
        muscleGroupHistory.push({
          day: iso,
          hard_groups: d.hard_groups,
          light_groups: d.light_groups
        });
      }
    }
  }
  muscleGroupHistory.sort((a, b) => a.day.localeCompare(b.day));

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
  const bannedBodyAreas: string[] = [];
  for (const inj of flaggedInjuries) {
    const latestRating = inj.rating_history[inj.rating_history.length - 1];
    if (latestRating) {
      painRatings.push({
        body_area: inj.body_area,
        pain_rating: latestRating.pain_rating,
        rated_at: latestRating.rated_at
      });
      if (latestRating.pain_rating <= 6) {
        bannedBodyAreas.push(inj.body_area);
      }
    } else if (inj.severity === "severe" || inj.severity === "moderate") {
      bannedBodyAreas.push(inj.body_area);
    }
  }

  // Days away since last completed workout
  const allCompleted = workoutLogs
    .filter((l) => l.state === "completed")
    .sort((a, b) => b.date.localeCompare(a.date));
  const lastLogDate = allCompleted[0]?.date ?? null;
  const daysAway = lastLogDate
    ? Math.max(0, Math.round((Date.parse(currentTrainingDay) - Date.parse(lastLogDate)) / (24 * 60 * 60 * 1000)))
    : 0;

  // Proposals, overrides, pushbacks, advisory flags
  const pendingProposal = proposals.find((p) => p.status === "pending") ?? null;
  const lastDeclinedProposal =
    proposals
      .filter((p) => p.status === "declined")
      .sort((a, b) => (b.decided_at ?? "").localeCompare(a.decided_at ?? ""))[0] ?? null;

  const activeOverrides = overrides
    .filter((o) => o.status === "active" && o.date >= weekStart)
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
  const weeklySetsRemaining =
    weeklyMax !== null
      ? Object.fromEntries(
          COVERAGE_GROUPS.map((g) => [g, Math.max(0, weeklyMax - (coverageCounts.get(g)?.primary ?? 0) * 3)])
        ) as Record<CoverageGroup, number>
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
      days_per_week: profile.available_days_per_week ?? 3,
      preferred_split: {
        key: splitDef.key,
        label: splitDef.label,
        description: splitDef.description,
        day_template: splitDef.day_template.map((d) => ({
          weekday: d.weekday,
          day_label: d.day_label,
          day_kind: d.day_kind,
          hard_groups: [...d.hard_groups]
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
      load_modes: e.load_modes ?? null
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
      user_reports: [],
      deload_active: false,
      days_away: daysAway
    },
    constraints: {
      rpe_max: paramVal("rpe_max"),
      max_sets_per_exercise: paramVal("max_sets_per_exercise"),
      weekly_sets_remaining: weeklySetsRemaining,
      banned_movement_keys: [],
      banned_body_areas: bannedBodyAreas,
      weekly_days: {
        min: rigidParams.min_training_days,
        max: paramVal("max_training_days")
      },
      cardio_plan: {
        dedicated_session_min_minutes: rigidParams.min_cardio_minutes,
        warmup_max_minutes: rigidParams.max_warmup_minutes,
        soft_target_sessions_per_week: paramVal("cardio_sessions_per_week"),
        cardio_equipment: equipmentList.filter((e) => e.is_cardio).map((e) => e.name)
      },
      pain_policy: "1-10 feel-good scale: 9-10 clears, 7-8 modify (-15-20% load, RPE<=6, written reason), 1-6 avoid by default or flagged modification with reason.",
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
      current_weekly_plan: currentWeekly,
      previous_week_days_per_week: prevWeekly?.days_per_week ?? null,
      today_day: todayDayFromPlan ?? todaySkeleton,
      training_days_done_this_week: trainingDaysDone,
      training_days_left_this_week: trainingDaysLeft,
      current_split_key: splitDef.key,
      split_started_week: currentWeekly?.week_start ?? weekStart,
      weeks_on_current_split: Math.max(1, sortedWeeklyPlans.length),
      progress: {
        adherence_pct: Math.min(100, Math.round((trainingDaysDone / Math.max(1, plannedDaysPerWeek)) * 100)),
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
      last_declined_proposal: lastDeclinedProposal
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
