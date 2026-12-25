import { loadIntegrationSettings } from "../../data/settingsStore.ts";
import { getDayBoundaryStatus } from "../../logging/dayBoundary.ts";
import { syncCachedFixtureSkeletonsToProfile } from "../../plans/fixtures.ts";
import type { WeeklySkeletonDay } from "../../plans/types.ts";
import { commitWeekMoves, loadWeekBoard, type StagedMove } from "../../plans/weekMoves.ts";
import { formatFriendlyDate } from "../state.ts";
import { wireWeekBoard } from "../weekDrag.ts";
import { sessionLook } from "../weekView.ts";
import type { HandlerContext } from "./context.ts";
import { runLivePlan } from "./homeHandlers.ts";

const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
/** Slightly longer than the CSS roll-up, in case its end event never comes. */
const ROLL_UP_LIMIT_MS = 420;
/** One close or save at a time, so a double tap cannot run it twice. */
let leaving = false;

/** Rolls the open week back up into the strip. The caller then removes it. */
async function rollUp(root: HTMLElement): Promise<void> {
  const layer = root.querySelector<HTMLElement>('[data-sheet="week"]');
  const sheet = layer?.querySelector<HTMLElement>(".sheet");
  if (!layer || !sheet || reducedMotion()) return;
  await new Promise<void>((resolve) => {
    window.setTimeout(resolve, ROLL_UP_LIMIT_MS);
    sheet.addEventListener("animationend", (ev) => {
      if (ev.target === sheet) resolve();
    });
    layer.classList.remove("is-entering");
    layer.classList.add("is-closing");
  });
}

const PULL_OPEN_PX = 28;

/** Pulling the strip down opens the week, like tapping it. */
function wirePullDown(root: HTMLElement, open: () => void): void {
  const strip = root.querySelector<HTMLElement>("[data-home-pinned]");
  if (!strip) return;
  let from: { x: number; y: number } | null = null;
  strip.addEventListener("pointerdown", (ev) => {
    from = { x: ev.clientX, y: ev.clientY };
  });
  strip.addEventListener("pointermove", (ev) => {
    if (!from) return;
    const dy = ev.clientY - from.y;
    if (dy < PULL_OPEN_PX || dy < Math.abs(ev.clientX - from.x)) return;
    from = null;
    // The finger may still lift over today's tile, which must not start the workout.
    strip.addEventListener("click", (click) => click.stopPropagation(), { capture: true });
    open();
  });
  for (const end of ["pointerup", "pointercancel"]) strip.addEventListener(end, () => (from = null));
}

/** Slides the two traded sessions from their old rows to their new ones. */
function slideTraded(root: HTMLElement, move: StagedMove, dragged: boolean): void {
  if (reducedMotion()) return;
  const card = (date: string) => root.querySelector<HTMLElement>(`[data-week-day="${date}"]`);
  const [from, to] = [card(move.from), card(move.to)];
  if (!from || !to) return;
  const dy = to.getBoundingClientRect().top - from.getBoundingClientRect().top;
  const slide = (el: HTMLElement, start: string) =>
    el.animate([{ transform: start }, { transform: "none" }], { duration: 280, easing: "cubic-bezier(0.22, 1, 0.36, 1)" });
  slide(from, `translateY(${dy}px)`);
  // A dragged card is already under the finger, so it only settles.
  slide(to, dragged ? "scale(1.03)" : `translateY(${-dy}px)`);
}

/** "Push is now on Thu, Dec 17. Legs is now on Sat, Dec 19." */
export function describeWeekChange(changed: readonly WeeklySkeletonDay[]): string {
  const moved = changed.filter((d) => d.day_kind !== "rest");
  return "Week saved. " + moved.map((d) => `${sessionLook(d).label} is now on ${formatFriendlyDate(d.date)}.`).join(" ");
}

/** Opens the week from the pinned strip, stages moves in it, and saves or discards them together. */
export function wireWeekHandlers(ctx: HandlerContext): void {
  const { root, state, render } = ctx;
  const reset = (open: boolean) => {
    state.weekOpen = open;
    state.weekDraft = [];
    state.weekMessage = null;
  };

  root.querySelectorAll<HTMLButtonElement>('[data-action="open-week"]').forEach((el) => {
    el.addEventListener("click", () => {
      reset(true);
      void render(root, state);
    });
  });
  wirePullDown(root, () => {
    reset(true);
    void render(root, state);
  });

  const close = async () => {
    if (leaving) return;
    leaving = true;
    try {
      await rollUp(root);
      reset(false);
      await render(root, state);
    } finally {
      leaving = false;
    }
  };
  root.querySelectorAll<HTMLElement>('[data-action="close-week"]').forEach((el) => {
    el.addEventListener("click", () => {
      // A stray tap outside must not throw staged moves away.
      if (state.weekDraft?.length && el.classList.contains("sheet-scrim")) {
        const hint = root.querySelector<HTMLElement>("[data-week-hint]");
        if (hint) hint.textContent = "Save your moves with the check, or discard them with the X.";
        return;
      }
      void close();
    });
  });
  root.querySelector<HTMLButtonElement>('[data-action="discard-week"]')?.addEventListener("click", () => void close());

  root.querySelector<HTMLButtonElement>('[data-action="save-week"]')?.addEventListener("click", async () => {
    if (leaving) return;
    leaving = true;
    let live = false;
    try {
      // A plan request already in flight was built from the old layout.
      if (state.grokBusy) throw new Error("Your workout is being built. Save your moves in a moment.");
      const saved = await commitWeekMoves(state.db, state.weekDraft ?? []);
      // The moves are saved from here on, whatever happens to the refresh below.
      state.weekDraft = [];
      state.notice = { type: "ok", text: describeWeekChange(saved.changed) };
      await syncCachedFixtureSkeletonsToProfile(state.db);
      live =
        saved.today !== null &&
        saved.today.day_kind !== "rest" &&
        (await loadIntegrationSettings(state.db)).app_mode === "live";
      await rollUp(root);
      reset(false);
      if (saved.today) window.scrollTo(0, 0);
    } catch (err) {
      state.weekMessage = err instanceof Error ? err.message : "Could not save your moves.";
    } finally {
      leaving = false;
    }
    if (live) await runLivePlan(ctx);
    else await render(root, state);
  });

  wireWeekBoard(root, ({ dragged, ...move }) => {
    void (async () => {
      const draft = [...(state.weekDraft ?? []), move];
      const scrollTop = root.querySelector(".week-layer .sheet")?.scrollTop ?? 0;
      try {
        const { currentTrainingDay } = await getDayBoundaryStatus(state.db);
        const board = await loadWeekBoard(state.db, currentTrainingDay, draft);
        // Moving everything back leaves nothing to save.
        state.weekDraft = board.changed.length > 0 ? draft : [];
        state.weekMessage = board.changed.length > 0 ? null : "Everything is back where it was.";
      } catch (err) {
        state.weekMessage = err instanceof Error ? err.message : "Could not move that workout.";
      }
      await render(root, state);
      const sheet = root.querySelector(".week-layer .sheet");
      if (sheet) sheet.scrollTop = scrollTop;
      root.querySelector<HTMLElement>(`[data-week-day="${move.to}"]`)?.focus({ preventScroll: true });
      if (state.weekDraft?.includes(move) || state.weekDraft?.length === 0) slideTraded(root, move, dragged);
    })();
  });
}
