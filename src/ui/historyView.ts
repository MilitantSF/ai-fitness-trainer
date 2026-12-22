import { listCompletedWorkouts, loadWorkoutSession } from "../logging/logger.ts";
import { listHumeEntriesWithSegments } from "../data/hume.ts";
import { renderHumeEntryForm, renderHumeSummaryMetrics } from "./humeView.ts";
import { escapeHtml, type AppState } from "./state.ts";
import { formatRpe, renderRpeOptions } from "../rpe.ts";
import {
  loadPersonalRecords,
  loadPrBadgeIndex,
  recordsForCategory,
  PR_CATEGORIES,
  type PersonalRecord,
  type PrCategory,
  type ResistanceRecord
} from "../services/personalRecords.ts";

export async function renderHistoryView(state: AppState): Promise<string> {
  const view = state.historyView ?? "workouts";
  const toggle = renderHistoryToggle(view);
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
  if (view === "prs") {
    return `${toggle}${await renderPrLog(state)}${humeSection}`;
  }

  if (logs.length === 0) {
    return `
      ${toggle}
      <div class="card">
        <h2>Workout History</h2>
        <p>No completed workouts yet. Complete your calibration or today's workout to start building your workout history.</p>
      </div>
      ${humeSection}
    `;
  }

  const badges = await loadPrBadgeIndex(state.db);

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
                        ${badges.prSetUuids.has(s.client_uuid) ? prPill : ""}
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
    ${toggle}
    <div class="card">
      <h2>Workout History</h2>
      <p>Tap any workout to inspect sets, overrides, and pain flags. Edits update your workout history, and pain flags stay until you rate the area as feeling good again.</p>
    </div>
    ${cards.join("")}
    ${humeSection}
  `;
}

const prPill = '<span class="pr-pill" data-pr-badge title="Beat a previous best">PR</span>';

/** CL-62: segmented Workouts | PRs toggle at the top of History. */
function renderHistoryToggle(view: "workouts" | "prs"): string {
  const btn = (key: "workouts" | "prs", label: string) =>
    `<button type="button" class="seg-btn ${view === key ? "active" : ""}" data-action="history-view" data-view="${key}" aria-pressed="${
      view === key ? "true" : "false"
    }">${label}</button>`;
  return `
    <div class="segmented history-toggle" role="group" aria-label="History view" data-history-toggle>
      ${btn("workouts", "Workouts")}
      ${btn("prs", "PRs")}
    </div>
  `;
}

const PR_CATEGORY_LABELS: Record<PrCategory, string> = {
  upper: "Upper",
  lower: "Lower",
  core: "Core",
  cardio: "Cardio"
};

const PR_EMPTY_TEXT: Record<PrCategory, string> = {
  upper: "No upper-body records yet. Log working sets for presses, rows, pull-ups, curls, and similar movements to start your PR Log.",
  lower: "No lower-body records yet. Log working sets for squats, deadlifts, lunges, leg press, and similar movements to start your PR Log.",
  core: "No core records yet. Log working sets for planks, crunches, Pallof presses, carries, and similar movements to start your PR Log.",
  cardio: "No cardio records yet. Cardio sessions you log will show your longest duration here. Warm-ups are not counted."
};

function fmtNum(n: number): string {
  return String(Math.round(n * 10) / 10);
}

function detailRow(label: string, value: string, date?: string): string {
  return `<div class="pr-detail-row"><span class="pr-detail-label">${label}</span><span class="pr-detail-value">${escapeHtml(
    value
  )}${date ? ` <span class="pr-detail-date">${escapeHtml(date)}</span>` : ""}</span></div>`;
}

