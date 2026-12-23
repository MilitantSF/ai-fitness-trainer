import { addDaysIso } from "../db/dates.ts";
import type { FitnessDb } from "../db/client.ts";
import { COVERAGE_GROUPS, type CoverageGroup } from "../db/enums.ts";
import type {
  ApprovedGap,
  MovedDaySession,
  UserDayOverrideRecord,
  WeeklyPlanDayRecord
} from "../db/schema.ts";
import { getEffectiveParameters } from "../parameters/engine.ts";
import { loadWeekSchedule, targetAndSlotFor } from "./schedule.ts";
import { HARD_GAP_DAYS } from "./splits.ts";
import { loadTrainingHistory } from "./trainingHistory.ts";
import type { WeeklySkeletonDay } from "./types.ts";

/** Dragging sessions between days in the Home calendar, and the spacing rules that color each drop. */

const MAX_HARD_PER_WEEK = 2;

export type DayLock = "past" | "completed" | "started";

export interface MoveCheck {
  /** True when the drop keeps the rest gap and the weekly cap. */
  recommended: boolean;
  gaps: ApprovedGap[];
  /** Muscles that would be trained hard more than twice this week. */
  overCap: CoverageGroup[];
}

export interface WeekBoardDay {
  day: WeeklySkeletonDay;
  lock: DayLock | null;
}

export interface WeekBoard {
  today: string;
  minGap: number;
  days: WeekBoardDay[];
  /** checks[from][to] for every session that can move. */
  checks: Record<string, Record<string, MoveCheck>>;
}

interface HardDay {
  date: string;
  groups: readonly CoverageGroup[];
}

export interface MoveContext {
  today: string;
  minGap: number;
  /** What was really trained, from completed workouts. */
  trained: readonly HardDay[];
  /** Days that no longer count as planned: past or completed. */
  closedDates: ReadonlySet<string>;
  /** Next week as planned, for the Sunday to Monday wrap. */
  nextWeek: readonly WeeklySkeletonDay[];
}

export function fullDaysBetween(a: string, b: string): number {
  return Math.round(Math.abs(Date.parse(b) - Date.parse(a)) / 86_400_000) - 1;
}

/** Trades the sessions of two days. A rest day trades like any other, so the origin becomes rest. */
export function swapDays(week: readonly WeeklySkeletonDay[], from: string, to: string): WeeklySkeletonDay[] {
  const a = week.find((d) => d.date === from);
  const b = week.find((d) => d.date === to);
  if (!a || !b) return [...week];
  return week.map((d) => {
    const source = d === a ? b : d === b ? a : null;
    return source ? { ...source, date: d.date, weekday: d.weekday } : d;
  });
}

const plannedHard = (days: readonly WeeklySkeletonDay[]): HardDay[] =>
  days.filter((d) => d.day_kind === "training").map((d) => ({ date: d.date, groups: d.hard_groups }));

/** Checks one drop against finished workouts, the rest of this week, and the start of next week. */
export function checkMove(
  week: readonly WeeklySkeletonDay[],
  from: string,
  to: string,
  ctx: MoveContext
): MoveCheck {
  const after = swapDays(week, from, to);
  const open = plannedHard(after.filter((d) => !ctx.closedDates.has(d.date)));
  const all = [...ctx.trained, ...open, ...plannedHard(ctx.nextWeek)];
  const moved = new Set([from, to]);
  const weekStart = week[0]!.date;
  const weekEnd = week[week.length - 1]!.date;
  const gaps: ApprovedGap[] = [];
  const overCap: CoverageGroup[] = [];
  for (const g of COVERAGE_GROUPS) {
    const dates = [...new Set(all.filter((d) => d.groups.includes(g)).map((d) => d.date))].sort();
    dates.forEach((a, i) => {
      for (const b of dates.slice(i + 1)) {
        if ((moved.has(a) || moved.has(b)) && fullDaysBetween(a, b) < ctx.minGap) {
          gaps.push({ muscle_group: g, dates: [a, b] });
        }
      }
    });
    const thisWeek = dates.filter((d) => d >= weekStart && d <= weekEnd);
    if (thisWeek.length > MAX_HARD_PER_WEEK && thisWeek.some((d) => moved.has(d))) overCap.push(g);
  }
  return { recommended: gaps.length === 0 && overCap.length === 0, gaps, overCap };
}

export async function loadWeekBoard(db: FitnessDb, today: string): Promise<WeekBoard> {
  const [schedule, next, history, logs, plans, parameters] = await Promise.all([
    loadWeekSchedule(db, today),
    loadWeekSchedule(db, addDaysIso(today, 7)),
    loadTrainingHistory(db),
    db.getAll("workout_logs"),
    db.getByIndex("workout_plans", "date", today),
    getEffectiveParameters(db)
  ]);
  const trainedDates = new Set(history.sessions.map((s) => s.date));
  const inProgress = logs.some((l) => l.state === "in_progress") || plans.some((p) => p.state === "started");
  const finishedToday =
    logs.some((l) => l.state === "completed" && l.date === today) || plans.some((p) => p.state === "completed");
  const lockOf = (date: string): DayLock | null => {
    if (trainedDates.has(date)) return "completed";
    if (date < today) return "past";
    if (date > today) return null;
    return inProgress ? "started" : finishedToday ? "completed" : null;
  };
  const days = schedule.days.map((day) => ({ day, lock: lockOf(day.date) }));
  const minGap =
    parameters.find((p) => p.definition.key === "min_gap_days_same_muscle")?.value ?? HARD_GAP_DAYS;
  const ctx: MoveContext = {
    today,
    minGap,
    trained: history.days.map((d) => ({ date: d.day, groups: d.hard_groups })),
    closedDates: new Set(days.filter((d) => d.lock === "past" || d.lock === "completed").map((d) => d.day.date)),
    nextWeek: next.days
  };
  const openDays = days.filter((d) => d.lock === null);
  const checks: WeekBoard["checks"] = {};
  for (const { day } of openDays) {
    if (day.day_kind === "rest") continue;
    checks[day.date] = Object.fromEntries(
      openDays
        .filter((t) => t.day.date !== day.date)
        .map((t) => [t.day.date, checkMove(schedule.days, day.date, t.day.date, ctx)])
    );
  }
  return { today, minGap, days, checks };
}

