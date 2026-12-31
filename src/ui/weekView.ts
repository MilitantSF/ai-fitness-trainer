import { addDaysIso } from "../db/dates.ts";
import type { CoverageGroup } from "../db/enums.ts";
import { patternsForDay } from "../plans/fixtures.ts";
import { fullDaysBetween, type MoveCheck, type WeekBoard, type WeekBoardDay } from "../plans/weekMoves.ts";
import type { WeeklySkeletonDay } from "../plans/types.ts";
import type { DaySummary } from "../services/weekSummary.ts";
import { overflowMenu, type OverflowMenuItem } from "./components.ts";
import { icon, type IconName } from "./icons.ts";
import { escapeHtml, formatFriendlyDate } from "./state.ts";

export type SessionLookKey =
  | "push" | "pull" | "legs" | "full" | "core" | "calisthenics" | "plyo" | "stretch" | "cardio" | "training" | "rest";

const LOOKS: Record<SessionLookKey, { label: string; icon: IconName }> = {
  push: { label: "Push", icon: "push" },
  pull: { label: "Pull", icon: "pull" },
  legs: { label: "Legs", icon: "legs" },
  full: { label: "Full Body", icon: "body" },
  core: { label: "Core & Mobility", icon: "stretch" },
  calisthenics: { label: "Calisthenics", icon: "calisthenics" },
  plyo: { label: "Plyometrics", icon: "plyo" },
  stretch: { label: "Stretch & Mobility", icon: "stretch" },
  cardio: { label: "Cardio", icon: "heart" },
  training: { label: "Training", icon: "dumbbell" },
  rest: { label: "Rest & Recovery", icon: "restDash" }
};

const MUSCLE_TAGS: Record<CoverageGroup, string> = {
  chest: "Chest",
  upper_back_lats: "Back",
  shoulders: "Shoulders",
  biceps: "Biceps",
  triceps: "Triceps",
  quads: "Quads",
  hamstrings: "Hamstrings",
  glutes: "Glutes",
  calves: "Calves",
  core: "Core"
};

