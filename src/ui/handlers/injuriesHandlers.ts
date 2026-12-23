import type { BodyArea, InjurySeverity, InjuryStatus } from "../../db/enums.ts";
import { addInjury, rateInjury, updateInjuryStatus } from "../../injuries/injuries.ts";
import type { HandlerContext } from "./context.ts";

export function wireInjuriesHandlers(ctx: HandlerContext): void {
  const { root, state, render } = ctx;
  // Injury actions (§4.4, §4.6)
  root.querySelectorAll<HTMLButtonElement>('[data-action="rate-injury"]').forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = Number(btn.dataset.id);
      const score = Number(btn.dataset.score);
      const ctx = (btn.dataset.ctx === "set" ? "set" : "pre_workout") as "set" | "pre_workout";
      const res = await rateInjury(state.db, id, score, ctx);
      state.notice = res.autoCleared
        ? { type: "ok", text: `Rated ${score}/10 — injury flag cleared automatically (history retained).` }
        : { type: "ok", text: `Recorded ${score}/10 rating.` };
      await render(root, state);
    });
  });

  root.querySelectorAll<HTMLSelectElement>('[data-action="change-injury-status"]').forEach((sel) => {
    sel.addEventListener("change", async () => {
      await updateInjuryStatus(state.db, Number(sel.dataset.id), sel.value as InjuryStatus);
      await render(root, state);
    });
  });

  root.querySelector<HTMLButtonElement>('[data-action="open-injury-form"]')?.addEventListener("click", () => {
    state.injuryFormOpen = true;
    void render(root, state).then(() => {
      root.querySelector<HTMLElement>('[data-form="add-manual-injury"] select')?.focus();
    });
  });
  root.querySelector<HTMLButtonElement>('[data-action="close-injury-form"]')?.addEventListener("click", () => {
    state.injuryFormOpen = false;
    void render(root, state);
  });

  root.querySelector<HTMLFormElement>('[data-form="add-manual-injury"]')?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const fd = new FormData(ev.currentTarget as HTMLFormElement);
    const restrictions = String(fd.get("restrictions") ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    await addInjury(state.db, {
      body_area: String(fd.get("body_area")) as BodyArea,
      severity: String(fd.get("severity")) as InjurySeverity,
      source: "manual",
      description: String(fd.get("description") ?? ""),
      restrictions
    });
    state.injuryFormOpen = false;
    state.notice = { type: "ok", text: "Injury added." };
    await render(root, state);
  });

  root.querySelectorAll<HTMLButtonElement>('[data-action="accept-pain-injury"]').forEach((btn) => {
    btn.addEventListener("click", async () => {
      await addInjury(state.db, {
        body_area: btn.dataset.area as BodyArea,
        severity: "mild",
        source: "pain_flag",
        description: "Added from repeated pain reports"
      });
      state.notice = { type: "ok", text: "Injury added from your pain reports." };
      await render(root, state);
    });
  });
}
