import { recordBetaSessionEvent } from "../beta/sessionEvents.ts";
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
import { loadWeekSchedule, targetAndSlotFor, type WeekSchedule } from "./schedule.ts";
import { HARD_GAP_DAYS } from "./splits.ts";
import { loadTrainingHistory } from "./trainingHistory.ts";
import type { WeeklySkeletonDay } from "./types.ts";

/** Dragging sessions between days in the Home calendar, and the spacing rules that color each drop. */

const MAX_HARD_PER_WEEK = 2;
const WEEK_CHANGED = "Your week changed, so those moves were not saved. Please make them again.";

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
  /** A past scheduled workout that was not completed: it can still move forward onto an open rest day. */
  missed?: boolean;
}

export interface WeekBoard {
  today: string;
  minGap: number;
  days: WeekBoardDay[];
  /** checks[from][to] for every session that can move. */
  checks: Record<string, Record<string, MoveCheck>>;
  /** Dates that staged moves changed. Empty when the view matches what is saved. */
  changed: string[];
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

interface OpenedWeek {
  schedule: WeekSchedule;
  ctx: MoveContext;
  locks: ReadonlyMap<string, DayLock | null>;
  /** Past workout days that were never finished and have no workout still open. */
  missed: ReadonlySet<string>;
}

async function openWeek(db: FitnessDb, today: string): Promise<OpenedWeek> {
  const [schedule, next, history, logs, plans, parameters, profiles] = await Promise.all([
    loadWeekSchedule(db, today),
    loadWeekSchedule(db, addDaysIso(today, 7)),
    loadTrainingHistory(db),
    db.getAll("workout_logs"),
    db.getByIndex("workout_plans", "date", today),
    getEffectiveParameters(db),
    db.getAll("profile")
  ]);
  // Days before onboarding was finished had no plan yet, so they are never missed workouts.
  const planStart = profiles[0]?.onboarding_completed_at?.slice(0, 10) ?? null;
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
  const locks = new Map(schedule.days.map((d) => [d.date, lockOf(d.date)]));
  // A workout left open from an earlier day is still under way, so it is not a missed workout.
  const stillOpen = new Set(logs.filter((l) => l.state === "in_progress").map((l) => l.date));
  const missed = new Set(
    schedule.days
      .filter((d) => locks.get(d.date) === "past" && d.day_kind !== "rest" && !stillOpen.has(d.date))
      .filter((d) => planStart === null || d.date >= planStart)
      .map((d) => d.date)
  );
  const ctx: MoveContext = {
    today,
    minGap: parameters.find((p) => p.definition.key === "min_gap_days_same_muscle")?.value ?? HARD_GAP_DAYS,
    trained: history.days.map((d) => ({ date: d.day, groups: d.hard_groups })),
    closedDates: new Set([...locks].filter(([, lock]) => lock === "past" || lock === "completed").map(([date]) => date)),
    nextWeek: next.days
  };
  return { schedule, ctx, locks, missed };
}

/**
 * Whether the session now on "from" may be picked up, and whether "to" may take it.
 * A missed past workout can move, but only onto an open rest day from today on, so no workout is ever pushed into the past.
 */
function moveAllowed(
  days: readonly WeeklySkeletonDay[],
  { locks, missed }: Pick<OpenedWeek, "locks" | "missed">,
  from: string,
  to: string
): boolean {
  const session = days.find((d) => d.date === from);
  const target = days.find((d) => d.date === to);
  if (from === to || !session || !target || session.day_kind === "rest" || locks.get(to) !== null) return false;
  if (locks.get(from) === null) return true;
  return missed.has(from) && target.day_kind === "rest";
}

/** A move made in the open week view and not saved yet. */
export interface StagedMove {
  from: string;
  to: string;
  /** The user confirmed the spacing warning for this drop. */
  approved?: boolean;
}

interface Replay {
  days: WeeklySkeletonDay[];
  /** Which saved date each date's session came from. */
  sources: ReadonlyMap<string, string>;
  /** Dates that hold a different session than the saved week. */
  changed: string[];
  /** Approved warnings still in force, each with the day it was dropped on. */
  approvals: Array<{ dropDate: string; gap: ApprovedGap }>;
  lastCheck: MoveCheck;
  /** True when a drop needs the user's confirmation first. The replay stops there. */
  needsApproval: boolean;
}

/** Applies moves in order, checking each one against the week the earlier moves left behind. */
function replayMoves(opened: OpenedWeek, moves: readonly StagedMove[]): Replay {
  const { schedule, ctx } = opened;
  let days = [...schedule.days];
  const sources = new Map(days.map((d) => [d.date, d.date]));
  let approvals: Replay["approvals"] = [];
  let lastCheck: MoveCheck = { recommended: true, gaps: [], overCap: [] };
  let needsApproval = false;
  for (const { from, to, approved } of moves) {
    if (!moveAllowed(days, opened, from, to)) {
      throw new Error("That day is locked, so this workout can't move there.");
    }
    lastCheck = checkMove(days, from, to, ctx);
    days = swapDays(days, from, to);
    const a = sources.get(from)!;
    sources.set(from, sources.get(to)!).set(to, a);
    if (!lastCheck.recommended && !approved) {
      needsApproval = true;
      break;
    }
    // An approval covers the sessions it was given for, not whatever lands there next.
    approvals = approvals.filter(({ gap }) => !gap.dates.some((d) => d === from || d === to));
    approvals.push(...lastCheck.gaps.map((gap) => ({ dropDate: to, gap })));
  }
  const wasRest = new Set(schedule.days.filter((d) => d.day_kind === "rest").map((d) => d.date));
  // One rest day standing in for another changes nothing.
  const changed = days
    .filter((d) => sources.get(d.date) !== d.date && !(d.day_kind === "rest" && wasRest.has(d.date)))
    .map((d) => d.date);
  return { days, sources, changed, approvals, lastCheck, needsApproval };
}

/** The week to show and move days in. `staged` moves are applied on top of what is saved. */
export async function loadWeekBoard(
  db: FitnessDb,
  today: string,
  staged: readonly StagedMove[] = []
): Promise<WeekBoard> {
  const opened = await openWeek(db, today);
  const { days: week, changed, needsApproval } = replayMoves(opened, staged);
  if (needsApproval) throw new Error(WEEK_CHANGED);
  const days = week.map((day) => ({
    day,
    lock: opened.locks.get(day.date) ?? null,
    // Once a staged move carries the missed workout away, its old day is an ordinary past rest day.
    missed: opened.missed.has(day.date) && day.day_kind !== "rest"
  }));
  const checks: WeekBoard["checks"] = {};
  for (const { day, lock, missed } of days) {
    if (day.day_kind === "rest" || !(lock === null || missed)) continue;
    checks[day.date] = Object.fromEntries(
      days
        .filter((t) => moveAllowed(week, opened, day.date, t.day.date))
        .map((t) => [t.day.date, checkMove(week, day.date, t.day.date, opened.ctx)])
    );
  }
  return { today, minGap: opened.ctx.minGap, days, checks, changed };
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

async function currentTrainingDay(db: FitnessDb): Promise<string> {
  return (await db.getAll("profile"))[0]!.current_training_day;
}

/**
 * Saves replayed moves in one transaction. Every changed date gets a full record of what it now
 * holds, and any plan not yet started for it is dropped so it is built again. No network call here.
 */
async function saveReplay(db: FitnessDb, { schedule }: OpenedWeek, replay: Replay): Promise<void> {
  const { days, sources, changed, approvals } = replay;
  if (changed.length === 0) return;
  const isChanged = (date: string) => changed.includes(date);
  const dayAt = (date: string) => days.find((d) => d.date === date)!;
  const records = changed.map((date): UserDayOverrideRecord => {
    const source = schedule.days.find((d) => d.date === sources.get(date))!;
    return {
      kind: "moved_day",
      date,
      target_muscle_groups: [],
      note: null,
      status: "active",
      session: toSession(dayAt(date), schedule.storedDays.find((d) => d.weekday === source.weekday)),
      // Kept on one changed day only; the pair itself says which dates it covers.
      approved_gaps: approvals
        .filter(({ dropDate, gap }) => (isChanged(dropDate) ? dropDate : gap.dates.find(isChanged)) === date)
        .map(({ gap }) => gap),
      schedule: schedule.config
    };
  });
  const [overrides, plans] = await Promise.all([db.getAll("user_day_overrides"), db.getAll("workout_plans")]);

  await db.runTransaction(["user_day_overrides", "workout_plans"], "readwrite", async (tx) => {
    const store = tx.objectStore("user_day_overrides");
    for (const o of overrides) {
      if (o.status !== "active") continue;
      if (isChanged(o.date)) {
        store.put({ ...o, status: "cancelled" });
      } else if (o.approved_gaps?.some((g) => g.dates.some(isChanged))) {
        store.put({ ...o, approved_gaps: o.approved_gaps.filter((g) => !g.dates.some(isChanged)) });
      }
    }
    for (const r of records) store.add(r);
    for (const p of plans) {
      if (isChanged(p.date) && (p.state === "validated" || p.state === "fallback")) {
        tx.objectStore("workout_plans").put({ ...p, state: "skipped" });
      }
    }
  });
}

export interface WeekCommitResult {
  /** Every day whose session changed, as it now stands. */
  changed: WeeklySkeletonDay[];
  /** Today's new session when today changed, otherwise null. */
  today: WeeklySkeletonDay | null;
}

/** Saves every staged move together, or none of them. Each one is checked again first. */
export async function commitWeekMoves(db: FitnessDb, moves: readonly StagedMove[]): Promise<WeekCommitResult> {
  const today = await currentTrainingDay(db);
  const opened = await openWeek(db, today);
  const replay = replayMoves(opened, moves);
  if (replay.needsApproval) throw new Error(WEEK_CHANGED);
  await saveReplay(db, opened, replay);
  recordBetaSessionEvent({
    category: "calendar",
    name: "week_moves_committed",
    detail: { moves: moves.map((m) => ({ from: m.from, to: m.to })), changed: replay.changed, missed_rescheduled: moves.filter((m) => opened.missed.has(m.from)).map((m) => ({ from: m.from, to: m.to })) }
  }, db);
  const changed = replay.days.filter((d) => replay.changed.includes(d.date));
  return { changed, today: changed.find((d) => d.date === today) ?? null };
}

/** Saves one move straight away. Nothing is saved while a spacing warning is unconfirmed. */
export async function moveWorkoutDay(
  db: FitnessDb,
  input: { from: string; to: string; approved?: boolean }
): Promise<MoveResult> {
  const { from, to } = input;
  const today = await currentTrainingDay(db);
  const opened = await openWeek(db, today);
  const replay = replayMoves(opened, [input]);
  const dayAt = (date: string) => replay.days.find((d) => d.date === date)!;
  if (!replay.needsApproval) await saveReplay(db, opened, replay);
  recordBetaSessionEvent({
    category: "calendar",
    name: replay.needsApproval ? "workout_move_needs_approval" : "workout_moved",
    detail: { from, to, missed: opened.missed.has(from), warnings: replay.lastCheck }
  }, db);
  return {
    saved: !replay.needsApproval,
    check: replay.lastCheck,
    moved: dayAt(to),
    origin: dayAt(from),
    today: from === today || to === today ? dayAt(today) : null
  };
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
