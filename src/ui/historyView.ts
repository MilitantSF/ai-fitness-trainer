import { listCompletedWorkouts, loadWorkoutSession } from "../logging/logger.ts";
import { listHumeEntriesWithSegments } from "../data/hume.ts";
import { renderHumeEntryForm, renderHumeSummaryMetrics } from "./humeView.ts";
import { escapeHtml, type AppState } from "./state.ts";
import { formatRpe, renderRpeOptions } from "../rpe.ts";

export async function renderHistoryView(state: AppState): Promise<string> {
  const [logs, humeEntries] = await Promise.all([
    listCompletedWorkouts(state.db),
    listHumeEntriesWithSegments(state.db)
  ]);
  const editingHume =
    state.humeEditorOpen && state.humeEditId
      ? humeEntries.find((h) => h.entry.id === state.humeEditId) ?? null
      : null;
  const humeSection = `
    <div class="card">
      <div class="row-between">
        <h2>Hume Pod Body Composition</h2>
        <button type="button" class="btn small" data-action="open-hume-editor">Log Entry</button>
      </div>
      ${
        humeEntries.length === 0
          ? "<p>No Hume Pod entries recorded yet.</p>"
          : humeEntries
              .slice(0, 6)
              .map(
                (h) => `
              <div class="history-mov" style="margin-top:8px">
                <div class="row-between">
                  <strong>${escapeHtml(h.entry.measured_at.slice(0, 10))}</strong>
                  <button type="button" class="btn small" data-action="edit-hume-entry" data-id="${h.entry.id}">Edit</button>
                </div>
                ${renderHumeSummaryMetrics(h)}
              </div>
            `
              )
              .join("")
      }
    </div>
    ${state.humeEditorOpen ? renderHumeEntryForm(editingHume) : ""}
  `;
  if (logs.length === 0) {
    return `
      <div class="card">
        <h2>Workout History</h2>
        <p>No completed workouts yet. Complete your calibration or today's workout to start building your workout history.</p>
      </div>
      ${humeSection}
    `;
  }

  const cards: string[] = [];
  for (const log of logs) {
    const isExpanded = state.expandedHistoryLogId === log.id;
    let detailHtml = "";
    if (isExpanded && log.id !== undefined) {
      const full = await loadWorkoutSession(state.db, log.id);
      detailHtml = `
        <div class="history-detail">
          ${full.movements
            .map(
              (m) => `
              <div class="history-mov">
                <strong>${escapeHtml(m.movement.movement_name)}</strong>
                ${m.movement.too_easy ? '<span class="badge override">Too Easy</span>' : ""}
                ${m.movement.skipped ? '<span class="badge">Skipped</span>' : ""}
                ${
                  m.movement.pain_flag_area
                    ? `<span class="badge rigid">Pain: ${escapeHtml(m.movement.pain_flag_area)} (${m.movement.pain_rating ?? "?"}/10)</span>`
                    : ""
                }
                <div class="sets-stack" style="margin-top:6px">
                  ${m.sets
                    .map(
                      (s) => `
                      <form class="set-edit-row" data-form="history-edit-set" data-log-id="${log.id}" data-uuid="${s.client_uuid}" data-mov-id="${m.movement.id}">
                        <span class="param-key">#${s.set_number}</span>
                        <input type="number" name="load" step="0.5" min="0" value="${s.load}" aria-label="Load" style="width:74px;min-height:36px" />
                        <input type="number" name="reps" step="1" min="0" max="100" value="${s.reps}" aria-label="Reps" style="width:62px;min-height:36px" />
                        <select name="rpe" aria-label="RPE" style="min-height:36px">${renderRpeOptions(s.rpe)}</select>
                        ${s.pain_flag ? `<span class="badge rigid">Pain ${s.pain_rating ?? ""}/10</span>` : ""}
                        <button type="submit" class="btn small">Save</button>
                      </form>
                    `
                    )
                    .join("")}
                </div>
              </div>
            `
            )
            .join("")}
        </div>
      `;
    }

    cards.push(`
      <article class="card">
        <div class="row-between">
          <div>
            <strong>${escapeHtml(log.date)}</strong>
            <span class="badge soft">${escapeHtml(log.kind)}</span>
            ${log.stop_reason ? `<span class="badge rigid">stopped: ${escapeHtml(log.stop_reason)}</span>` : ""}
            ${log.session_rpe ? `<span class="badge">RPE ${formatRpe(log.session_rpe)}</span>` : ""}
          </div>
          <button class="btn small" data-action="toggle-history" data-id="${log.id}">${
            isExpanded ? "Hide" : "Inspect / Edit"
          }</button>
        </div>
        ${log.notes ? `<p style="margin-top:6px">${escapeHtml(log.notes)}</p>` : ""}
        ${detailHtml}
      </article>
    `);
  }

  return `
    <div class="card">
      <h2>Workout History</h2>
      <p>Tap any workout to inspect sets, overrides, and pain flags. Edits update your workout history, and pain flags stay until you rate the area as feeling good again.</p>
    </div>
    ${cards.join("")}
    ${humeSection}
  `;
}
