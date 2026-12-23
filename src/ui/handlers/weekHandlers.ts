import { loadIntegrationSettings } from "../../data/settingsStore.ts";
import { syncCachedFixtureSkeletonsToProfile } from "../../plans/fixtures.ts";
import { moveWorkoutDay } from "../../plans/weekMoves.ts";
import { formatFriendlyDate } from "../state.ts";
import { wireWeekBoard } from "../weekDrag.ts";
import { sessionLook } from "../weekView.ts";
import type { HandlerContext } from "./context.ts";
import { runLivePlan } from "./homeHandlers.ts";

/** Opens the week from the pinned strip and saves moves made in it. */
export function wireWeekHandlers(ctx: HandlerContext): void {
  const { root, state, render } = ctx;
  root.querySelector<HTMLButtonElement>('[data-action="open-week"]')?.addEventListener("click", () => {
    state.weekOpen = true;
    state.weekMessage = null;
    void render(root, state);
  });
  root.querySelectorAll<HTMLElement>('[data-action="close-week"]').forEach((el) => {
    el.addEventListener("click", () => {
      state.weekOpen = false;
      state.weekMessage = null;
      void render(root, state);
    });
  });

  wireWeekBoard(root, (from, to, approved) => {
    void (async () => {
      try {
        // A plan request already in flight was built from the old layout.
        if (state.grokBusy) throw new Error("Your workout is being built. Try the move again in a moment.");
        const res = await moveWorkoutDay(state.db, { from, to, approved });
        if (!res.saved) throw new Error("Your week changed. Open the day again to move it.");
        await syncCachedFixtureSkeletonsToProfile(state.db);
        const other = sessionLook(res.origin);
        const text =
          `${sessionLook(res.moved).label} moved to ${formatFriendlyDate(to)}. ` +
          `${formatFriendlyDate(from)} is now ${other.key === "rest" ? "a rest day" : other.label}.`;
        if (!res.today) {
          state.weekMessage = text;
        } else {
          state.weekOpen = false;
          state.weekMessage = null;
          state.notice = { type: "ok", text };
          window.scrollTo(0, 0);
          if (res.today.day_kind !== "rest" && (await loadIntegrationSettings(state.db)).app_mode === "live") {
            await runLivePlan(ctx);
            return;
          }
        }
      } catch (err) {
        state.weekMessage = err instanceof Error ? err.message : "Could not move that workout.";
      }
      await render(root, state);
    })();
  });
}
