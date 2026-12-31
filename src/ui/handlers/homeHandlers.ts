import { exportBackupJson, shareOrDownloadBackup } from "../../backup/backup.ts";
import { deleteHumeEntry, saveHumeEntry, updateHumeEntry } from "../../data/hume.ts";
import { type HumeFatIndicator, type HumeLeanIndicator, type HumeSegment } from "../../db/enums.ts";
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
import { BODY_ANCHORS, BODY_VIEWBOX, bodyCompFlowPhase, bodyCompFlowToInput, createBodyCompFlowState, isBodyCompSegmentValid, nextBodyCompRating, parseHumeFormData, syncBodySilhouette, validateBodyCompFlowPhase } from "../humeView.ts";

import { widgetState } from "../homeView.ts";
import { formatFriendlyDate, type HomeWidget } from "../state.ts";
import { resizeWidgets } from "../widgetMotion.ts";
import type { HandlerContext } from "./context.ts";

const RATING_LABELS: Record<string, string> = { "Very Low": "V. Low", Low: "Low", Standard: "Std", High: "High", "Very High": "V. High" };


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

  const flowOverlay = () => root.querySelector<HTMLElement>("[data-body-comp-flow]");
  const flowPhase = (flow: NonNullable<typeof state.bodyCompFlow>) => bodyCompFlowPhase(flow);

  /** Copies what is typed in the flow into state without re-rendering, so focus and the keyboard stay put. */
  const captureFlowInputs = () => {
    const flow = state.bodyCompFlow;
    const overlay = flowOverlay();
    if (!flow || !overlay) return;
    const values = flowPhase(flow) === "lean" ? flow.lean : flow.fat;
    overlay.querySelectorAll<HTMLInputElement>("input[data-seg-input]").forEach((inp) => {
      values[inp.dataset.segment as HumeSegment] = inp.value;
    });
    if (flowPhase(flow) === "fat") {
      for (const key of ["body_fat_pct", "skeletal_muscle_mass", "visceral_fat", "bmr", "weight_lb"] as const) {
        const inp = overlay.querySelector<HTMLInputElement>('input[name="' + key + '"]');
        if (inp) flow[key] = inp.value;
      }
      const details = overlay.querySelector<HTMLDetailsElement>("details.body-flow-optional");
      if (details) flow.optionalOpen = details.open;
    }
  };

  /** Continue/Complete lights up only when all 5 values on the step are valid; filled segments tint on the figure. */
  const refreshFlowValidity = () => {
    const flow = state.bodyCompFlow;
    const overlay = flowOverlay();
    if (!flow || !overlay) return;
    const phase = flowPhase(flow);
    const values = phase === "lean" ? flow.lean : flow.fat;
    overlay.querySelectorAll<HTMLInputElement>("input[data-seg-input]").forEach((inp) => {
      const seg = inp.dataset.segment as HumeSegment;
      const ok = isBodyCompSegmentValid(phase, seg, inp.value);
      overlay.querySelector('[data-seg-card="' + seg + '"]')?.classList.toggle("is-filled", ok);
      overlay.querySelector('.body-region[data-segment="' + seg + '"]')?.classList.toggle("is-filled", ok);
      void values;
    });
    syncBodySilhouette(overlay);
    const primary = overlay.querySelector<HTMLButtonElement>("[data-flow-primary]");
    if (primary) primary.disabled = validateBodyCompFlowPhase(flow, phase) !== null;
  };

  /** Sizes the figure to the stage and joins each card to its limb with a thin leader line. */
  const layoutLeaders = () => {
    const overlay = flowOverlay();
    const stage = overlay?.querySelector<HTMLElement>("[data-body-stage]");
    const svg = stage?.querySelector<SVGSVGElement>(".body-leaders");
    const figure = stage?.querySelector<SVGSVGElement>(".body-figure");
    if (!overlay || !stage || !svg || !figure) return;
    const sb = stage.getBoundingClientRect();
    if (sb.width <= 0 || sb.height <= 0) return;
    const vb = BODY_VIEWBOX;
    const overlayHeight = overlay.getBoundingClientRect().height;

    // Use explicit pixel dimensions so Safari and Chrome size the SVG identically.
    // Target 60–65% of the overlay; shorter viewports use as much of the stage as remains.
    const availableHeight = sb.height - 6;
    const maxFigureWidth = sb.width * 0.56;
    const figureHeight = Math.min(
      availableHeight,
      overlayHeight * 0.64,
      maxFigureWidth * vb.height / vb.width
    );
    const figureWidth = figureHeight * vb.width / vb.height;
    figure.style.height = figureHeight + "px";
    figure.style.width = figureWidth + "px";

    const limbScale = figureHeight / vb.height;
    const figTop = (sb.height - figureHeight) / 2;
    for (const seg of ["Right Arm", "Left Arm", "Right Leg", "Left Leg"] as const) {
      const card = stage.querySelector<HTMLElement>('[data-seg-card="' + seg + '"]');
      if (!card) continue;
      const center = figTop + (BODY_ANCHORS[seg].y - vb.y) * limbScale;
      const top = Math.max(0, Math.min(sb.height - card.offsetHeight, center - card.offsetHeight / 2));
      card.style.top = top + "px";
    }
    // The torso card occupies the upper-left corner, beside the head. Keep the arm card below it.
    const torso = stage.querySelector<HTMLElement>('[data-seg-card="Torso"]');
    const rightArm = stage.querySelector<HTMLElement>('[data-seg-card="Right Arm"]');
    const leftArm = stage.querySelector<HTMLElement>('[data-seg-card="Left Arm"]');
    if (torso && rightArm && leftArm) {
      const minimum = torso.offsetHeight + 6;
      if (parseFloat(rightArm.style.top) < minimum) {
        rightArm.style.top = leftArm.style.top = minimum + "px";
      }
    }

    for (const seg of ["Right Leg", "Left Leg"] as const) {
      const card = stage.querySelector<HTMLElement>('[data-seg-card="' + seg + '"]');
      if (!card) continue;
      const sideSpace = (sb.width - 68 * limbScale) / 2;
      const inset = Math.max(0, Math.min(24, sideSpace - card.offsetWidth - 18));
      card.style[seg === "Right Leg" ? "left" : "right"] = inset + "px";
    }

    const fb = figure.getBoundingClientRect();
    svg.setAttribute("viewBox", "0 0 " + sb.width + " " + sb.height);
    const scale = Math.min(fb.width / vb.width, fb.height / vb.height);
    const originX = fb.left + (fb.width - vb.width * scale) / 2 - vb.x * scale;
    const originY = fb.top + (fb.height - vb.height * scale) / 2 - vb.y * scale;
    const x = (n: number) => originX - sb.left + n * scale;
    const y = (n: number) => originY - sb.top + n * scale;
    svg.querySelectorAll<SVGGElement>("g[data-leader]").forEach((g) => {
      const seg = g.dataset.leader as HumeSegment;
      const card = stage.querySelector<HTMLElement>('[data-seg-card="' + seg + '"]');
      const path = g.querySelector("path")!;
      const dot = g.querySelector("circle")!;
      if (!card) return;
      const cb = card.getBoundingClientRect();
      const anchor = BODY_ANCHORS[seg];
      const ax = x(anchor.x);
      const ay = y(anchor.y);
      let d: string;
      if (anchor.side === "top") {
        // Leave the upper-left torso card, pass beside the neck, and end on the chest.
        const sx = cb.right - sb.left;
        const sy = cb.top - sb.top + cb.height * 0.72;
        const sideX = x(78);
        const elbowX = Math.max(sx + 3, sideX);
        d = "M" + sx + " " + sy +
          " L" + elbowX + " " + sy +
          " L" + elbowX + " " + Math.max(sy, y(64)) +
          " L" + ax + " " + ay;
      } else {
        const sx = (anchor.side === "left" ? cb.right : cb.left) - sb.left;
        const sy = cb.top - sb.top + cb.height / 2;
        d = "M" + sx + " " + sy + " L" + ax + " " + ay;
      }
      path.setAttribute("d", d);
      dot.setAttribute("cx", String(ax));
      dot.setAttribute("cy", String(ay));
    });
  };

  /** Keeps the flow inside the visible area when the keyboard opens, and scrolls the focused field into view. */
  const fitFlowToViewport = () => {
    const overlay = flowOverlay();
    const vv = window.visualViewport;
    if (!overlay || !vv) return;
    overlay.style.height = vv.height + "px";
    overlay.style.top = vv.offsetTop + "px";
    layoutLeaders();
  };

  if (flowOverlay()) {
    layoutLeaders();
    fitFlowToViewport();
    if (typeof ResizeObserver !== "undefined") {
      const stage = flowOverlay()!.querySelector<HTMLElement>("[data-body-stage]");
      if (stage) {
        const observer = new ResizeObserver(() => {
          if (!stage.isConnected) {
            observer.disconnect();
            return;
          }
          layoutLeaders();
        });
        observer.observe(stage);
      }
    }
    const vv = window.visualViewport;
    if (vv && !(root as HTMLElement & { flowViewportWired?: boolean }).flowViewportWired) {
      (root as HTMLElement & { flowViewportWired?: boolean }).flowViewportWired = true;
      vv.addEventListener("resize", fitFlowToViewport);
      vv.addEventListener("scroll", fitFlowToViewport);
    }
    const inputs = Array.from(flowOverlay()!.querySelectorAll<HTMLInputElement>("input[data-seg-input]"));
    inputs.forEach((inp, i) => {
      inp.addEventListener("input", () => {
        captureFlowInputs();
        refreshFlowValidity();
      });
      inp.addEventListener("focus", () => {
        const overlay = flowOverlay();
        overlay?.querySelectorAll(".is-focus").forEach((el) => el.classList.remove("is-focus"));
        overlay?.querySelector('[data-seg-card="' + inp.dataset.segment + '"]')?.classList.add("is-focus");
        overlay?.querySelector('.body-region[data-segment="' + inp.dataset.segment + '"]')?.classList.add("is-focus");
        if (overlay) syncBodySilhouette(overlay);
        window.setTimeout(() => inp.scrollIntoView({ block: "center", behavior: "smooth" }), 250);
      });
      inp.addEventListener("blur", () => {
        const overlay = flowOverlay();
        if (!overlay) return;
        overlay.querySelector('[data-seg-card="' + inp.dataset.segment + '"]')?.classList.remove("is-focus");
        overlay.querySelector('.body-region[data-segment="' + inp.dataset.segment + '"]')?.classList.remove("is-focus");
        syncBodySilhouette(overlay);
      });
      inp.addEventListener("keydown", (ev) => {
        if (ev.key !== "Enter") return;
        ev.preventDefault();
        const next = inputs[i + 1];
        if (next) next.focus();
        else inp.blur();
      });
    });
    flowOverlay()!.querySelectorAll<HTMLInputElement>(".body-flow-optional-grid input").forEach((inp) => {
      inp.addEventListener("focus", () => window.setTimeout(() => inp.scrollIntoView({ block: "center", behavior: "smooth" }), 250));
    });
  }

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
      flow.step = 0;
      void render(root, state);
    });
  });

  root.querySelectorAll<HTMLButtonElement>('[data-action="body-flow-goto"]').forEach((btn) => {
    btn.addEventListener("click", () => {
      const flow = state.bodyCompFlow;
      if (!flow) return;
      captureFlowInputs();
      const target = btn.dataset.phase === "fat" ? 1 : 0;
      if (target === flow.step) return;
      // The fat step opens only once all 5 lean values are valid.
      if (target === 1 && validateBodyCompFlowPhase(flow, "lean") !== null) return;
      flow.error = null;
      flow.step = target;
      void render(root, state);
    });
  });

  root.querySelectorAll<HTMLButtonElement>('[data-action="body-flow-rating"]').forEach((btn) => {
    btn.addEventListener("click", () => {
      const flow = state.bodyCompFlow;
      if (!flow) return;
      captureFlowInputs();
      const seg = btn.dataset.segment as HumeSegment;
      const phase = flowPhase(flow);
      if (phase === "lean") {
        flow.leanIndicator[seg] = nextBodyCompRating(phase, flow.leanIndicator[seg] ?? "Standard") as HumeLeanIndicator;
        btn.textContent = RATING_LABELS[flow.leanIndicator[seg]] ?? flow.leanIndicator[seg];
      } else {
        flow.fatIndicator[seg] = nextBodyCompRating(phase, flow.fatIndicator[seg] ?? "Standard") as HumeFatIndicator;
        btn.textContent = RATING_LABELS[flow.fatIndicator[seg]] ?? flow.fatIndicator[seg];
      }
    });
  });

  root.querySelector<HTMLFormElement>('[data-form="body-flow"]')?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const flow = state.bodyCompFlow;
    if (!flow) return;
    captureFlowInputs();
    const phase = flowPhase(flow);
    const err = validateBodyCompFlowPhase(flow, phase);
    if (err) {
      flow.error = err;
      await render(root, state);
      return;
    }
    if (phase === "lean") {
      flow.error = null;
      flow.step = 1;
      await render(root, state);
      return;
    }
    const leanErr = validateBodyCompFlowPhase(flow, "lean");
    if (leanErr) {
      flow.error = leanErr;
      flow.step = 0;
      await render(root, state);
      return;
    }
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
    } catch (e) {
      flow.error = e instanceof Error ? e.message : "Could not save body composition entry.";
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
