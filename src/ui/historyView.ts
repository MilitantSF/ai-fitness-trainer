import { listCompletedWorkouts, loadWorkoutSession } from "../logging/logger.ts";
import { listHumeEntriesWithSegments } from "../data/hume.ts";
import { renderHumeEntryForm, renderHumeSummaryMetrics } from "./humeView.ts";
import { brandMark, emptyState } from "./components.ts";
import { icon, iconBadge, type IconName } from "./icons.ts";
import { escapeHtml, formatFriendlyDate, type AppState } from "./state.ts";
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
  const [logs, humeEntries] = await Promise.all([
    listCompletedWorkouts(state.db),
    listHumeEntriesWithSegments(state.db)
  ]);
  const editingHume =
    state.humeEditorOpen && state.humeEditId
      ? humeEntries.find((h) => h.entry.id === state.humeEditId) ?? null
      : null;
  const [latestHume, ...olderHume] = humeEntries;
  const editButton = (id: number | undefined) =>
    `<button type="button" class="btn small" data-action="edit-hume-entry" data-id="${id}">Edit</button><button type="button" class="btn small" data-action="delete-hume-entry" data-id="${id}">Delete</button>`;
  const humeSection = `
    <div class="card" data-hume-history>
      <div class="card-head">
        <h2>Hume Pod</h2>
        <button type="button" class="btn small" data-action="open-hume-editor">Log Entry</button>
      </div>
      ${
        latestHume
          ? `${renderHumeSummaryMetrics(latestHume, olderHume[0] ?? null)}
            <div class="btn-row">${editButton(latestHume.entry.id)}</div>`
          : "<p>No Hume Pod entries recorded yet.</p>"
      }
      ${olderHume
        .slice(0, 5)
        .map(
          (h, i) => `
        <details class="fold" data-persist-open="hume-${h.entry.id}">
          <summary>${escapeHtml(formatFriendlyDate(h.entry.measured_at))}</summary>
          ${renderHumeSummaryMetrics(h, olderHume[i + 1] ?? null)}
          <div class="btn-row">${editButton(h.entry.id)}</div>
        </details>
      `
        )
        .join("")}
    </div>
    ${state.humeEditorOpen && editingHume ? renderHumeEntryForm(editingHume) : ""}
  `;
  if (logs.length === 0) {
    return `
      <h2 class="screen-title">Workout History</h2>
      <div class="card">
        ${emptyState("No workouts yet", "Finish your calibration or today's workout and it will show up here.", "data-history-empty")}
      </div>
      ${humeSection}
    `;
  }

  const badges = await loadPrBadgeIndex(state.db);

  const cards: string[] = [];
  let currentMonth = "";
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
                <div class="set-inputs set-columns" aria-hidden="true"><span>Set</span><span>Load</span><span>Reps</span><span>RPE</span><span></span></div>
                ${m.sets
                  .map(
                    (s) => `
                    <form class="set-row ${s.set_type === "warmup" ? "set-warmup" : ""}" data-form="history-edit-set" data-log-id="${log.id}" data-uuid="${s.client_uuid}" data-mov-id="${m.movement.id}">
                      <div class="set-inputs">
                        <span class="set-num">${s.set_number}</span>
                        <input type="number" inputmode="decimal" name="load" step="0.5" min="0" value="${s.load}" aria-label="Set ${s.set_number} load" />
                        <input type="number" inputmode="numeric" name="reps" step="1" min="0" max="100" value="${s.reps}" aria-label="Set ${s.set_number} reps" />
                        <select name="rpe" aria-label="Set ${s.set_number} RPE">${renderRpeOptions(s.rpe)}</select>
                        <button type="submit" class="icon-btn" aria-label="Save set ${s.set_number}">${icon("save")}</button>
                      </div>
                      ${
                        s.pain_flag || badges.prSetUuids.has(s.client_uuid)
                          ? `<div class="set-meta">${badges.prSetUuids.has(s.client_uuid) ? prPill : ""}${
                              s.pain_flag ? `<span class="badge rigid">Pain ${s.pain_rating ?? "?"}/10</span>` : ""
                            }</div>`
                          : ""
                      }
                    </form>
                  `
                  )
                  .join("")}
              </div>
            `
            )
            .join("")}
        </div>
      `;
    }

    const month = new Date(log.date + "T12:00:00Z").toLocaleDateString("en-US", {
      month: "long",
      year: "numeric",
      timeZone: "UTC"
    });
    if (month !== currentMonth) {
      currentMonth = month;
      cards.push(`<h3 class="month-title">${month}</h3>`);
    }

    cards.push(`
      <article class="card history-card">
        <button type="button" class="history-row" data-action="toggle-history" data-id="${log.id}" aria-expanded="${isExpanded}">
          <span class="history-row-main">
            <strong>${escapeHtml(formatFriendlyDate(log.date))}</strong>
            <span class="badge soft">${escapeHtml(historyKindLabel(log.kind))}</span>
            ${log.stop_reason ? `<span class="badge rigid">Stopped: ${escapeHtml(log.stop_reason.replace(/_/g, " "))}</span>` : ""}
            ${log.session_rpe ? `<span class="badge">RPE ${formatRpe(log.session_rpe)}</span>` : ""}
          </span>
          ${icon("chevron", "row-chevron")}
        </button>
        ${log.notes ? `<p class="history-note">${escapeHtml(log.notes)}</p>` : ""}
        ${detailHtml}
      </article>
    `);
  }

  return `
    <h2 class="screen-title">Workout History</h2>
    ${cards.join("")}
    ${humeSection}
  `;
}

