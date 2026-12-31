import { exportBackupJson, shareOrDownloadBackup } from "../../backup/backup.ts";
import { deleteHumeEntry, saveHumeEntry, updateHumeEntry } from "../../data/hume.ts";
import { HUME_SEGMENTS, type HumeFatIndicator, type HumeLeanIndicator } from "../../db/enums.ts";
import { saveTargetWeight } from "../../services/bodyComposition.ts";
import { loadIntegrationSettings, setAppSetting } from "../../data/settingsStore.ts";
import type { FallbackSlot } from "../../db/enums.ts";
import { acknowledgeAdvisoryFlag, acknowledgeAllAdvisoryFlags, addUserDayOverride, cancelDayOverride, decideProposal, generateLiveDailyPlan } from "../../grok/planEngine.ts";
import { getDayBoundaryStatus } from "../../logging/dayBoundary.ts";
import { clearPendingWorkoutExport, startWorkoutSession } from "../../logging/logger.ts";
import { assembleFallbackMenu } from "../../plans/fallback.ts";
import { syncCachedFixtureSkeletonsToProfile } from "../../plans/fixtures.ts";
import { applyFixtureStretchingSession } from "../../plans/stretching.ts";
import type { WorkoutPlanPayload } from "../../plans/types.ts";
import { bodyCompFlowToInput, createBodyCompFlowState, parseHumeFormData, validateBodyCompFlowStep } from "../humeView.ts";
import { widgetState } from "../homeView.ts";
import { formatFriendlyDate, type HomeWidget } from "../state.ts";
import { resizeWidgets } from "../widgetMotion.ts";
import type { HandlerContext } from "./context.ts";

export function wireHomeHandlers(ctx: HandlerContext): void {
  const { root, state, render } = ctx;
  // Home actions
  // Today's tile and its row in the open week both start the workout.
  let starting = false;
  root.querySelectorAll<HTMLButtonElement>('[data-action="start-today-workout"]').forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (starting) return;
      starting = true;
      const planId = Number(btn.dataset.planId);
      const planRec = await state.db.get("workout_plans", planId);
      if (!planRec) {
        starting = false;
        return;
      }
      state.activeSession = await startWorkoutSession(state.db, {
        plan_id: planId,
        date: planRec.date,
        kind: "prescribed",
        plan: planRec.plan_json as WorkoutPlanPayload
      });
      state.tab = "workout";
      await render(root, state);
    });
  });

  // A widget opens in place while the other shrinks, without drawing the page again.
  const dash = root.querySelector<HTMLElement>("[data-home-dash]");
  const widgets = Array.from(root.querySelectorAll<HTMLElement>("[data-widget]"));
  widgets.forEach((widget) => {
    const toggle = widget.querySelector<HTMLButtonElement>('[data-action="toggle-widget"]');
    toggle?.addEventListener("click", () => {
      const id = widget.dataset.widget as HomeWidget;
      state.homeExpandedWidget = state.homeExpandedWidget === id ? null : id;
      const apply = () =>
        widgets.forEach((el) => {
          const next = widgetState(el.dataset.widget as HomeWidget, state.homeExpandedWidget);
          el.dataset.state = next;
          el.querySelector('[data-action="toggle-widget"]')?.setAttribute("aria-expanded", String(next === "expanded"));
          el.querySelector(".widget-detail")?.toggleAttribute("inert", next !== "expanded");
        });
      if (dash) resizeWidgets(dash, widgets, apply);
    });
  });

  // The Before You Train row and the Latest Hume button open a sheet instead of growing the page.
  for (const [action, sheet] of [
    ["open-latest-hume", "hume"],
    ["open-home-alerts", "alerts"],
    ["close-home-sheet", null]
  ] as const) {
    root.querySelectorAll<HTMLElement>(`[data-action="${action}"]`).forEach((el) => {
      el.addEventListener("click", () => {
        state.homeSheet = sheet;
        state.notificationsOpen = false;
        void render(root, state);
      });
    });
  }

  root.querySelector<HTMLButtonElement>('[data-action="start-unplanned-workout"]')?.addEventListener("click", async () => {
    const dayStatus = await getDayBoundaryStatus(state.db);
    state.activeSession = await startWorkoutSession(state.db, {
      plan_id: null,
      date: dayStatus.currentTrainingDay,
      kind: "unplanned",
      plan: null
    });
    state.tab = "workout";
    await render(root, state);
  });

  root.querySelectorAll<HTMLButtonElement>('[data-action="open-fallback-menu"]').forEach((btn) => {
    btn.addEventListener("click", async () => {
      const dayStatus = await getDayBoundaryStatus(state.db);
      state.fallbackCandidates = await assembleFallbackMenu(state.db, {
        day: dayStatus.currentTrainingDay,
        slot: state.fallbackSlot
      });
      state.fallbackMenuOpen = true;
      await render(root, state);
    });
  });

  root.querySelectorAll<HTMLElement>('[data-action="close-fallback-menu"]').forEach((el) => {
    el.addEventListener("click", () => {
      state.fallbackMenuOpen = false;
      void render(root, state);
    });
  });

  root.querySelector<HTMLSelectElement>('[data-action="change-fallback-slot"]')?.addEventListener("change", async (ev) => {
    state.fallbackSlot = (ev.target as HTMLSelectElement).value as FallbackSlot;
    const dayStatus = await getDayBoundaryStatus(state.db);
    state.fallbackCandidates = await assembleFallbackMenu(state.db, {
      day: dayStatus.currentTrainingDay,
      slot: state.fallbackSlot
    });
    await render(root, state);
  });

  root.querySelectorAll<HTMLButtonElement>('[data-action="start-fallback"]').forEach((btn) => {
    btn.addEventListener("click", async () => {
      const candidate = state.fallbackCandidates.find((c) => c.id === btn.dataset.candidateId);
      if (!candidate) return;
      state.activeSession = await startWorkoutSession(state.db, {
        plan_id: null,
        date: candidate.plan.day,
        kind: "fallback",
        plan: candidate.plan
      });
      state.fallbackMenuOpen = false;
      state.tab = "workout";
      await render(root, state);
    });
  });

  root.querySelector<HTMLButtonElement>('[data-action="export-pending-backup"]')?.addEventListener("click", async () => {
    try {
      const { json, filename } = await exportBackupJson(state.db, { recordSnapshot: true });
      const mode = await shareOrDownloadBackup(json, filename);
      await clearPendingWorkoutExport(state.db);
      state.pendingWorkoutExport = false;
      state.notice = { type: "ok", text: `Backup ${mode} (${filename}).` };
    } catch (err) {
      if (!(err instanceof DOMException && err.name === "AbortError")) {
        state.notice = { type: "error", text: err instanceof Error ? err.message : "Export failed." };
      }
    }
    await render(root, state);
  });


}

