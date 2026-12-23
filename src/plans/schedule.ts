import { addDaysIso } from "../db/dates.ts";
import type { FitnessDb } from "../db/client.ts";
import {
  COVERAGE_GROUPS,
  isEnumValue,
  type CoverageGroup,
  type DayKind,
  type FallbackSlot,
  type TodayTarget
} from "../db/enums.ts";
import type {
  ApprovedGap,
  ProfileRecord,
  UserDayOverrideRecord,
  WeeklyPlanDayRecord,
  WeeklyPlanRecord,
  WeekScheduleConfig
} from "../db/schema.ts";
import {
  CORE_MOBILITY_ENTRY,
  HARD_GAP_DAYS,
  PPL_SESSIONS,
  REST_ENTRY,
  WEEKDAYS,
  fullDaysBetweenWeekdays,
  getSkeletonTemplateForSplit,
  getSplitDefinition,
  layoutProblem,
  normalizeSplitDayCount,
  resolvePreferredSplit,
  type SplitDayEntry
} from "./splits.ts";
import type { WeeklySkeletonDay } from "./types.ts";

/**
 * The one source for "what is each day of this week". Order of precedence:
 *   1. extra and removed days the user added
 *   2. sessions the user dragged to another day in the Home calendar
 *   3. the week Grok already generated, which stays locked until next Monday
 *   4. the split, day placement, and target muscles in Profile & Goals
 */

export function mondayOf(dateIso: string): string {
  const dow = new Date(dateIso + "T12:00:00Z").getUTCDay();
  return addDaysIso(dateIso, dow === 0 ? -6 : 1 - dow);
}

export function buildWeeklyFixtureSkeleton(
  trainingDay: string,
  availableDaysPerWeek?: number | null,
  preferredSplit?: string | null,
  targetMuscleGroups?: readonly CoverageGroup[] | null,
  layout?: readonly string[] | null
): WeeklySkeletonDay[] {
  const monday = mondayOf(trainingDay);
  const template = getSkeletonTemplateForSplit(availableDaysPerWeek, preferredSplit, {
    targets: targetMuscleGroups,
    layout
  });
  return applyTargetMuscleFocus(
    template.map((entry, idx) => ({ ...entry, date: addDaysIso(monday, idx) })),
    targetMuscleGroups
  );
}

/**
 * CL-54: each target group gets 2 hard sessions a week, at least 2 full days apart around the
 * whole week, and no group is ever hard more than twice.
 */
export function applyTargetMuscleFocus(
  skeleton: WeeklySkeletonDay[],
  targetMuscleGroups?: readonly CoverageGroup[] | null
): WeeklySkeletonDay[] {
  const out = skeleton.map((d) => ({ ...d, hard_groups: [...d.hard_groups] }));
  const training = out.map((d, i) => (d.day_kind === "training" ? i : -1)).filter((i) => i >= 0);
  const hardIdx = (g: CoverageGroup) => training.filter((i) => out[i]!.hard_groups.includes(g));

  for (const g of new Set(targetMuscleGroups ?? [])) {
    // Lifting days come first so a Core & Mobility day only picks up lifting when nothing else fits.
    const order = [...training].sort(
      (a, b) => Number(out[a]!.today_target === "core") - Number(out[b]!.today_target === "core") || a - b
    );
    while (hardIdx(g).length < 2) {
      const spot = order.find(
        (i) =>
          !out[i]!.hard_groups.includes(g) &&
          hardIdx(g).every((k) => fullDaysBetweenWeekdays(k, i) >= HARD_GAP_DAYS)
      );
      if (spot === undefined) break;
      const day = out[spot]!;
      day.hard_groups.push(g);
      if (day.light_groups) day.light_groups = day.light_groups.filter((x) => x !== g);
    }
  }
  for (const g of COVERAGE_GROUPS) {
    for (const i of hardIdx(g).slice(2)) {
      out[i]!.hard_groups = out[i]!.hard_groups.filter((x) => x !== g);
    }
  }
  return out;
}

/** Target groups this week cannot train hard twice, given where the sessions fall. */
export function targetsBelowTwice(
  skeleton: readonly WeeklySkeletonDay[],
  targets: readonly CoverageGroup[]
): CoverageGroup[] {
  return targets.filter(
    (g) => skeleton.filter((d) => d.day_kind === "training" && d.hard_groups.includes(g)).length < 2
  );
}

