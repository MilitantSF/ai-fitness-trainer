import type { LoggedSetRecord } from "../../db/schema.ts";
import { toWholeRpe } from "../../rpe.ts";
import type { LoadBasis, StopReason } from "../../db/enums.ts";
import { addMovementToSession, finishWorkoutSession, loadWorkoutSession, toggleSessionCardioDone, toggleSessionWarmupDone, syncSessionToCatalog, updateLoggedMovement, upsertLoggedSet } from "../../logging/logger.ts";
import { saveOnboardingStepNumber } from "../../onboarding/service.ts";
import { REST_ADJUST_STEP_SEC, adjustRestTimer, syncRestTimerToSession } from "../restTimer.ts";
import { expandAccordionMovement, toggleAccordionMovement } from "../workoutAccordion.ts";
import type { HandlerContext } from "./context.ts";

export function wireWorkoutHandlers(ctx: HandlerContext): void {
  const { root, state, render } = ctx;
  const stopTimer = ctx.stopTimer;
  const refreshRestTimerBar = ctx.refreshRestTimerBar;
  // Live Workout Logging actions (§4.5)
  root.querySelector<HTMLButtonElement>('[data-action="timer-toggle"]')?.addEventListener("click", () => {
    if (state.restTimer.running) {
      stopTimer(state);
    } else {
      if (state.restTimer.remainingSec <= 0) {
        state.restTimer.remainingSec = state.restTimer.totalSec;
      }
      state.restTimer.running = true;
      state.restTimer.intervalId = window.setInterval(() => {
        state.restTimer.remainingSec = Math.max(0, state.restTimer.remainingSec - 1);
        if (state.restTimer.remainingSec === 0) {
          stopTimer(state);
        }
        refreshRestTimerBar(root, state);
      }, 1000);
    }
    void render(root, state);
  });

  root.querySelectorAll<HTMLButtonElement>('[data-action="timer-reset"]').forEach((btn) => {
    btn.addEventListener("click", () => {
      stopTimer(state);
      // CL-24: reset returns to the prescribed rest for the current movement.
      syncRestTimerToSession(state.restTimer, state.activeSession, { explicit: true });
      if (!state.activeSession) {
        state.restTimer.remainingSec = state.restTimer.totalSec;
      }
      void render(root, state);
    });
  });

  root.querySelectorAll<HTMLButtonElement>('[data-action="timer-adjust"]').forEach((btn) => {
    btn.addEventListener("click", () => {
      const delta = Number(btn.dataset.delta ?? REST_ADJUST_STEP_SEC);
      adjustRestTimer(state.restTimer, delta);
      void render(root, state);
    });
  });

  // CL-23: accordion headers. Expanding a movement collapses the previous one and
  // pre-loads its prescribed rest; tapping the open header collapses it.
  root.querySelectorAll<HTMLButtonElement>('[data-action="toggle-movement"]').forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (!state.activeSession) return;
      const movId = Number(btn.dataset.movId);
      const expandedId = toggleAccordionMovement(state.workoutAccordion, state.activeSession, movId);
      if (expandedId !== null) {
        syncRestTimerToSession(state.restTimer, state.activeSession, { movementId: expandedId });
      }
      await render(root, state);
      const header = root.querySelector<HTMLElement>("#movement-header-" + movId);
      header?.focus({ preventScroll: true });
    });
  });

  root.querySelectorAll<HTMLButtonElement>('[data-action="accordion-next"]').forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (!state.activeSession) return;
      const movId = Number(btn.dataset.movId);
      expandAccordionMovement(state.workoutAccordion, state.activeSession, movId);
      syncRestTimerToSession(state.restTimer, state.activeSession, { movementId: movId });
      await render(root, state);
      root
        .querySelector<HTMLElement>('[data-movement-card="' + movId + '"]')
        ?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    });
  });

  // CL-58: toggle the planned initial warm-up done or undone (logged_cardio kind "warmup", never counted as cardio).
  root.querySelector<HTMLButtonElement>('[data-action="complete-warmup"]')?.addEventListener("click", async () => {
    if (!state.activeSession?.log.id) return;
    await toggleSessionWarmupDone(state.db, state.activeSession.log.id);
    await render(root, state);
  });

  root.querySelector<HTMLButtonElement>('[data-action="complete-cardio"]')?.addEventListener("click", async () => {
    if (!state.activeSession?.log.id) return;
    await toggleSessionCardioDone(state.db, state.activeSession.log.id);
    await render(root, state);
  });

  // CL-61: RPE is a native <select>; picking a value fires "change" and saves it to
  // IndexedDB immediately (without marking the set done or re-rendering, so unsaved
  // load/reps edits in the same row are kept).
  root.querySelectorAll<HTMLSelectElement>("select[data-set-rpe]").forEach((sel) => {
    sel.addEventListener("change", async () => {
      if (!state.activeSession) return;
      const uuid = sel.dataset.setRpe!;
      let existingSet: LoggedSetRecord | undefined;
      for (const m of state.activeSession.movements) {
        existingSet = m.sets.find((s) => s.client_uuid === uuid);
        if (existingSet) break;
      }
      if (!existingSet) return;
      const picked = sel.value ? Number(sel.value) : null;
      await upsertLoggedSet(state.db, { ...existingSet, rpe: picked });
      existingSet.rpe = picked === null ? null : toWholeRpe(picked);
      if (existingSet.completed) await syncSessionToCatalog(state.db, state.activeSession.log.id!);
    });
  });

  root.querySelectorAll<HTMLButtonElement>('[data-action="save-set"]').forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (!state.activeSession) return;
      const uuid = btn.dataset.uuid!;
      const movId = Number(btn.dataset.movId);
      const movEntry = state.activeSession.movements.find((m) => m.movement.id === movId);
      const existingSet = movEntry?.sets.find((s) => s.client_uuid === uuid);
      if (!existingSet) return;

      const loadEl = root.querySelector<HTMLInputElement>(`[data-set-load="${uuid}"]`);
      const repsEl = root.querySelector<HTMLInputElement>(`[data-set-reps="${uuid}"]`);
      const rpeEl = root.querySelector<HTMLSelectElement>(`[data-set-rpe="${uuid}"]`);
      const painEl = root.querySelector<HTMLInputElement>(`[data-set-pain="${uuid}"]`);
      const painRatingEl = root.querySelector<HTMLInputElement>(`[data-set-pain-rating="${uuid}"]:checked`);

      const painChecked = painEl?.checked ?? false;
      const painRating = painRatingEl
        ? Number(painRatingEl.value)
        : painChecked
          ? existingSet.pain_rating ?? 5
          : null;

      await upsertLoggedSet(state.db, {
        ...existingSet,
        load: Number(loadEl?.value ?? existingSet.load),
        reps: Number(repsEl?.value ?? existingSet.reps),
        rpe: rpeEl?.value ? Number(rpeEl.value) : null,
        completed: true,
        pain_flag: painChecked,
        pain_rating: painRating
      });

      state.activeSession = await loadWorkoutSession(state.db, state.activeSession.log.id!);
      await render(root, state);
    });
  });

  // P21: edits to an already logged set need another tap on its check button, so say so.
  root.querySelectorAll<HTMLElement>(".set-row.set-done").forEach((row) => {
    row.addEventListener("input", (ev) => {
      if (!(ev.target as HTMLElement).matches("select[data-set-rpe]")) row.classList.add("needs-save");
    });
  });

  // P22: Substitute and Log Pain Area open their form in place, keeping unsaved set edits.
  root.querySelectorAll<HTMLButtonElement>('[data-action="open-movement-form"]').forEach((btn) => {
    btn.addEventListener("click", () => {
      const kind = btn.dataset.kind === "pain" ? "pain" : "substitute";
      state.movementForm = { movementId: Number(btn.dataset.movId), kind };
      const card = btn.closest<HTMLElement>("[data-movement-card]");
      card?.querySelectorAll<HTMLFormElement>(".mov-form").forEach((form) => {
        form.hidden = form.dataset.form !== (kind === "pain" ? "mov-pain" : "substitute-mov");
        if (!form.hidden) form.querySelector<HTMLElement>("input, select")?.focus();
      });
    });
  });
  root.querySelectorAll<HTMLButtonElement>('[data-action="close-movement-form"]').forEach((btn) => {
    btn.addEventListener("click", () => {
      state.movementForm = null;
      const form = btn.closest<HTMLFormElement>(".mov-form");
      if (form) form.hidden = true;
    });
  });

  root.querySelectorAll<HTMLButtonElement>('[data-action="toggle-too-easy"]').forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (!state.activeSession) return;
      const movId = Number(btn.dataset.movId);
      const cur = state.activeSession.movements.find((m) => m.movement.id === movId)?.movement;
      if (!cur) return;
      await updateLoggedMovement(state.db, movId, { too_easy: !cur.too_easy });
      state.activeSession = await loadWorkoutSession(state.db, state.activeSession.log.id!);
      // CL-23: logging or editing inside a movement keeps it expanded.
      expandAccordionMovement(state.workoutAccordion, state.activeSession, movId);
      await render(root, state);
    });
  });

  root.querySelectorAll<HTMLButtonElement>('[data-action="toggle-skip"]').forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (!state.activeSession) return;
      const movId = Number(btn.dataset.movId);
      const cur = state.activeSession.movements.find((m) => m.movement.id === movId)?.movement;
      if (!cur) return;
      await updateLoggedMovement(state.db, movId, { skipped: !cur.skipped });
      state.activeSession = await loadWorkoutSession(state.db, state.activeSession.log.id!);
      // CL-23: logging or editing inside a movement keeps it expanded.
      expandAccordionMovement(state.workoutAccordion, state.activeSession, movId);
      await render(root, state);
    });
  });

  root.querySelectorAll<HTMLFormElement>('[data-form="substitute-mov"]').forEach((form) => {
    form.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      if (!state.activeSession) return;
      const movId = Number(form.dataset.movId);
      const fd = new FormData(form);
      const subName = String(fd.get("substitute_name") ?? "").trim();
      if (!subName) return;
      await updateLoggedMovement(state.db, movId, { substitute_name: subName });
      state.movementForm = null;
      state.activeSession = await loadWorkoutSession(state.db, state.activeSession.log.id!);
      // CL-23: logging or editing inside a movement keeps it expanded.
      expandAccordionMovement(state.workoutAccordion, state.activeSession, movId);
      await render(root, state);
    });
  });

  root.querySelectorAll<HTMLFormElement>('[data-form="mov-pain"]').forEach((form) => {
    form.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      if (!state.activeSession) return;
      const movId = Number(form.dataset.movId);
      const fd = new FormData(form);
      const area = String(fd.get("pain_flag_area") ?? "").trim() || null;
      const ratingRaw = String(fd.get("pain_rating") ?? "").trim();
      const rating = ratingRaw ? Number(ratingRaw) : null;
      await updateLoggedMovement(state.db, movId, {
        pain_flag_area: area,
        pain_rating: rating,
        explicitClearPain: rating !== null && rating >= 9
      });
      state.movementForm = null;
      state.activeSession = await loadWorkoutSession(state.db, state.activeSession.log.id!);
      // CL-23: logging or editing inside a movement keeps it expanded.
      expandAccordionMovement(state.workoutAccordion, state.activeSession, movId);
      await render(root, state);
    });
  });

  root.querySelector<HTMLFormElement>('[data-form="add-session-movement"]')?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    if (!state.activeSession) return;
    const fd = new FormData(ev.currentTarget as HTMLFormElement);
    await addMovementToSession(state.db, state.activeSession.log.id!, {
      movement_name: String(fd.get("movement_name") ?? ""),
      load_basis: String(fd.get("load_basis") ?? "bodyweight") as LoadBasis,
      sets_count: Number(fd.get("sets_count") ?? 3),
      load: Number(fd.get("load") ?? 0),
      reps: Number(fd.get("reps") ?? 10)
    });
    state.activeSession = await loadWorkoutSession(state.db, state.activeSession.log.id!);
    // CL-23: expand the newly added movement.
    const addedMov = state.activeSession.movements[state.activeSession.movements.length - 1];
    if (addedMov?.movement.id !== undefined) {
      expandAccordionMovement(state.workoutAccordion, state.activeSession, addedMov.movement.id);
    }
    await render(root, state);
  });

  root.querySelector<HTMLButtonElement>('[data-action="open-stop-early"]')?.addEventListener("click", () => {
    state.showStopEarlyForm = true;
    void render(root, state);
  });
  root.querySelector<HTMLButtonElement>('[data-action="cancel-stop-early"]')?.addEventListener("click", () => {
    state.showStopEarlyForm = false;
    void render(root, state);
  });

  root.querySelector<HTMLFormElement>('[data-form="finish-workout"]')?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    if (!state.activeSession) return;
    stopTimer(state);
    const form = ev.currentTarget as HTMLFormElement;
    const fd = new FormData(form);
    const rpeRaw = String(fd.get("session_rpe") ?? "").trim();
    const stopReasonRaw = String(fd.get("stop_reason") ?? "").trim();
    const notesRaw = String(fd.get("notes") ?? "").trim();

    await finishWorkoutSession(state.db, state.activeSession.log.id!, {
      session_rpe: rpeRaw ? Number(rpeRaw) : null,
      stop_reason: stopReasonRaw ? (stopReasonRaw as StopReason) : null,
      notes: notesRaw || null
    });

    state.activeSession = null;
    state.showStopEarlyForm = false;
    state.pendingWorkoutExport = true;

    if (state.calibrationReturnToOnboarding) {
      state.calibrationReturnToOnboarding = false;
      state.onboardingStep = 8;
      await saveOnboardingStepNumber(state.db, 8);
      state.tab = "onboarding";
      state.notice = { type: "ok", text: "Calibration saved. Your starting weights are ready!" };
    } else {
      state.tab = "home";
      state.notice = { type: "ok", text: "Workout saved and your progress updated." };
    }
    await render(root, state);
  });
}