export function wireHomeNoticeHandlers(ctx: HandlerContext): void {
  const { root, state, render } = ctx;
  const revealHumeForm = ctx.revealHumeForm;
  // Phase 2: Missing-data banner shortcut to Settings -> Integrations
  root.querySelectorAll<HTMLButtonElement>('[data-action="open-integrations-from-home"]').forEach((btn) => {
    btn.addEventListener("click", () => {
      state.tab = "settings";
      state.settingsSubmenu = "integrations";
      state.notificationsOpen = false;
      void render(root, state);
    });
  });

  // Body Composition card target weight inline editor
  root.querySelectorAll<HTMLButtonElement>('[data-action="toggle-target-weight"]').forEach((btn) => {
    btn.addEventListener("click", () => {
      state.bodyTargetEditOpen = !state.bodyTargetEditOpen;
      void render(root, state);
    });
  });

  root.querySelector<HTMLFormElement>('[data-form="body-target-weight"]')?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const fd = new FormData(ev.currentTarget as HTMLFormElement);
    const raw = String(fd.get("target_weight_lb") ?? "").trim();
    try {
      await saveTargetWeight(state.db, raw === "" ? null : Number(raw));
      state.bodyTargetEditOpen = false;
    } catch (err) {
      state.notice = { type: "error", text: err instanceof Error ? err.message : "Could not save target weight." };
    }
    await render(root, state);
  });

  root.querySelectorAll<HTMLButtonElement>('[data-action="clear-target-weight"]').forEach((btn) => {
    btn.addEventListener("click", async () => {
      try {
        await saveTargetWeight(state.db, null);
        state.bodyTargetEditOpen = false;
      } catch (err) {
        state.notice = { type: "error", text: err instanceof Error ? err.message : "Could not clear target weight." };
      }
      await render(root, state);
    });
  });

  // Body Composition full-screen body-map entry flow & History edit/delete
  root.querySelectorAll<HTMLButtonElement>('[data-action="open-hume-editor"]').forEach((btn) => {
    btn.addEventListener("click", () => {
      state.bodyCompFlow = createBodyCompFlowState(null);
      state.humeEditorOpen = false;
      state.humeEditId = null;
      state.notificationsOpen = false;
      state.homeSheet = null;
      void render(root, state);
    });
  });

  const captureFlowInputs = () => {
    const flow = state.bodyCompFlow;
    if (!flow) return;
    if (flow.step >= 0 && flow.step <= 4) {
      const inp = root.querySelector<HTMLInputElement>('[data-form="body-flow-step"] input[name="segment_value"]');
      if (inp) flow.lean[HUME_SEGMENTS[flow.step]!] = inp.value;
    } else if (flow.step >= 5 && flow.step <= 9) {
      const inp = root.querySelector<HTMLInputElement>('[data-form="body-flow-step"] input[name="segment_value"]');
      if (inp) flow.fat[HUME_SEGMENTS[flow.step - 5]!] = inp.value;
    } else {
      const formEl = root.querySelector<HTMLFormElement>('[data-form="body-flow-complete"]');
      if (formEl) {
        const fd = new FormData(formEl);
        flow.body_fat_pct = String(fd.get("body_fat_pct") ?? "");
        flow.skeletal_muscle_mass = String(fd.get("skeletal_muscle_mass") ?? "");
        flow.visceral_fat = String(fd.get("visceral_fat") ?? "");
        flow.bmr = String(fd.get("bmr") ?? "");
        flow.weight_lb = String(fd.get("weight_lb") ?? "");
      }
    }
  };

  root.querySelectorAll<HTMLElement>('[data-action="close-body-flow"]').forEach((btn) => {
    btn.addEventListener("click", () => {
      state.bodyCompFlow = null;
      void render(root, state);
    });
  });

  root.querySelectorAll<HTMLButtonElement>('[data-action="body-flow-back"]').forEach((btn) => {
    btn.addEventListener("click", () => {
      const flow = state.bodyCompFlow;
      if (!flow) return;
      captureFlowInputs();
      flow.error = null;
      flow.step = Math.max(0, flow.step - 1);
      void render(root, state);
    });
  });

  root.querySelectorAll<HTMLElement>('[data-action="body-flow-jump"]').forEach((el) => {
    el.addEventListener("click", () => {
      const flow = state.bodyCompFlow;
      if (!flow) return;
      const target = Number(el.dataset.step);
      if (!Number.isInteger(target) || target < 0 || target > 9) return;
      captureFlowInputs();
      flow.error = null;
      flow.step = target;
      void render(root, state);
    });
  });

  root.querySelectorAll<HTMLButtonElement>('[data-action="body-flow-indicator"]').forEach((btn) => {
    btn.addEventListener("click", () => {
      const flow = state.bodyCompFlow;
      if (!flow) return;
      captureFlowInputs();
      const val = btn.dataset.value ?? "Standard";
      if (flow.step >= 0 && flow.step <= 4) {
        flow.leanIndicator[HUME_SEGMENTS[flow.step]!] = val as HumeLeanIndicator;
      } else if (flow.step >= 5 && flow.step <= 9) {
        flow.fatIndicator[HUME_SEGMENTS[flow.step - 5]!] = val as HumeFatIndicator;
      }
      void render(root, state);
    });
  });

  root.querySelector<HTMLFormElement>('[data-form="body-flow-step"]')?.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const flow = state.bodyCompFlow;
    if (!flow) return;
    captureFlowInputs();
    const err = validateBodyCompFlowStep(flow);
    if (err) {
      flow.error = err;
      void render(root, state);
      return;
    }
    flow.error = null;
    flow.step = Math.min(10, flow.step + 1);
    void render(root, state);
  });

  root.querySelector<HTMLFormElement>('[data-form="body-flow-complete"]')?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const flow = state.bodyCompFlow;
    if (!flow) return;
    captureFlowInputs();
    try {
      const parsed = bodyCompFlowToInput(flow);
      if (flow.editId != null) {
        await updateHumeEntry(state.db, flow.editId, parsed);
      } else {
        await saveHumeEntry(state.db, parsed);
      }
      state.bodyCompFlow = null;
      state.humeEditorOpen = false;
      state.humeEditId = null;
    } catch (err) {
      flow.error = err instanceof Error ? err.message : "Could not save body composition entry.";
    }
    await render(root, state);
  });

  root.querySelectorAll<HTMLButtonElement>('[data-action="edit-hume-entry"]').forEach((btn) => {
    btn.addEventListener("click", () => {
      state.humeEditorOpen = true;
      state.humeEditId = Number(btn.dataset.id);
      void render(root, state).then(() => revealHumeForm(root));
    });
  });

  root.querySelectorAll<HTMLButtonElement>('[data-action="delete-hume-entry"]').forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = Number(btn.dataset.id);
      if (!Number.isFinite(id)) return;
      await deleteHumeEntry(state.db, id);
      if (state.humeEditId === id) {
        state.humeEditorOpen = false;
        state.humeEditId = null;
      }
      await render(root, state);
    });
  });

  root.querySelectorAll<HTMLButtonElement>('[data-action="close-hume-editor"]').forEach((btn) => {
    btn.addEventListener("click", () => {
      state.humeEditorOpen = false;
      state.humeEditId = null;
      void render(root, state);
    });
  });

  root.querySelector<HTMLButtonElement>('[data-action="dismiss-hume-prompt"]')?.addEventListener("click", () => {
    state.humePromptDismissedThisOpen = true;
    void render(root, state);
  });

  root.querySelector<HTMLFormElement>('[data-form="hume-entry"]')?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const form = ev.currentTarget as HTMLFormElement;
    const editIdRaw = form.dataset.editId;
    try {
      const parsed = parseHumeFormData(new FormData(form));
      if (editIdRaw) {
        await updateHumeEntry(state.db, Number(editIdRaw), parsed);
        state.notice = { type: "ok", text: "Hume Pod entry updated." };
      } else {
        await saveHumeEntry(state.db, parsed);
      }
      state.humeEditorOpen = false;
      state.humeEditId = null;
    } catch (err) {
      state.notice = { type: "error", text: err instanceof Error ? err.message : "Could not save Hume entry." };
    }
    await render(root, state);
  });
}