export interface MoveResult {
  /** False when the drop needs the user's confirmation first. Nothing was saved. */
  saved: boolean;
  check: MoveCheck;
  /** The day that now holds the dragged session, and what the origin day holds. */
  moved: WeeklySkeletonDay;
  origin: WeeklySkeletonDay;
  /** Today's new session when this move changed today, otherwise null. */
  today: WeeklySkeletonDay | null;
}

function toSession(d: WeeklySkeletonDay, stored: WeeklyPlanDayRecord | undefined): MovedDaySession | null {
  if (d.day_kind === "rest") return null;
  const matches = stored && stored.day_kind === d.day_kind && stored.day_label === d.day_label;
  return {
    day_label: d.day_label,
    day_kind: d.day_kind,
    today_target: d.today_target,
    fallback_slot: d.fallback_slot,
    hard_groups: [...d.hard_groups],
    light_groups: [...(d.light_groups ?? [])],
    ...(d.short_label ? { short_label: d.short_label } : {}),
    ...(d.addon ? { addon: d.addon } : {}),
    ...(matches
      ? {
          plan_details: {
            leg_focused: stored.leg_focused,
            core_addon: stored.core_addon,
            core_movement: stored.core_movement,
            warmup: stored.warmup,
            cardio: stored.cardio
          }
        }
      : {})
  };
}

/**
 * Saves a drag. Both dates get a full record of what they now hold, and any plan not yet started
 * for those dates is dropped so it is built again. No network call happens here.
 */
export async function moveWorkoutDay(
  db: FitnessDb,
  input: { from: string; to: string; approved?: boolean }
): Promise<MoveResult> {
  const { from, to } = input;
  const today = (await db.getAll("profile"))[0]!.current_training_day;
  const board = await loadWeekBoard(db, today);
  const check = board.checks[from]?.[to];
  if (!check) throw new Error("That day is locked, so this workout can't move there.");
  const schedule = await loadWeekSchedule(db, today);
  const after = swapDays(schedule.days, from, to);
  const dayAt = (week: readonly WeeklySkeletonDay[], date: string) => week.find((d) => d.date === date)!;
  const result: MoveResult = {
    saved: false,
    check,
    moved: dayAt(after, to),
    origin: dayAt(after, from),
    today: from === today || to === today ? dayAt(after, today) : null
  };
  if (!check.recommended && !input.approved) return result;

  const storedOn = (date: string) =>
    schedule.storedDays.find((d) => d.weekday === dayAt(schedule.days, date).weekday);
  const dates = [from, to];
  const record = (date: string, source: string): UserDayOverrideRecord => ({
    kind: "moved_day",
    date,
    target_muscle_groups: [],
    note: null,
    status: "active",
    session: toSession(dayAt(after, date), storedOn(source)),
    // Kept on the drop day only; the pair itself says which dates it covers.
    approved_gaps: date === to ? check.gaps : [],
    schedule: schedule.config
  });
  const records = [record(from, to), record(to, from)];
  const [overrides, plans] = await Promise.all([db.getAll("user_day_overrides"), db.getAll("workout_plans")]);

  await db.runTransaction(["user_day_overrides", "workout_plans"], "readwrite", async (tx) => {
    const store = tx.objectStore("user_day_overrides");
    for (const o of overrides) {
      if (o.status !== "active") continue;
      if (dates.includes(o.date)) {
        store.put({ ...o, status: "cancelled" });
      } else if (o.approved_gaps?.some((g) => g.dates.some((d) => dates.includes(d)))) {
        // An approval covers the sessions it was given for, not whatever lands there next.
        store.put({ ...o, approved_gaps: o.approved_gaps.filter((g) => !g.dates.some((d) => dates.includes(d))) });
      }
    }
    for (const r of records) store.add(r);
    for (const p of plans) {
      if (dates.includes(p.date) && (p.state === "validated" || p.state === "fallback")) {
        tx.objectStore("workout_plans").put({ ...p, state: "skipped" });
      }
    }
  });
  return { ...result, saved: true };
}

/** After Grok plans the week, dragged days take the details it filled in, like every other day. */
export async function refreshMovedDays(
  db: FitnessDb,
  planned: ReadonlyMap<string, Omit<WeeklyPlanDayRecord, "id" | "weekly_plan_id">>
): Promise<void> {
  const active = (await db.getAll("user_day_overrides")).filter((o) => o.status === "active");
  const changedByHand = new Set(active.filter((o) => o.kind !== "moved_day").map((o) => o.date));
  for (const o of active) {
    const d = planned.get(o.date);
    if (o.kind !== "moved_day" || !d || changedByHand.has(o.date)) continue;
    const session: MovedDaySession | null =
      d.day_kind === "rest"
        ? null
        : {
            day_label: d.day_label,
            day_kind: d.day_kind,
            ...targetAndSlotFor(d.hard_groups, d.day_label, d.leg_focused),
            hard_groups: d.hard_groups,
            light_groups: d.light_groups,
            plan_details: {
              leg_focused: d.leg_focused,
              core_addon: d.core_addon,
              core_movement: d.core_movement,
              warmup: d.warmup,
              cardio: d.cardio
            }
          };
    await db.put("user_day_overrides", { ...o, session });
  }
}
