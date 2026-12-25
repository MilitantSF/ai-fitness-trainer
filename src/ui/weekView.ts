import type { CoverageGroup } from "../db/enums.ts";
import { fullDaysBetween, type MoveCheck, type WeekBoard, type WeekBoardDay } from "../plans/weekMoves.ts";
import type { WeeklySkeletonDay } from "../plans/types.ts";
import { bottomSheet } from "./components.ts";
import { icon, type IconName } from "./icons.ts";
import { escapeHtml, formatFriendlyDate } from "./state.ts";

export type SessionLookKey =
  | "push" | "pull" | "legs" | "full" | "core" | "calisthenics" | "cardio" | "training" | "rest";

const LOOKS: Record<SessionLookKey, { label: string; icon: IconName }> = {
  push: { label: "Push", icon: "push" },
  pull: { label: "Pull", icon: "pull" },
  legs: { label: "Legs", icon: "legs" },
  full: { label: "Full Body", icon: "body" },
  core: { label: "Core & Mobility", icon: "core" },
  calisthenics: { label: "Calisthenics", icon: "bar" },
  cardio: { label: "Cardio", icon: "heart" },
  training: { label: "Training", icon: "dumbbell" },
  rest: { label: "Rest", icon: "moon" }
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
    : /\bpush\b/i.test(text) ? "push"
    : /\bpull\b/i.test(text) ? "pull"
    : /\blegs?\b|\blower\b/i.test(text) ? "legs"
    : /\bcore\b|mobility/i.test(text) ? "core"
    : day.today_target === "push" || day.today_target === "pull" || day.today_target === "legs" ? day.today_target
    : "training";
  const label =
    day.addon === "grok" && !day.user_extra_day ? "Grok's Choice"
    : key === "training" ? text.replace(/\s*\(.*$/, "") || LOOKS.training.label
    : LOOKS[key].label;
  return { key, label, icon: LOOKS[key].icon };
}

/** One slim tappable week. The dots stay readable at a glance; a tap opens the full week. */
export function renderCalendarStrip(
  week: readonly WeeklySkeletonDay[],
  today: string,
  completedDates: ReadonlySet<string>,
  open: boolean
): string {
  const planned = week.filter((d) => d.day_kind !== "rest").length;
  return `
    <div class="home-pinned glass" data-home-pinned>
      <button type="button" class="calendar-strip" data-action="open-week" aria-haspopup="dialog" aria-expanded="${open}" aria-label="Weekly training calendar, ${planned} workouts planned. Open the week to see or move workouts">
        ${week
          .map((d) => {
            const isToday = d.date === today;
            const mark = completedDates.has(d.date) ? "done" : d.day_kind !== "rest" ? "dot" : "rest";
            return `<span class="cal-day ${isToday ? "today" : ""}"${isToday ? ' aria-current="date"' : ""}>
              <span class="cal-wd">${d.weekday.toUpperCase()}</span>
              <span class="cal-mark ${mark}">${mark === "done" ? icon("checkCircle") : mark === "rest" ? icon("minus") : ""}</span>
            </span>`;
          })
          .join("")}
      </button>
      <span class="strip-grabber" aria-hidden="true"></span>
    </div>
  `;
}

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

function weekCard({ day, lock }: WeekBoardDay, today: string, busy: boolean, staged: boolean): string {
  const look = sessionLook(day);
  const isRest = look.key === "rest";
  const canDrag = !lock && !busy && !isRest;
  const canDrop = !lock && !busy;
  const isToday = day.date === today;
  const groups = day.hard_groups.length > 0 ? day.hard_groups : (day.light_groups ?? []);
  const tags = isRest || day.addon === "grok" ? [] : groups.map((g) => MUSCLE_TAGS[g]);
  const shown = tags.slice(0, 3);
  const status: { icon: IconName; text: string } = lock
    ? { icon: lock === "completed" ? "checkCircle" : lock === "started" ? "flame" : "lock", text: LOCK_TEXT[lock] }
    : canDrag
      ? { icon: "grip", text: "Can be moved" }
      : { icon: "minus", text: busy ? "Locked for a moment" : "Open day" };
  return `
    <button type="button" class="week-card look-${look.key}${isToday ? " today" : ""}${lock ? " is-locked is-" + lock : ""}${canDrag ? " can-drag" : ""}${staged ? " is-staged" : ""}"
      data-week-day="${day.date}" data-week-label="${escapeHtml(look.label)}"${canDrag ? " data-draggable" : ""}${canDrop ? " data-droppable" : ' aria-disabled="true"'}${isToday ? ' aria-current="date"' : ""}
      aria-label="${escapeHtml(formatFriendlyDate(day.date))}, ${escapeHtml(look.label)}${tags.length ? ", " + escapeHtml(tags.join(", ")) : ""}. ${status.text}${staged ? ". Changed, not saved" : ""}">
      <span class="week-date"><span class="week-wd">${isToday ? "TODAY" : day.weekday.toUpperCase()}</span><span class="week-num">${Number(day.date.slice(8))}</span></span>
      <span class="week-badge">${icon(look.icon)}</span>
      <span class="week-body">
        <span class="week-name">${escapeHtml(look.label)}</span>
        ${
          shown.length > 0
            ? `<span class="week-tags">${shown.map((t) => `<span class="week-tag">${t}</span>`).join("")}${
                tags.length > shown.length ? `<span class="week-tag">+${tags.length - shown.length}</span>` : ""
              }</span>`
            : ""
        }
      </span>
      <span class="week-status">${icon(status.icon)}</span>
    </button>
  `;
}

const HINT = "Drag a workout to another day, or tap it and then tap a day.";

/** The expanded week. Drop colors are worked out up front so they appear the moment a drag starts. */
export function renderWeekSheet(
  board: WeekBoard,
  opts: { busy: boolean; message?: string | null; staged?: number }
): string {
  const staged = opts.staged ?? 0;
  const tones = Object.fromEntries(
    Object.entries(board.checks).map(([from, targets]) => [
      from,
      Object.fromEntries(Object.entries(targets).map(([to, c]) => [to, moveWarning(c, board.minGap)]))
    ])
  );
  const movable = !opts.busy && board.days.some((d) => !d.lock && d.day.day_kind !== "rest");
  const hint = opts.busy
    ? "Your workout is being built. You can move days in a moment."
    : staged > 0
      ? `${staged} ${staged === 1 ? "move" : "moves"} not saved yet. Keep going, or use the check to save.`
    : movable
      ? HINT
      : "No workouts left to move this week.";
  return bottomSheet({
    id: "week",
    title: "This Week",
    closeAction: "close-week",
    className: `week-layer${staged > 0 ? " is-dirty" : ""}`,
    headActions:
      staged > 0
        ? `<div class="week-actions">
            <button type="button" class="icon-btn week-save" data-action="save-week" aria-label="Save ${staged} ${staged === 1 ? "move" : "moves"}">${icon("check")}</button>
            <button type="button" class="icon-btn week-discard" data-action="discard-week" data-sheet-close aria-label="Discard moves">${icon("close")}</button>
          </div>`
        : `<div class="week-actions">
            <button type="button" class="icon-btn" data-action="close-week" data-sheet-close aria-label="Close">${icon("close")}</button>
          </div>`,
    body: `
      <div class="week-board" data-week-board data-week-moves="${escapeHtml(JSON.stringify(opts.busy ? {} : tones))}">
        <p class="week-hint" role="status" data-week-hint data-default-hint="${escapeHtml(hint)}">${escapeHtml(opts.message ?? hint)}</p>
        <div class="week-list">${board.days.map((d) => weekCard(d, board.today, opts.busy, board.changed.includes(d.day.date))).join("")}</div>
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
    `
  });
}