/** CL-54: target muscle groups from the active goal record. */
export async function activeTargetMuscles(db: FitnessDb): Promise<CoverageGroup[]> {
  const goals = await db.getAll("goals");
  const active = goals.find((g) => g.active && g.is_primary) ?? goals.find((g) => g.active) ?? goals[0];
  return active?.target_muscle_groups ?? [];
}

export function scheduleConfigFromProfile(
  profile: ProfileRecord | undefined,
  targets: readonly CoverageGroup[]
): WeekScheduleConfig {
  const days = normalizeSplitDayCount(profile?.available_days_per_week);
  const layout = profile?.weekday_layout ?? null;
  return {
    days_per_week: days,
    preferred_split: resolvePreferredSplit(days, profile?.preferred_split),
    weekday_layout: layout && layoutProblem(days, layout) === null ? [...layout] : null,
    target_muscle_groups: [...targets]
  };
}

export function targetAndSlotFor(
  hard: readonly CoverageGroup[],
  label: string,
  legFocused = false
): { today_target: TodayTarget | null; fallback_slot: FallbackSlot } {
  const has = (...gs: CoverageGroup[]) => gs.some((g) => hard.includes(g));
  const upper = has("chest", "shoulders", "triceps");
  const pull = has("upper_back_lats", "biceps");
  const legs = legFocused || has("quads", "hamstrings", "glutes", "calves");
  // The day's own name decides first: a target muscle added to Push does not make it a leg day.
  if (/full\s*body/i.test(label)) {
    return { today_target: null, fallback_slot: /lower/i.test(label) ? "lower" : /upper/i.test(label) ? "upper" : "full body" };
  }
  if (/\bpush\b/i.test(label)) return { today_target: "push", fallback_slot: "push" };
  if (/\bpull\b/i.test(label)) return { today_target: "pull", fallback_slot: "pull" };
  if (/\blegs?\b/i.test(label)) return { today_target: "legs", fallback_slot: "legs" };
  if (/\bcore\b/i.test(label)) return { today_target: "core", fallback_slot: "full body" };
  if (/\bupper\b/i.test(label)) return { today_target: null, fallback_slot: "upper" };
  if (/\blower\b/i.test(label)) return { today_target: "legs", fallback_slot: "lower" };
  if (legs && (upper || pull)) return { today_target: null, fallback_slot: "full body" };
  if (legs) return { today_target: "legs", fallback_slot: "legs" };
  if (upper && pull) return { today_target: null, fallback_slot: "upper" };
  if (upper) return { today_target: "push", fallback_slot: "push" };
  if (pull) return { today_target: "pull", fallback_slot: "pull" };
  if (has("core")) return { today_target: "core", fallback_slot: "full body" };
  return { today_target: null, fallback_slot: "full body" };
}

function restDay(date: string, weekday: WeeklySkeletonDay["weekday"]): WeeklySkeletonDay {
  return { ...REST_ENTRY, hard_groups: [], light_groups: [], date, weekday };
}

/** The session a user-added day should train: the PPL day with the most recovery, else core. */
function pickExtraSession(week: readonly WeeklySkeletonDay[], at: number): SplitDayEntry {
  let best: SplitDayEntry | null = null;
  let bestGap = HARD_GAP_DAYS - 1;
  for (const s of PPL_SESSIONS) {
    const same = week.flatMap((d, i) =>
      i !== at && d.day_kind === "training" && d.hard_groups.some((g) => s.hard_groups.includes(g)) ? [i] : []
    );
    if (s.hard_groups.some((g) => week.filter((d) => d.hard_groups.includes(g)).length >= 2)) continue;
    const gap = same.length === 0 ? 7 : Math.min(...same.map((i) => fullDaysBetweenWeekdays(i, at)));
    if (gap > bestGap) {
      best = s;
      bestGap = gap;
    }
  }
  return best ?? CORE_MOBILITY_ENTRY;
}