/** Asks Grok for today's plan and shows the result, or the safe fallback. */
export async function runLivePlan(ctx: HandlerContext): Promise<void> {
  const { root, state, render } = ctx;
  state.grokBusy = true;
  await render(root, state);
  try {
    const dayStatus = await getDayBoundaryStatus(state.db);
    const res = await generateLiveDailyPlan(state.db, dayStatus.currentTrainingDay, { forceRetry: true });
    state.notice = res.usedFallback
      ? { type: "warn", text: res.fallbackReason ?? "Live Grok unavailable; fallback served." }
      : {
          type: "ok",
          text:
            res.advisoryFlagsCount > 0
              ? `Live AI plan ready (${res.advisoryFlagsCount} advisory heads-up flag${res.advisoryFlagsCount === 1 ? "" : "s"}).`
              : "Live AI workout plan generated and validated."
        };
  } catch (err) {
    state.notice = { type: "error", text: err instanceof Error ? err.message : "Failed to generate live plan." };
  } finally {
    state.grokBusy = false;
  }
  await render(root, state);
}

export function wireHomePlanHandlers(ctx: HandlerContext): void {
  const { root, state, render } = ctx;
  // Phase 3: Dismiss ZDR warning banner
  root.querySelector<HTMLButtonElement>('[data-action="dismiss-zdr-warning"]')?.addEventListener("click", async () => {
    await setAppSetting(state.db, "zdr_warning_dismissed", true);
    await render(root, state);
  });

  // Phase 3: Generate / Retry Live Grok daily plan
  root.querySelectorAll<HTMLButtonElement>('[data-action="generate-live-plan"]').forEach((btn) => {
    btn.addEventListener("click", () => void runLivePlan(ctx));
  });

  // CL-51: optional on-demand stretching / mobility session on a rest day
  root.querySelectorAll<HTMLButtonElement>('[data-action="generate-stretching-session"]').forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (state.grokBusy) return;
      state.grokBusy = true;
      await render(root, state);
      try {
        const { currentTrainingDay } = await getDayBoundaryStatus(state.db);
        const day = btn.dataset.date ?? currentTrainingDay;
        const integrations = await loadIntegrationSettings(state.db);
        if (day !== currentTrainingDay) {
          // Grok only plans the current day, so a later rest day gets the local session.
          await applyFixtureStretchingSession(state.db, day);
          state.notice = { type: "ok", text: `Stretching added for ${formatFriendlyDate(day)}. It won't count as a training day.` };
        } else if (integrations.app_mode === "live") {
          const res = await generateLiveDailyPlan(state.db, day, { targetOverride: "stretching" });
          state.notice = res.usedFallback
            ? {
                type: "warn",
                text: res.fallbackReason ?? "Live Grok stretching session unavailable; a local stretching session was loaded."
              }
            : { type: "ok", text: "Stretching and mobility session ready. It won't count as a training day." };
        } else {
          await applyFixtureStretchingSession(state.db, day);
          state.notice = { type: "ok", text: "Bodyweight stretching and mobility session ready. It won't count as a training day." };
        }
      } catch (err) {
        state.notice = { type: "error", text: err instanceof Error ? err.message : "Failed to generate stretching session." };
      } finally {
        state.grokBusy = false;
      }
      await render(root, state);
    });
  });
}

