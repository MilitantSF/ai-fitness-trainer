import type { LoggedSetRecord } from "../../db/schema.ts";
import { recordBetaSessionEvent } from "../../beta/sessionEvents.ts";
import { runPostWorkoutBetaSnapshot } from "../../beta/snapshots.ts";
import { toWholeRpe } from "../../rpe.ts";
import type { LoadBasis, StopReason } from "../../db/enums.ts";
import { addMovementToSession, finishWorkoutSession, loadWorkoutSession, setPhaseMovement, toggleSessionCardioDone, syncSessionToCatalog, updateLoggedMovement, upsertLoggedSet } from "../../logging/logger.ts";
import { saveOnboardingStepNumber } from "../../onboarding/service.ts";
import { REST_ADJUST_STEP_SEC, adjustRestTimer, syncRestTimerToStage } from "../restTimer.ts";
import { firstCardOfPhase, isMovementComplete, movementKey, nextCard, rollStage, showCard, wheelCards, type WorkoutPhase } from "../workoutWheel.ts";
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
      // CL-24: reset returns to the prescribed rest for the current movement,
      // or to the hold time of the cool-down stretch on stage.
      syncRestTimerToStage(state.restTimer, state.activeSession, state.workoutWheel, { explicit: true });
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

  const wheel = state.workoutWheel;
  const roll = () => rollStage(root, () => render(root, state));
  const reload = async () => {
    state.activeSession = await loadWorkoutSession(state.db, state.activeSession!.log.id!);
    return state.activeSession;
  };
  /** Brings a card on stage. The header timer follows it unless a countdown is running. */
  const goTo = async (key: string) => {
    if (!state.activeSession) return;
    state.showStopEarlyForm = false;
    state.movementForm = null;
    if (key === wheel.key) {
      wheel.selectorOpen = false;
      await render(root, state);
      return;
    }
    showCard(wheel, state.activeSession, key);
    await roll();
  };
  const goNext = async () => {
    if (!state.activeSession) return;
    const next = nextCard(wheelCards(state.activeSession), wheel.key ?? "");
    if (next) await goTo(next.key);
  };

  root.querySelectorAll<HTMLButtonElement>('[data-action="wheel-go"]').forEach((btn) => {
    btn.addEventListener("click", () => void goTo(btn.dataset.card!));
  });

  root.querySelectorAll<HTMLButtonElement>('[data-action="wheel-phase"]').forEach((btn) => {
    btn.addEventListener("click", () => {
      if (!state.activeSession) return;
      const key = firstCardOfPhase(wheelCards(state.activeSession), btn.dataset.phase as WorkoutPhase);
      if (key) void goTo(key);
    });
  });

  root.querySelector<HTMLButtonElement>('[data-action="wheel-toggle"]')?.addEventListener("click", async () => {
    wheel.selectorOpen = !wheel.selectorOpen;
    await render(root, state);
    const target = wheel.selectorOpen ? '.wheel-option[aria-selected="true"]' : '[data-action="wheel-toggle"]';
    root.querySelector<HTMLElement>(target)?.focus({ preventScroll: true });
  });

  root.querySelectorAll<HTMLButtonElement>('[data-action="complete-phase-movement"], [data-action="skip-phase-movement"]').forEach((btn) => {
    btn.addEventListener("click", async () => {
      const logId = state.activeSession?.log.id;
      if (!logId || !state.activeSession) return;
      const phase = btn.dataset.phase === "cooldown" ? "cooldown" : "warmup";
      const index = Number(btn.dataset.index);
      const item = state.activeSession.phases[phase][index];
      const wanted = btn.dataset.action === "skip-phase-movement" ? "skipped" : "done";
      const current = item?.done ? "done" : item?.skipped ? "skipped" : "open";
      await setPhaseMovement(state.db, logId, phase, index, current === wanted ? "open" : wanted);
      await reload();
      if (current === "open") await goNext();
      else await render(root, state);
    });
  });

  root.querySelector<HTMLButtonElement>('[data-action="complete-cardio"]')?.addEventListener("click", async () => {
    if (!state.activeSession?.log.id) return;
    const done = await toggleSessionCardioDone(state.db, state.activeSession.log.id);
    await reload();
    if (done) await goNext();
    else await render(root, state);
  });

  // CL-61: RPE is a native <select>; picking a value fires "change" and saves it to
  // IndexedDB immediately (without marking the set done or re-rendering, so unsaved
  // load/reps edits in the same row are kept).
  root.querySelectorAll<HTMLSelectElement>("select[data-set-rpe]").forEach((sel) => {
    sel.addEventListener("change", async () => {
      if (!state.activeSession) return;
      const uuid = sel.dataset.setRpe!;
      if (sel.nextElementSibling) sel.nextElementSibling.textContent = sel.value;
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

  // Load and reps typed into an open set are kept right away, so no later render loses them.
  let draft: Promise<unknown> = Promise.resolve();
  root.querySelectorAll<HTMLInputElement>("[data-set-load], [data-set-reps]").forEach((input) => {
    input.addEventListener("change", () => {
      const uuid = input.dataset.setLoad ?? input.dataset.setReps;
      const set = state.activeSession?.movements.flatMap((m) => m.sets).find((s) => s.client_uuid === uuid);
      if (!set || set.completed) return;
      set[input.dataset.setLoad ? "load" : "reps"] = Number(input.value);
      const saved = { ...set, client_logged_at: undefined };
      draft = draft.then(() => upsertLoggedSet(state.db, saved));
    });
  });

  /** Saves one row as it reads on screen. */
  const saveRow = async (set: LoggedSetRecord, completed: boolean) => {
    await draft;
    const uuid = set.client_uuid;
    const loadEl = root.querySelector<HTMLInputElement>(`[data-set-load="${uuid}"]`);
    const repsEl = root.querySelector<HTMLInputElement>(`[data-set-reps="${uuid}"]`);
    const rpeEl = root.querySelector<HTMLSelectElement>(`[data-set-rpe="${uuid}"]`);
    const painChecked = root.querySelector<HTMLInputElement>(`[data-set-pain="${uuid}"]`)?.checked ?? false;
    const painRatingEl = root.querySelector<HTMLInputElement>(`[data-set-pain-rating="${uuid}"]:checked`);
    await upsertLoggedSet(state.db, {
      ...set,
      client_logged_at: undefined,
      load: Number(loadEl?.value ?? set.load),
      reps: Number(repsEl?.value ?? set.reps),
      rpe: rpeEl?.value ? Number(rpeEl.value) : null,
      completed,
      pain_flag: painChecked,
      pain_rating: painRatingEl ? Number(painRatingEl.value) : painChecked ? (set.pain_rating ?? 5) : null
    });
  };
  const setsOf = (movementId: number) =>
    state.activeSession?.movements.find((m) => m.movement.id === movementId)?.sets ?? [];

  root.querySelectorAll<HTMLButtonElement>('[data-action="save-set"]').forEach((btn) => {
    btn.addEventListener("click", async () => {
      const movId = Number(btn.dataset.movId);
      const set = setsOf(movId).find((s) => s.client_uuid === btn.dataset.uuid);
      if (!set) return;
      // A second tap on a logged set takes the check off again, unless it saves an edit.
      const undo = set.completed && !btn.closest(".set-row")?.classList.contains("needs-save");
      await saveRow(set, !undo);
      const session = await reload();
      const entry = session.movements.find((m) => m.movement.id === movId);
      if (!set.completed && entry && isMovementComplete(entry) && !entry.sets.some((s) => s.pain_flag)) await goNext();
      else await render(root, state);
    });
  });

  root.querySelector<HTMLButtonElement>('[data-action="complete-sets"]')?.addEventListener("click", async (ev) => {
    const movId = Number((ev.currentTarget as HTMLElement).dataset.movId);
    for (const set of setsOf(movId)) {
      const edited = root.querySelector(`[data-set-uuid="${set.client_uuid}"]`)?.classList.contains("needs-save");
      if (!set.completed || edited) await saveRow(set, true);
    }
    await reload();
    await goNext();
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
      showCard(wheel, state.activeSession, movementKey(addedMov.movement.id));
    }
    await render(root, state);
  });

  root.querySelector<HTMLButtonElement>('[data-action="open-stop-early"]')?.addEventListener("click", () => {
    state.showStopEarlyForm = true;
    void roll();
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

    recordBetaSessionEvent({ category: "interaction", name: "workout_completed", detail: { date: state.activeSession.log.date, kind: state.activeSession.log.kind } });
    void runPostWorkoutBetaSnapshot(state.db);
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
