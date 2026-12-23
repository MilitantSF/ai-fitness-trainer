import { syncSessionToCatalog, upsertLoggedSet } from "../../logging/logger.ts";
import type { HandlerContext } from "./context.ts";

export function wireHistoryHandlers(ctx: HandlerContext): void {
  const { root, state, render } = ctx;
  // CL-62: PR category tabs and PR row expansion on the PRs tab.
  root.querySelectorAll<HTMLButtonElement>('[data-action="pr-category"]').forEach((btn) => {
    btn.addEventListener("click", () => {
      const cat = btn.dataset.category;
      if (cat === "upper" || cat === "lower" || cat === "core" || cat === "cardio") {
        state.prCategory = cat;
        state.expandedPrKey = null;
      }
      void render(root, state);
    });
  });

  root.querySelectorAll<HTMLButtonElement>('[data-action="toggle-pr"]').forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.dataset.key ?? null;
      state.expandedPrKey = state.expandedPrKey === key ? null : key;
      void render(root, state);
    });
  });

  // History actions (§4.9)
  root.querySelectorAll<HTMLButtonElement>('[data-action="toggle-history"]').forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = Number(btn.dataset.id);
      state.expandedHistoryLogId = state.expandedHistoryLogId === id ? null : id;
      void render(root, state);
    });
  });

  root.querySelectorAll<HTMLFormElement>('[data-form="history-edit-set"]').forEach((form) => {
    form.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const logId = Number(form.dataset.logId);
      const uuid = form.dataset.uuid!;
      const existing = (await state.db.getByIndex("logged_sets", "client_uuid", uuid))[0];
      if (!existing) return;

      const fd = new FormData(form);
      await upsertLoggedSet(state.db, {
        ...existing,
        load: Number(fd.get("load")),
        reps: Number(fd.get("reps")),
        rpe: fd.get("rpe") ? Number(fd.get("rpe")) : null,
        completed: true
      });
      await syncSessionToCatalog(state.db, logId);
      state.notice = { type: "ok", text: "Set updated and your history refreshed." };
      await render(root, state);
    });
  });
}