function renderPrDetail(rec: PersonalRecord): string {
  const rows: string[] = [];
  if (rec.kind === "cardio") {
    if (rec.bestMinutes) rows.push(detailRow("Longest Duration", `${fmtNum(rec.bestMinutes.minutes)} min`, rec.bestMinutes.date));
    rows.push(detailRow("Sessions Logged", String(rec.sessions)));
    return `<div class="pr-detail" data-pr-detail="${escapeHtml(rec.key)}">${rows.join("")}</div>`;
  }
  const r: ResistanceRecord = rec;
  if (r.mode === "weighted") {
    if (r.heaviest) rows.push(detailRow("Heaviest Set", `${fmtNum(r.heaviest.load)} lb × ${r.heaviest.reps}`, r.heaviest.date));
    if (r.estOneRepMax) {
      rows.push(detailRow("Est. 1RM", `${fmtNum(r.estOneRepMax.value)} lb`, r.estOneRepMax.date));
    } else if (r.estOneRepMaxUnavailable) {
      rows.push(detailRow("Est. 1RM", "Not estimated (all sets over 12 reps)"));
    }
    if (r.bestVolume) {
      rows.push(
        detailRow(
          "Best Set Volume",
          `${fmtNum(r.bestVolume.volume)} lb (${fmtNum(r.bestVolume.load)} lb × ${r.bestVolume.reps})`,
          r.bestVolume.date
        )
      );
    }
  } else if (r.maxReps) {
    rows.push(detailRow("Most Reps in a Set", `${r.maxReps.reps} reps`, r.maxReps.date));
  }
  const milestones =
    r.milestones.length === 0
      ? '<div class="pr-detail-row"><span class="pr-detail-label">Recent PRs</span><span class="pr-detail-value pr-muted">Baseline set. Beat it in a later session to record a PR.</span></div>'
      : `<div class="pr-milestones"><div class="pr-detail-label">Recent PRs</div>${r.milestones
          .map(
            (m) =>
              `<div class="pr-milestone"><span>${escapeHtml(m.label)}</span><span class="pr-detail-date">${escapeHtml(
                m.date
              )}</span></div>`
          )
          .join("")}</div>`;
  return `<div class="pr-detail" data-pr-detail="${escapeHtml(rec.key)}">${rows.join("")}${milestones}</div>`;
}

function renderPrRow(rec: PersonalRecord, expanded: boolean): string {
  const key = escapeHtml(rec.key);
  return `
    <div class="pr-item ${expanded ? "is-expanded" : ""}">
      <button type="button" class="pr-row" data-action="toggle-pr" data-key="${key}" data-pr-row="${key}" aria-expanded="${
        expanded ? "true" : "false"
      }">
        <span class="pr-row-name">${escapeHtml(rec.exercise)}</span>
        <span class="pr-row-stat">${escapeHtml(rec.headline)}</span>
        <span class="pr-chevron" aria-hidden="true">${expanded ? "▾" : "▸"}</span>
      </button>
      ${expanded ? renderPrDetail(rec) : ""}
    </div>
  `;
}

/** CL-62: PR Log with exactly four category tabs (Upper, Lower, Core, Cardio) and compact expandable rows. */
async function renderPrLog(state: AppState): Promise<string> {
  const category: PrCategory = state.prCategory ?? "upper";
  const records = recordsForCategory(await loadPersonalRecords(state.db), category);
  const tabs = PR_CATEGORIES.map(
    (c) =>
      `<button type="button" class="seg-btn ${category === c ? "active" : ""}" data-action="pr-category" data-category="${c}" role="tab" aria-selected="${
        category === c ? "true" : "false"
      }">${PR_CATEGORY_LABELS[c]}</button>`
  ).join("");
  const list =
    records.length === 0
      ? `<p class="pr-empty" data-pr-empty="${category}">${PR_EMPTY_TEXT[category]}</p>`
      : `<div class="pr-list">${records.map((r) => renderPrRow(r, state.expandedPrKey === r.key)).join("")}</div>`;
  return `
    <div class="card pr-card">
      <h2>Personal Records</h2>
      <div class="segmented pr-tabs" role="tablist" aria-label="PR categories" data-pr-tabs>
        ${tabs}
      </div>
      ${list}
    </div>
  `;
}