export function applyDayOverrides(
  week: readonly WeeklySkeletonDay[],
  overrides: readonly Pick<UserDayOverrideRecord, "kind" | "date" | "target_muscle_groups" | "status">[]
): WeeklySkeletonDay[] {
  const out = week.map((d) => ({ ...d }));
  // The newest override for a date is the one that counts.
  const byDate = new Map(
    overrides.filter((o) => o.status === "active" && o.kind !== "moved_day").map((o) => [o.date, o])
  );
  out.forEach((d, i) => {
    if (byDate.get(d.date)?.kind === "remove_day") {
      out[i] = { ...restDay(d.date, d.weekday), user_removed_day: true };
    }
  });
  out.forEach((d, i) => {
    const o = byDate.get(d.date);
    if (o?.kind !== "extra_day") return;
    const targets = o.target_muscle_groups.filter((g): g is CoverageGroup => isEnumValue(COVERAGE_GROUPS, g));
    if (d.day_kind === "training") {
      out[i] = { ...d, hard_groups: [...new Set([...d.hard_groups, ...targets])], user_extra_day: true };
      return;
    }
    if (targets.length > 0) {
      out[i] = {
        date: d.date,
        weekday: d.weekday,
        day_label: "Extra Day",
        day_kind: "training",
        ...targetAndSlotFor(targets, ""),
        hard_groups: targets,
        light_groups: [],
        user_extra_day: true
      };
      return;
    }
    const s = pickExtraSession(out, i);
    out[i] = {
      ...s,
      hard_groups: [...s.hard_groups],
      light_groups: [...s.light_groups],
      date: d.date,
      weekday: d.weekday,
      user_extra_day: true
    };
  });
  return out;
}

/** Puts dragged sessions on the days the user chose. Each record holds the whole day, so order never matters. */
export function applyMovedDays(
  week: readonly WeeklySkeletonDay[],
  moves: readonly UserDayOverrideRecord[]
): WeeklySkeletonDay[] {
  const byDate = new Map(moves.map((m) => [m.date, m]));
  return week.map((d) => {
    const move = byDate.get(d.date);
    if (!move) return d;
    if (!move.session) return restDay(d.date, d.weekday);
    const { plan_details: _details, ...session } = move.session;
    return {
      ...session,
      hard_groups: [...session.hard_groups],
      light_groups: [...session.light_groups],
      date: d.date,
      weekday: d.weekday
    };
  });
}

/** The stored Grok week with dragged sessions in their new places. */
function moveStoredDays(
  storedDays: readonly WeeklyPlanDayRecord[],
  weekStart: string,
  moves: readonly UserDayOverrideRecord[]
): WeeklyPlanDayRecord[] {
  const byDate = new Map(moves.map((m) => [m.date, m]));
  return storedDays.map((d) => {
    const move = byDate.get(addDaysIso(weekStart, (WEEKDAYS as string[]).indexOf(d.weekday)));
    if (!move) return d;
    const s = move.session;
    return {
      ...d,
      day_label: s?.day_label ?? REST_ENTRY.day_label,
      day_kind: s?.day_kind ?? "rest",
      hard_groups: s?.hard_groups ?? [],
      light_groups: s?.light_groups ?? [],
      leg_focused: s?.plan_details?.leg_focused ?? s?.today_target === "legs",
      core_addon: s?.plan_details?.core_addon ?? "none",
      core_movement: s?.plan_details?.core_movement ?? null,
      warmup: s?.plan_details?.warmup ?? null,
      cardio: s?.plan_details?.cardio ?? null,
      user_extra_day: false,
      user_removed_day: false
    };
  });
}

export interface WeekSchedule {
  week_start: string;
  /** Monday to Sunday with overrides applied. */
  days: WeeklySkeletonDay[];
  /** The same week before extra and removed days, with dragged sessions where the user put them. */
  base: WeeklySkeletonDay[];
  /** True once Grok generated this week or the user arranged it. Only the user can change its order then. */
  locked: boolean;
  /** True when the user dragged a session this week. */
  arranged: boolean;
  /** Muscle spacing the user confirmed with Move Anyway, for this week and the one before. */
  approvedGaps: ApprovedGap[];
  config: WeekScheduleConfig;
  stored: WeeklyPlanRecord | null;
  storedDays: WeeklyPlanDayRecord[];
}