/** Badge, icon and short name for a day, from its label. Grok may word labels freely. */
export function sessionLook(day: WeeklySkeletonDay): { key: SessionLookKey; label: string; icon: IconName } {
  const text = day.day_label;
  const key: SessionLookKey =
    day.day_kind === "rest" ? "rest"
    : day.day_kind === "cardio_only" ? "cardio"
    : /full\s*body/i.test(text) ? "full"
    : /calisthenic/i.test(text) ? "calisthenics"
    : /plyo|\bjump|explosive/i.test(text) ? "plyo"
    : /\bpush\b/i.test(text) ? "push"
    : /\bpull\b/i.test(text) ? "pull"
    : /\blegs?\b|\blower\b/i.test(text) ? "legs"
    : /\bcore\b/i.test(text) ? "core"
    : /stretch|mobility/i.test(text) ? "stretch"
    : day.today_target === "push" || day.today_target === "pull" || day.today_target === "legs" ? day.today_target
    : "training";
  const label =
    day.addon === "grok" && !day.user_extra_day ? "Grok's Choice"
    : key === "training" ? text.replace(/\s*\(.*$/, "") || LOOKS.training.label
    : LOOKS[key].label;
  return { key, label, icon: LOOKS[key].icon };
}

/** What tapping today does. "open" shows the week. */
export type TodayAction =
  | { kind: "start"; planId: number }
  | { kind: "resume" }
  | { kind: "generate"; busy: boolean }
  | { kind: "open" };

/** Everything the calendar shows beyond the schedule itself. */
export interface WeekContext {
  today: string;
  summaries: ReadonlyMap<string, DaySummary>;
  /** Rest days with an optional stretching session planned. */
  stretchDates: ReadonlySet<string>;
  todayAction: TodayAction;
  /** Completed since Home was last drawn, so its check pops in once. */
  freshDates?: ReadonlySet<string>;
  /** Today's real plan, when there is one to describe. */
  todayPlan?: { lifts: number; minutes: number } | null;
  /**
   * The day onboarding was finished. Earlier days had no plan yet, so they are never missed.
   * Null or absent when unknown.
   */
  planStart?: string | null;
}

type DayTone = "done" | "pr" | "todo" | "missed" | "rest" | "before";

interface DayFace {
  look: ReturnType<typeof sessionLook>;
  tone: DayTone;
  summary: DaySummary | undefined;
  /** Today is an open rest day: the hammock sleeps. Only the active day ever animates. */
  sleeping: boolean;
}

function dayFace(day: WeeklySkeletonDay, ctx: WeekContext): DayFace {
  const summary = ctx.summaries.get(day.date);
  const scheduled = sessionLook(day);
  const stretching = scheduled.key === "rest" && (summary?.kind === "stretch" || (!summary && ctx.stretchDates.has(day.date)));
  const look = summary?.calibration
    ? { key: "full" as const, ...LOOKS.full, label: "Calibration" }
    : stretching
    ? { key: "stretch" as const, ...LOOKS.stretch }
    : scheduled.key === "rest" && summary
      ? { key: "training" as const, ...LOOKS.training, label: "Unplanned Workout" }
      : scheduled;
  const beforePlan = Boolean(ctx.planStart) && day.date < ctx.planStart!;
  const tone: DayTone = summary
    ? summary.prs.length > 0 ? "pr" : "done"
    : look.key === "rest" ? "rest"
    : day.date < ctx.today ? (beforePlan ? "before" : "missed")
    : "todo";
  return { look, tone, summary, sleeping: tone === "rest" && day.date === ctx.today };
}

const CENTER_CHECK = '<svg class="center-check" viewBox="0 0 24 24" aria-hidden="true"><path d="M4.8 12.8l4.8 4.7L19.4 7"/></svg>';
/** A subtle muted red X over a past scheduled workout that was not completed. */
const CENTER_MISS = '<svg class="center-miss" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7l10 10M17 7L7 17"/></svg>';
/** Drifting Zs. Motion only: with reduced motion they stay invisible. */
const ZS = '<span class="zs" aria-hidden="true"><i>Z</i><i>Z</i><i>Z</i></span>';

/** Today's waiting workout: a pulsing halo, a light circling the border and a sheen across the card. */
const LIVE_FX = '<span class="live-fx" aria-hidden="true"><i class="live-halo"></i><i class="live-ring"><i></i></i><i class="live-sheen"><i></i></i></span>';

/** The pictogram with its check or Zs, shared by the strip and the open week. */
function dayMark(face: DayFace, className: string): string {
  const done = face.tone === "done" || face.tone === "pr";
  const mark = done ? "done" : face.tone === "rest" ? "rest" : "dot";
  const sleeping = face.sleeping ? " is-sleeping" : "";
  const missed = face.tone === "missed";
  return `<span class="${className} ${mark}${sleeping}">${icon(face.look.icon)}${done ? CENTER_CHECK : ""}${missed ? CENTER_MISS : ""}${face.sleeping ? ZS : ""}</span>`;
}

const TONE_TEXT: Record<DayTone, string> = {
  done: "completed",
  pr: "completed with a personal record",
  todo: "planned",
  missed: "not logged",
  rest: "rest day",
  before: "before setup"
};

/** "Dec 21–27", or "Dec 28 – Jan 3" across a month end. */
export function weekRange(first: string, last: string): string {
  const part = (iso: string, opts: Intl.DateTimeFormatOptions) =>
    new Date(iso + "T12:00:00").toLocaleDateString("en-US", opts);
  return first.slice(0, 7) === last.slice(0, 7)
    ? `${part(first, { month: "short", day: "numeric" })}–${Number(last.slice(8))}`
    : `${part(first, { month: "short", day: "numeric" })} – ${part(last, { month: "short", day: "numeric" })}`;
}

function todayAttrs(action: TodayAction): { attrs: string; hint: string } {
  switch (action.kind) {
    case "start":
      return { attrs: `data-action="start-today-workout" data-plan-id="${action.planId}"`, hint: "Tap to start" };
    case "resume":
      return { attrs: 'data-nav="workout"', hint: "In progress. Tap to resume" };
    case "generate":
      return { attrs: `data-action="generate-live-plan"${action.busy ? " disabled" : ""}`, hint: "Tap to generate your workout" };
    default:
      return { attrs: 'data-action="open-week"', hint: "Opens the week" };
  }
}

/**
 * The calendar card. It holds both of its views and data-open picks one, so the card itself grows
 * and shrinks around the same pill. Today's tile starts the workout; every other tile opens the week.
 */
export function renderWeekCard(
  week: readonly WeeklySkeletonDay[],
  ctx: WeekContext,
  opts: { open: boolean; full: string; cta?: string }
): string {
  return `
    <div class="home-pinned" data-home-pinned>
      <section class="strip-card" data-week-card data-open="${opts.open}" aria-label="This week">
        <div class="strip-clip"><div class="strip-panel">
        <div class="strip-views">
        <div class="strip-closed"${opts.open ? " inert" : ""}>
        <div class="strip-head">
          <span class="strip-title">This Week${week.length > 0 ? ` <small>· ${weekRange(week[0]!.date, week[week.length - 1]!.date)}</small>` : ""}</span>
        </div>
        <div class="calendar-strip">
          ${week
            .map((d) => {
              const isToday = d.date === ctx.today;
              const face = dayFace(d, ctx);
              const live = isToday && ctx.todayAction.kind !== "open";
              const today = isToday ? todayAttrs(ctx.todayAction) : null;
              return `<button type="button" class="cal-day tone-${face.tone}${isToday ? " today" : ""}${live ? " is-live" : ""}${ctx.freshDates?.has(d.date) ? " is-fresh" : ""}"${isToday ? ' aria-current="date"' : ""} ${today?.attrs ?? 'data-action="open-week"'}
                aria-label="${escapeHtml(`${isToday ? "Today, " : ""}${formatFriendlyDate(d.date)}, ${face.look.label}, ${TONE_TEXT[face.tone]}. ${today?.hint ?? "Opens the week"}`)}">${live ? LIVE_FX : ""}
                <span class="cal-wd">${d.weekday.toUpperCase()}</span>
                <span class="cal-num">${Number(d.date.slice(8))}</span>
                ${dayMark(face, "cal-mark")}
              </button>`;
            })
            .join("")}
        </div>
        ${opts.cta ?? ""}
        </div>
        <div class="strip-open" id="week-full" tabindex="-1"${opts.open ? "" : " inert"}>${opts.full}</div>
        </div>
        <button type="button" class="strip-grabber" data-action="toggle-week" aria-controls="week-full" aria-expanded="${opts.open}" aria-label="${weekPillLabel(opts.open)}"><span></span></button>
        </div></div>
      </section>
    </div>
  `;
}

export const weekPillLabel = (open: boolean): string => (open ? "Close the week" : "Open the week");

const listWords = (words: string[]): string =>
  words.length < 2 ? words.join("") : words.slice(0, -1).join(", ") + " and " + words[words.length - 1];

/** Why a drop is amber, in one or two sentences. Empty when it is recommended. */
export function moveWarning(check: MoveCheck, minGap: number): string {
  if (check.recommended) return "";
  if (check.gaps.length > 0) {
    const [a, b] = check.gaps[0]!.dates;
    const muscles = check.gaps
      .filter((g) => g.dates[0] === a && g.dates[1] === b)
      .map((g) => MUSCLE_TAGS[g.muscle_group]);
    const full = fullDaysBetween(a, b);
    return (
      `Not recommended: hits the same muscle group within ${minGap} full rest days. ` +
      `${listWords(muscles)} would be trained hard on ${formatFriendlyDate(a)} and ${formatFriendlyDate(b)}, with ${
        full === 0 ? "no full rest day" : full === 1 ? "only 1 full rest day" : full + " full rest days"
      } between.`
    );
  }
  return (
    `Not recommended: ${listWords(check.overCap.map((g) => MUSCLE_TAGS[g]))} would be trained hard more than twice this week. ` +
    "Grok will still hold those muscles to two hard sessions."
  );
}

const LOCK_TEXT = { past: "Past day, locked", completed: "Completed, locked", started: "In progress, locked" } as const;

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

/** "Push · Chest & Shoulders". The full name always shows, on two lines if it must. */
function sessionName(day: WeeklySkeletonDay, face: DayFace): string {
  const key = face.look.key;
  if (!["push", "pull", "legs", "calisthenics", "plyo"].includes(key)) return face.look.label;
  const muscles = day.hard_groups.slice(0, 2).map((g) => MUSCLE_TAGS[g]);
  return muscles.length > 0 ? `${face.look.label} · ${muscles.join(" & ")}` : face.look.label;
}

/** Rough length of a session that has not been built yet, on the same scale as local plans. */
function plannedSize(day: WeeklySkeletonDay): string {
  const lifts = patternsForDay(day).length;
  return `~${plural(lifts, "lift")} · ~${Math.max(20, Math.round((lifts * 9 + 5) / 5) * 5)} min`;
}

function rowDetail(day: WeeklySkeletonDay, face: DayFace, ctx: WeekContext, staged: boolean): string {
  const { summary, tone, look } = face;
  if (summary) {
    const work = [
      summary.sets > 0 ? plural(summary.sets, "set") : "",
      summary.volumeLb > 0 ? `${Math.round(summary.volumeLb).toLocaleString("en-US")} lb` : "",
      summary.minutes ? `${summary.minutes} min` : ""
    ].filter(Boolean);
    const [pr, ...more] = summary.prs;
    const callout = pr
      ? `<span class="row-pr">${more.length > 0 ? plural(more.length + 1, "PR") : "PR"} · ${escapeHtml(pr.movement)}${pr.gainLb ? ` +${pr.gainLb} lb` : ""}</span>`
      : "";
    return `${escapeHtml(work.join(" · ") || "Completed")}${callout}`;
  }
  if (tone === "rest") return day.date < ctx.today ? "Recovery completed" : "Open recovery slot";
  if (tone === "missed") return "Not logged";
  if (tone === "before") return "Before setup";
  if (look.key === "stretch" && day.day_kind === "rest") return "Optional stretching · ~20 min";
  if (day.date === ctx.today && ctx.todayPlan && !staged) {
    return ctx.todayPlan.lifts > 0
      ? `${plural(ctx.todayPlan.lifts, "lift")} · ${ctx.todayPlan.minutes} min`
      : `${ctx.todayPlan.minutes} min`;
  }
  if (day.addon === "grok" && !day.user_extra_day) return "Grok picks this session on the day";
  if (look.key === "cardio") return "Steady cardio session";
  return plannedSize(day);
}

function rowPill(day: WeeklySkeletonDay, face: DayFace, ctx: WeekContext, busy: boolean): string {
  if (day.date === ctx.today && ctx.todayAction.kind !== "open") {
    const { attrs } = todayAttrs(ctx.todayAction);
    const text = { start: "Start", resume: "Resume", generate: busy ? "Building…" : "Generate" }[ctx.todayAction.kind];
    return `<button type="button" class="row-pill go" ${attrs}>${text}${busy ? "" : " →"}</button>`;
  }
  if (face.tone === "rest" && day.date >= ctx.today) {
    return `<button type="button" class="row-pill stretch" data-action="generate-stretching-session" data-date="${day.date}"${busy ? " disabled" : ""} aria-label="Add a stretching session on ${escapeHtml(formatFriendlyDate(day.date))}">+ Stretch</button>`;
  }
  return "";
}

function weekCard({ day, lock, missed }: WeekBoardDay, ctx: WeekContext, busy: boolean, staged: boolean, anyStaged: boolean): string {
  const face = dayFace(day, ctx);
  const { look } = face;
  const isRest = day.day_kind === "rest";
  // A missed past workout can be picked up and moved forward; it is never a place to drop one.
  const missedSource = Boolean(missed) && lock === "past" && !isRest;
  const canDrag = (!lock || missedSource) && !busy && !isRest;
  const canDrop = !lock && !busy;
  const isToday = day.date === ctx.today;
  const live = isToday && !anyStaged && ctx.todayAction.kind !== "open";
  const status = missedSource && !busy
    ? "Missed. Can be moved to an open rest day from today on"
    : lock
      ? LOCK_TEXT[lock]
    : canDrag ? "Can be moved" : busy ? "Locked for a moment" : "Open day";
  const name = sessionName(day, face);
  const detail = rowDetail(day, face, ctx, staged);
  // Starting or adding work waits until staged moves are saved or discarded.
  const pill = anyStaged ? "" : rowPill(day, face, ctx, busy);
  return `
    <div class="week-row">
      <button type="button" class="week-card look-${look.key}${isToday ? " today" : ""}${live ? " is-live" : ""}${lock && !missedSource ? " is-locked is-" + lock : lock ? " is-" + lock : ""}${canDrag ? " can-drag" : ""}${staged ? " is-staged" : ""} tone-${face.tone}${pill ? " has-pill" : ""}"
        data-week-day="${day.date}" data-week-label="${escapeHtml(look.label)}"${canDrag ? " data-draggable" : ""}${canDrop ? " data-droppable" : canDrag ? "" : ' aria-disabled="true"'}${isToday ? ' aria-current="date"' : ""}
        aria-label="${escapeHtml(`${formatFriendlyDate(day.date)}, ${name}. ${detail.replace(/<[^>]+>/g, " ").trim()}. ${status}${staged ? ". Changed, not saved" : ""}`)}">
        ${live ? LIVE_FX : ""}
        ${isToday ? '<span class="today-tag">TODAY</span>' : ""}
        <span class="week-date"><span class="week-wd">${day.weekday.toUpperCase()}</span><span class="week-num">${Number(day.date.slice(8))}</span></span>
        ${dayMark(face, "week-badge")}
        <span class="week-body">
          <span class="week-name">${escapeHtml(name)}</span>
          <span class="week-detail">${detail}</span>
        </span>
        ${canDrag ? `<span class="week-status">${icon("grip")}</span>` : ""}
      </button>
      ${pill}
    </div>
  `;
}

const HINT = "Drag a workout to another day, or tap it and then tap a day.";

/** Sessions done and planned this week. An unplanned workout adds to both; optional stretching to neither. */
export function weekProgress(
  days: readonly WeeklySkeletonDay[],
  summaries: ReadonlyMap<string, DaySummary>
): { done: number; planned: number; prs: number } {
  const trained = days.filter((d) => summaries.get(d.date)?.kind === "training");
  return {
    done: trained.length,
    planned: days.filter((d) => d.day_kind !== "rest" || trained.includes(d)).length,
    prs: days.reduce((sum, d) => sum + (summaries.get(d.date)?.prs.length ?? 0), 0)
  };
}

/** What the open calendar card shows. Drop colors are worked out up front so they appear the moment a drag starts. */
export function renderFullWeek(
  board: WeekBoard,
  ctx: WeekContext,
  opts: { busy: boolean; message?: string | null; staged?: number; menu?: OverflowMenuItem[]; extra?: string }
): string {
  const staged = opts.staged ?? 0;
  const tones = Object.fromEntries(
    Object.entries(board.checks).map(([from, targets]) => [
      from,
      Object.fromEntries(Object.entries(targets).map(([to, c]) => [to, moveWarning(c, board.minGap)]))
    ])
  );
  const days = board.days.map((d) => d.day);
  const movable = !opts.busy && board.days.some((d) => !d.lock && d.day.day_kind !== "rest");
  const hint = opts.busy
    ? "Your workout is being built. You can move days in a moment."
    : staged > 0
      ? `${plural(staged, "move")} not saved yet. Keep going, or use the check to save.`
    : movable
      ? HINT
      : "No workouts left to move this week.";
  const { done, planned, prs } = weekProgress(days, ctx.summaries);
  const range = weekRange(days[0]?.date ?? board.today, days[days.length - 1]?.date ?? addDaysIso(board.today, 6));
  return `
      <div class="week-head">
        <div class="week-heading">
          <h3>This Week <span>· ${range}</span></h3>
          <p class="week-count"><b>${done} of ${planned}</b> sessions${prs > 0 ? ` · <em>${plural(prs, "PR")}</em>` : ""}</p>
        </div>
        <div class="week-actions">${
          staged > 0
            ? `
            <button type="button" class="icon-btn week-discard" data-action="discard-week" data-week-close aria-label="Discard moves">${icon("close")}</button>
            <button type="button" class="icon-btn week-save" data-action="save-week" aria-label="Save ${plural(staged, "move")}">${icon("check")}</button>`
            : `
            <button type="button" class="icon-btn" data-action="close-week" data-week-close aria-label="Close">${icon("close")}</button>`
        }</div>
      </div>
      <div class="week-progress" role="progressbar" aria-label="Sessions completed" aria-valuemin="0" aria-valuemax="${planned}" aria-valuenow="${done}"><span style="transform:scaleX(${planned > 0 ? Math.round((done / planned) * 1000) / 1000 : 0})"></span></div>
      <div class="week-scroll">
      <div class="week-board" data-week-board data-week-moves="${escapeHtml(JSON.stringify(opts.busy ? {} : tones))}">
        <p class="week-hint" role="status" data-week-hint data-default-hint="${escapeHtml(hint)}">${escapeHtml(opts.message ?? hint)}</p>
        <div class="week-list">${board.days.map((d) => weekCard(d, ctx, opts.busy, board.changed.includes(d.day.date), staged > 0)).join("")}</div>
        <div class="week-legend" aria-hidden="true"><span class="lg-ok">Good fit</span><span class="lg-warn">Too close</span></div>
        <div class="week-confirm" role="alertdialog" aria-label="Move not recommended" data-week-confirm hidden>
          ${icon("alert")}
          <p data-week-confirm-text></p>
          <div class="week-confirm-actions">
            <button type="button" class="btn small" data-week-cancel>Cancel</button>
            <button type="button" class="btn small warn-solid" data-week-approve>Move Anyway</button>
          </div>
        </div>
      </div>
      ${
        staged > 0
          ? ""
          : `${opts.extra ?? ""}
      <div class="week-foot">
        <button type="button" class="btn small" data-action="open-day-override">Day Override</button>
        <button type="button" class="btn small" data-action="start-unplanned-workout">+ Log Unplanned</button>
        ${overflowMenu("today", "More options for today", opts.menu ?? [])}
      </div>`
      }
      </div>
  `;
}
