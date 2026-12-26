import { loadIntegrationSettings } from "../../data/settingsStore.ts";
import { getDayBoundaryStatus } from "../../logging/dayBoundary.ts";
import { syncCachedFixtureSkeletonsToProfile } from "../../plans/fixtures.ts";
import type { WeeklySkeletonDay } from "../../plans/types.ts";
import { commitWeekMoves, loadWeekBoard, type StagedMove } from "../../plans/weekMoves.ts";
import { formatFriendlyDate } from "../state.ts";
import { setWeekCard, toggleWeekCard, weekCardOf, wireWeekPill } from "../weekCard.ts";
import { wireWeekBoard } from "../weekDrag.ts";
import { sessionLook } from "../weekView.ts";
import { readWeekCard, RESIZE_MS, slideWeekCard } from "../widgetMotion.ts";
import type { HandlerContext } from "./context.ts";
import { runLivePlan } from "./homeHandlers.ts";

const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
/** One save at a time, so a double tap cannot run it twice. */
let saving = false;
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

/** Opens and closes the calendar card, stages moves in it, and saves or discards them together. */
export function wireWeekHandlers(ctx: HandlerContext): void {
  const { root, state, render } = ctx;
  const reset = (open: boolean) => {
    state.weekOpen = open;
    state.weekDraft = [];
    state.weekMessage = null;
  };

  const hasStaged = () => Boolean(state.weekDraft?.length);
  const askToSave = () => {
    const hint = root.querySelector<HTMLElement>("[data-week-hint]");
    if (hint) hint.textContent = "Save your moves with the check, or discard them with the X.";
  };
  // A redraw that began before a tap can still bring the old state back.
  const card = weekCardOf(root);
  if (card && card.dataset.open !== String(Boolean(state.weekOpen))) setWeekCard(card, Boolean(state.weekOpen));

  /** Redraws Home, then slides the new card from where the old one was. */
  const redraw = async () => {
    const old = weekCardOf(root);
    const from = old && readWeekCard(old);
    await render(root, state);
    const next = weekCardOf(root);
    if (!next || !from) return;
    slideWeekCard(next, from);
    if (document.activeElement === document.body) next.querySelector<HTMLElement>(".strip-grabber")?.focus({ preventScroll: true });
  };
  const setOpen = (open: boolean) => {
    if (saving || open === Boolean(state.weekOpen)) return;
    // Staged moves, a note or a half-made move are drawn into the card, so those need a redraw to go.
    const stale =
      hasStaged() ||
      Boolean(state.weekMessage) ||
      root.querySelector("[data-week-board]")?.matches(".is-moving, .is-confirming") === true;
    reset(open);
    if (stale) {
      redraw().catch((err) => console.error("Home redraw failed", err));
      return;
    }
    const current = weekCardOf(root);
    if (current) toggleWeekCard(current, open);
  };

  root.querySelectorAll<HTMLElement>('[data-action="open-week"]').forEach((el) => {
    el.addEventListener("click", () => setOpen(true));
  });
  root.querySelectorAll<HTMLElement>('[data-action="close-week"], [data-action="discard-week"]').forEach((el) => {
    el.addEventListener("click", () => setOpen(false));
  });
  const pill = root.querySelector<HTMLElement>('[data-action="toggle-week"]');
  if (pill) {
    wireWeekPill(pill, (gesture) => {
      const open = gesture === "toggle" ? !state.weekOpen : gesture === "open";
      // A stray touch on the pill must not throw staged moves away.
      if (!open && hasStaged()) askToSave();
      else setOpen(open);
    });
  }

  root.querySelector<HTMLButtonElement>('[data-action="save-week"]')?.addEventListener("click", async () => {
    if (saving) return;
    saving = true;
    let live = false;
    try {
      // A plan request already in flight was built from the old layout.
      if (state.grokBusy) throw new Error("Your workout is being built. Save your moves in a moment.");
      const week = await commitWeekMoves(state.db, state.weekDraft ?? []);
      // The moves are saved from here on, whatever happens to the refresh below.
      state.weekDraft = [];
      state.notice = { type: "ok", text: describeWeekChange(week.changed) };
      await syncCachedFixtureSkeletonsToProfile(state.db);
      live =
        week.today !== null &&
        week.today.day_kind !== "rest" &&
        (await loadIntegrationSettings(state.db)).app_mode === "live";
      reset(false);
      if (week.today) window.scrollTo(0, 0);
    } catch (err) {
      state.weekMessage = err instanceof Error ? err.message : "Could not save your moves.";
    } finally {
      saving = false;
    }
    await redraw();
    if (!live) return;
    // Building the plan redraws Home, so let the card finish closing first.
    await new Promise((resolve) => window.setTimeout(resolve, RESIZE_MS));
    await runLivePlan(ctx);
  });

  wireWeekBoard(root, ({ dragged, ...move }) => {
    void (async () => {
      const draft = [...(state.weekDraft ?? []), move];
      const scrollTop = root.querySelector(".week-scroll")?.scrollTop ?? 0;
      try {
        const { currentTrainingDay } = await getDayBoundaryStatus(state.db);
        const board = await loadWeekBoard(state.db, currentTrainingDay, draft);
        // Closing the week meanwhile drops the move with it.
        if (!state.weekOpen) return;
        // Moving everything back leaves nothing to save.
        state.weekDraft = board.changed.length > 0 ? draft : [];
        state.weekMessage = board.changed.length > 0 ? null : "Everything is back where it was.";
      } catch (err) {
        state.weekMessage = err instanceof Error ? err.message : "Could not move that workout.";
      }
      await render(root, state);
      const sheet = root.querySelector(".week-scroll");
      if (sheet) sheet.scrollTop = scrollTop;
      root.querySelector<HTMLElement>(`[data-week-day="${move.to}"]`)?.focus({ preventScroll: true });
      if (state.weekDraft?.includes(move) || state.weekDraft?.length === 0) slideTraded(root, move, dragged);
    })();
  });
}