function fromStoredDay(d: WeeklyPlanDayRecord, date: string): WeeklySkeletonDay {
  const rest = d.day_kind === "rest";
  return {
    weekday: d.weekday as WeeklySkeletonDay["weekday"],
    date,
    day_label: d.day_label,
    day_kind: d.day_kind as DayKind,
    ...(rest
      ? { today_target: "stretching" as const, fallback_slot: "full body" as const }
      : targetAndSlotFor(d.hard_groups, d.day_label, d.leg_focused)),
    hard_groups: rest ? [] : [...d.hard_groups],
    light_groups: rest ? [] : [...d.light_groups]
  };
}

export async function findStoredWeek(
  db: FitnessDb,
  weekStart: string
): Promise<{ week: WeeklyPlanRecord; days: WeeklyPlanDayRecord[] } | null> {
  const week = (await db.getAll("weekly_plans")).find((w) => w.week_start === weekStart);
  if (!week || week.id === undefined) return null;
  const days = (await db.getAll("weekly_plan_days")).filter((d) => d.weekly_plan_id === week.id);
  return WEEKDAYS.every((wd) => days.some((d) => d.weekday === wd)) ? { week, days } : null;
}

export async function loadWeekSchedule(db: FitnessDb, day: string): Promise<WeekSchedule> {
  const weekStart = mondayOf(day);
  const [profiles, targets, overrides, found] = await Promise.all([
    db.getAll("profile"),
    activeTargetMuscles(db),
    db.getAll("user_day_overrides"),
    findStoredWeek(db, weekStart)
  ]);
  const allMoves = overrides.filter((o) => o.status === "active" && o.kind === "moved_day");
  const moves = allMoves.filter((o) => mondayOf(o.date) === weekStart);
  const lastWeek = addDaysIso(weekStart, -7);
  const config =
    found?.week.schedule ??
    moves.find((m) => m.schedule)?.schedule ??
    scheduleConfigFromProfile(profiles[0], targets);
  const template = buildWeeklyFixtureSkeleton(
    day,
    config.days_per_week,
    config.preferred_split,
    config.target_muscle_groups,
    config.weekday_layout
  );
  const inWeek = overrides.filter((o) => o.status === "active" && mondayOf(o.date) === weekStart);
  const planned = found
    ? template.map((t) => {
        const d = found.days.find((x) => x.weekday === t.weekday)!;
        // A day the user added or removed returns to its own plan once that change is cancelled.
        if (d.user_removed_day) return t;
        if (d.user_extra_day) return t.day_kind === "training" ? restDay(t.date, t.weekday) : t;
        return fromStoredDay(d, t.date);
      })
    : template;
  const base = applyMovedDays(planned, moves);
  return {
    week_start: weekStart,
    base,
    days: applyDayOverrides(base, inWeek),
    locked: found !== null || moves.length > 0,
    arranged: moves.length > 0,
    approvedGaps: allMoves
      .filter((m) => mondayOf(m.date) === weekStart || mondayOf(m.date) === lastWeek)
      .flatMap((m) => m.approved_gaps ?? []),
    config,
    stored: found?.week ?? null,
    storedDays: moveStoredDays(found?.days ?? [], weekStart, moves)
  };
}

export async function isWeekLocked(db: FitnessDb, day: string): Promise<boolean> {
  const weekStart = mondayOf(day);
  if ((await findStoredWeek(db, weekStart)) !== null) return true;
  return (await db.getAll("user_day_overrides")).some(
    (o) => o.status === "active" && o.kind === "moved_day" && mondayOf(o.date) === weekStart
  );
}

/** The date a Profile & Goals schedule change takes effect: today, or next Monday when the week is locked. */
export async function pendingScheduleChange(
  db: FitnessDb,
  day: string
): Promise<{ starts_on: string; description: string; label: string } | null> {
  const schedule = await loadWeekSchedule(db, day);
  if (!schedule.locked) return null;
  const profile = (await db.getAll("profile"))[0];
  const next = scheduleConfigFromProfile(profile, await activeTargetMuscles(db));
  const describe = (c: WeekScheduleConfig) =>
    getSplitDefinition(c.days_per_week, c.preferred_split, {
      targets: c.target_muscle_groups,
      layout: c.weekday_layout
    });
  const now = describe(schedule.config);
  const later = describe(next);
  const sameTargets =
    [...schedule.config.target_muscle_groups].sort().join() === [...next.target_muscle_groups].sort().join();
  if (now.key === later.key && now.description === later.description && sameTargets) return null;
  return { starts_on: addDaysIso(schedule.week_start, 7), description: later.description, label: later.label };
}
