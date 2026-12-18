import { BODY_AREAS, INJURY_SEVERITIES, INJURY_STATUSES } from "../db/enums.ts";
import {
  BODY_AREA_LABELS,
  findPainToInjurySuggestions,
  listInjuries
} from "../injuries/injuries.ts";
import { escapeHtml, type AppState } from "./state.ts";

export async function renderInjuriesView(state: AppState): Promise<string> {
  const [injuries, suggestions] = await Promise.all([
    listInjuries(state.db),
    findPainToInjurySuggestions(state.db)
  ]);

  const suggestionHtml =
    suggestions.length > 0
      ? `
      <div class="banner warn">
        <strong>Suggested Injury Flags (from repeated pain reports)</strong>
        ${suggestions
          .map(
            (s) => `
            <div class="banner-row" style="margin-top:6px">
              <span>${escapeHtml(BODY_AREA_LABELS[s.body_area])} (${s.report_count} reports, latest ${s.latest_date})</span>
              <button class="btn small primary" data-action="accept-pain-injury" data-area="${s.body_area}">Add Injury</button>
            </div>
          `
          )
          .join("")}
      </div>
    `
      : "";

  const cardsHtml =
    injuries.length === 0
      ? '<div class="card"><p>No injuries recorded. Add one below if needed.</p></div>'
      : injuries
          .map((inj) => {
            const historyLines =
              inj.rating_history.length === 0
                ? "No 1–10 ratings recorded yet."
                : inj.rating_history
                    .map((r) => `[${r.rated_at}] ${r.pain_rating}/10 (${r.context})`)
                    .join("\n");

            return `
              <article class="card">
                <div class="row-between">
                  <div>
                    <h3>${escapeHtml(BODY_AREA_LABELS[inj.body_area])}</h3>
                    <div class="badges" style="margin-top:4px">
                      <span class="badge ${inj.status === "resolved" ? "" : "rigid"}">${inj.status}</span>
                      <span class="badge">${inj.severity}</span>
                      <span class="badge">source: ${inj.source}</span>
                    </div>
                  </div>
                  <select data-action="change-injury-status" data-id="${inj.id}" aria-label="Injury status">
                    ${INJURY_STATUSES.map(
                      (st) => `<option value="${st}" ${inj.status === st ? "selected" : ""}>${st}</option>`
                    ).join("")}
                  </select>
                </div>
                ${inj.description ? `<p style="margin-top:8px">${escapeHtml(inj.description)}</p>` : ""}
                ${
                  inj.restrictions.length > 0
                    ? `<div class="param-key">Restrictions: ${escapeHtml(inj.restrictions.join(", "))}</div>`
                    : ""
                }
                <div style="margin-top:10px">
                  <div class="param-key">Re-rate (1 = worst, 10 = fully recovered). <strong>9 or 10 will clear injury.</strong></div>
                  <div class="rating-strip">
                    ${Array.from({ length: 10 }, (_, idx) => {
                      const score = idx + 1;
                      const cls = score >= 9 ? "clear-score" : score >= 7 ? "mod-score" : "";
                      return `<button class="rate-btn ${cls}" data-action="rate-injury" data-id="${inj.id}" data-score="${score}" data-ctx="pre_workout">${score}</button>`;
                    }).join("")}
                  </div>
                </div>
                <details>
                  <summary>Rating History (${inj.rating_history.length})</summary>
                  <div class="mono-list">${escapeHtml(historyLines)}</div>
                </details>
              </article>
            `;
          })
          .join("");

  return `
    ${suggestionHtml}
    <form class="card" data-form="add-manual-injury">
      <h2>Add Injury</h2>
      <p>Injury notes are only suggestions. They never stop you from working out.</p>
      <div class="form-grid">
        <label>Body area *
          <select name="body_area" required>
            ${BODY_AREAS.map((a) => `<option value="${a}">${escapeHtml(BODY_AREA_LABELS[a])}</option>`).join("")}
          </select>
        </label>
        <label>Severity *
          <select name="severity" required>
            ${INJURY_SEVERITIES.map((s) => `<option value="${s}">${s}</option>`).join("")}
          </select>
        </label>
        <label style="grid-column:1/-1">Description (optional)
          <input type="text" name="description" placeholder="Details…" />
        </label>
        <label style="grid-column:1/-1">Restrictions (optional, comma-separated)
          <input type="text" name="restrictions" placeholder="e.g. Avoid deep flexion" />
        </label>
      </div>
      <div class="btn-row">
        <button type="submit" class="btn primary">Save Injury</button>
      </div>
    </form>
    ${cardsHtml}
  `;
}