export function wireHomeTailHandlers(ctx: HandlerContext): void {
  const { root, state, render } = ctx;
  // CL-53: Acknowledge all Heads Up flags
  root.querySelector<HTMLButtonElement>('[data-action="ack-all-advisory-flags"]')?.addEventListener("click", async () => {
    await acknowledgeAllAdvisoryFlags(state.db);
    await render(root, state);
  });

  // Phase 3: Acknowledge advisory flag
  root.querySelectorAll<HTMLButtonElement>('[data-action="ack-advisory-flag"]').forEach((btn) => {
    btn.addEventListener("click", async () => {
      const ids = String(btn.dataset.ids ?? btn.dataset.id ?? "")
        .split(",")
        .map((x) => Number(x))
        .filter((x) => Number.isFinite(x));
      for (const id of ids) {
        await acknowledgeAdvisoryFlag(state.db, id);
      }
      await render(root, state);
    });
  });

  // Phase 3: Approve / Decline day-count proposal
  root.querySelectorAll<HTMLButtonElement>('[data-action="decide-proposal"]').forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = Number(btn.dataset.id);
      const decision = btn.dataset.decision === "approved" ? "approved" : "declined";
      if (Number.isFinite(id)) {
        await decideProposal(state.db, id, decision);
        const saved = await state.db.get("plan_proposals", id);
        await syncCachedFixtureSkeletonsToProfile(state.db);
        state.notice = {
          type: "ok",
          text: decision === "approved" ? `Proposal approved. It ${saved?.applied_at ? "is active now" : `starts ${saved?.effective_start_date ?? "on its start date"}`}.` : "Proposal declined and logged."
        };
      }
      await render(root, state);
    });
  });

  // Phase 3: User day overrides
  root.querySelector<HTMLButtonElement>('[data-action="open-day-override"]')?.addEventListener("click", () => {
    state.dayOverrideFormOpen = true;
    void render(root, state);
  });
  root.querySelectorAll<HTMLButtonElement>('[data-action="close-day-override"]').forEach((btn) => {
    btn.addEventListener("click", () => {
      state.dayOverrideFormOpen = false;
      void render(root, state);
    });
  });
  root.querySelector<HTMLFormElement>('[data-form="add-day-override"]')?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const fd = new FormData(ev.currentTarget as HTMLFormElement);
    const kind = String(fd.get("kind")) === "remove_day" ? "remove_day" : "extra_day";
    const date = String(fd.get("date") ?? "").trim();
    const note = String(fd.get("note") ?? "").trim() || null;
    if (date) {
      await addUserDayOverride(state.db, { kind, date, note });
      state.notice = { type: "ok", text: kind === "extra_day" ? `Extra training day added for ${date}.` : `${date} is now a rest day.` };
      state.dayOverrideFormOpen = false;
    }
    await render(root, state);
  });
  root.querySelectorAll<HTMLButtonElement>('[data-action="cancel-day-override"]').forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = Number(btn.dataset.id);
      if (Number.isFinite(id)) {
        await cancelDayOverride(state.db, id);
      }
      await render(root, state);
    });
  });
}