const HISTORY_KIND_LABELS: Record<string, string> = {
  prescribed: "AI Plan",
  fallback: "Built-in",
  unplanned: "Unplanned",
  calibration: "Calibration"
};

export function historyKindLabel(kind: string): string {
  return HISTORY_KIND_LABELS[kind] ?? kind.replace(/_/g, " ");
}

const prPill = '<span class="pr-pill" data-pr-badge title="Beat a previous best">PR</span>';

const PR_CATEGORY_LABELS: Record<PrCategory, string> = {
  upper: "Upper",
  lower: "Lower",
  core: "Core",
  cardio: "Cardio"
};

const PR_EMPTY_TEXT: Record<PrCategory, string> = {
  upper: "No upper-body records yet. Log presses, rows, pull-ups or curls to start.",
  lower: "No lower-body records yet. Log squats, deadlifts, lunges or leg press to start.",
  core: "No core records yet. Log planks, crunches or carries to start.",
  cardio: "No cardio records yet. Your longest sessions will show here. Warm-ups are not counted."
};

const PR_CATEGORY_ICONS: Record<PrCategory, IconName> = {
  upper: "dumbbell",
  lower: "legs",
  core: "core",
  cardio: "heart"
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

function renderPrRow(rec: PersonalRecord, expanded: boolean, category: PrCategory): string {
  const key = escapeHtml(rec.key);
  return `
    <div class="pr-item ${expanded ? "is-expanded" : ""}">
      <button type="button" class="pr-row" data-action="toggle-pr" data-key="${key}" data-pr-row="${key}" aria-expanded="${
        expanded ? "true" : "false"
      }">
        ${iconBadge(PR_CATEGORY_ICONS[category])}
        <span class="pr-row-name">${escapeHtml(rec.exercise)}</span>
        <span class="pr-row-stat">${escapeHtml(rec.headline)}</span>
        ${icon("chevron", "row-chevron")}
      </button>
      ${expanded ? renderPrDetail(rec) : ""}
    </div>
  `;
}

/** CL-62: PR Log rendered on its own bottom-navigation PRs tab. */
export async function renderPrsView(state: AppState): Promise<string> {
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
      ? `<div class="empty-state" data-pr-empty="${category}">${brandMark()}<p>${PR_EMPTY_TEXT[category]}</p></div>`
      : `<div class="pr-list">${records.map((r) => renderPrRow(r, state.expandedPrKey === r.key, category)).join("")}</div>`;
  return `
    <div class="card pr-card">
      <h2>Personal Records</h2>
      <div class="segmented pr-tabs glass" role="tablist" aria-label="PR categories" data-pr-tabs>
        ${tabs}
      </div>
      ${list}
    </div>
  `;
}
