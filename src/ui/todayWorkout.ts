/** What Home and the Workout tab both need to show, start or replace today's workout. */
import { FALLBACK_SLOTS } from "../db/enums.ts";
import type { WorkoutPlanRecord } from "../db/schema.ts";
import type { WorkoutPlanPayload } from "../plans/types.ts";
import { bottomSheet } from "./components.ts";
import { escapeHtml, type AppState } from "./state.ts";
import type { TodayAction } from "./weekView.ts";

/** "full body" / "safe_standard" → "Full Body" / "Safe Standard". */
export function titleWords(text: string): string {
  return text.replace(/_/g, " ").replace(/\b[a-z]/g, (c) => c.toUpperCase());
}

/** "open" means there is nothing to start: a rest day, or today is already done. */
export function resolveTodayAction(day: {
  inProgress: boolean;
  restDay: boolean;
  completed: boolean;
  scheduledRest: boolean;
  needsLiveGeneration: boolean;
  planRecord: Pick<WorkoutPlanRecord, "id" | "state">;
  busy: boolean;
}): TodayAction {
  if (day.inProgress) return { kind: "resume" };
  const { id, state } = day.planRecord;
  if (day.restDay || day.completed || state === "completed" || id === undefined) return { kind: "open" };
  if (day.needsLiveGeneration && !day.scheduledRest) return { kind: "generate", busy: day.busy };
  return { kind: "start", planId: id };
}

/** One row per exercise: name, sets and reps, load. */
export function exerciseSummaryRows(payload: WorkoutPlanPayload): string {
  return payload.exercises
      .map(
        (ex) => `
        <li class="summary-ex">${(() => {
          const workingSets = ex.sets.filter((st) => st.set_type !== "warmup");
          const ref = workingSets[0] ?? ex.sets[0];
          const warm = workingSets.length > 0 ? ex.sets.length - workingSets.length : 0;
          const load =
            ex.load_basis === "bodyweight" ? "Bodyweight" : (ref?.load ?? 0) > 0 ? `${ref!.load} lb` : "Choose load";
          return `
            <span class="summary-name">${escapeHtml(ex.movement_name)}${
              warm > 0 ? `<span class="summary-tag">+ ${warm} warm-up set${warm === 1 ? "" : "s"}</span>` : ""
            }</span>
            <span class="summary-sets">${workingSets.length || ex.sets.length} × ${ref?.rep_min ?? 8}–${ref?.rep_max ?? 10}</span>
            <span class="summary-load">${load}</span>`;
        })()}
        </li>
      `
      )
      .join("");
}

export function renderFallbackSheet(state: AppState): string {
  return state.fallbackMenuOpen
    ? bottomSheet({
        id: "fallback",
        title: "Other Workout Options",
        closeAction: "close-fallback-menu",
        body: `
        <p>Built strictly from your owned equipment and history. Never calls Grok.</p>
        <label class="stacked-field" style="margin:0 0 10px">Workout type
          <select data-action="change-fallback-slot">
            ${FALLBACK_SLOTS.map(
              (slot) =>
                `<option value="${slot}" ${state.fallbackSlot === slot ? "selected" : ""}>${titleWords(slot)}</option>`
            ).join("")}
          </select>
        </label>
        <div class="list-stack">
          ${state.fallbackCandidates
            .map(
              (c) => `
              <div class="list-row">
                <div>
                  <strong>${escapeHtml(c.label)}</strong>
                  <div class="param-key">${escapeHtml(titleWords(c.tier))} · ${escapeHtml(c.subtitle)}</div>
                </div>
                <button class="btn small primary" data-action="start-fallback" data-candidate-id="${escapeHtml(c.id)}">Start</button>
              </div>
            `
            )
            .join("")}
        </div>
      `
      })
    : "";
}
