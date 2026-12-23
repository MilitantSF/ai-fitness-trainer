import { BODY_AREAS, INJURY_SEVERITIES, INJURY_STATUSES, type InjurySource } from "../db/enums.ts";
import type { InjuryRecord } from "../db/schema.ts";
import {
  BODY_AREA_LABELS,
  findPainToInjurySuggestions,
  listInjuries
} from "../injuries/injuries.ts";
import { injuryRatingStrip, noticeRow } from "./components.ts";
import { escapeHtml, formatFriendlyDate, type AppState } from "./state.ts";

const SOURCE_LABELS: Record<InjurySource, string> = {
  onboarding: "Onboarding",
  pain_flag: "Pain reports",
  manual: "Added by you"
};

const RATING_CONTEXT_LABELS: Record<string, string> = {
  pre_workout: "Injury check",
  set: "During a set"
};

function renderInjuryCard(inj: InjuryRecord): string {
  const area = BODY_AREA_LABELS[inj.body_area];
  const history = [...inj.rating_history].reverse();
  return `
    <article class="card" data-injury="${inj.id}">
      <div class="injury-head">
        <div>
          <h3>${escapeHtml(area)}</h3>
          <div class="badges">
            <span class="severity-bar ${inj.severity}"><i></i><i></i><i></i><span>${inj.severity}</span></span>
            <span class="chip">${SOURCE_LABELS[inj.source]}</span>
          </div>
        </div>
        <select data-action="change-injury-status" data-id="${inj.id}" aria-label="${escapeHtml(area)} status">
          ${INJURY_STATUSES.map(
            (st) => `<option value="${st}" ${inj.status === st ? "selected" : ""}>${st.charAt(0).toUpperCase() + st.slice(1)}</option>`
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
        <div class="param-key">1 = worst, 10 = recovered. 9 or 10 clears it.</div>
        ${injuryRatingStrip(inj.id, area)}
      </div>
      <details class="fold" data-persist-open="injury-${inj.id}">
        <summary><span>Rating History</span><span class="fold-count">${history.length}</span></summary>
        ${
          history.length === 0
            ? '<p>No ratings recorded yet.</p>'
            : `<ol class="timeline">${history
                .map(
                  (r) =>
                    `<li><span>${escapeHtml(formatFriendlyDate(r.rated_at))} <span class="muted">${escapeHtml(
                      RATING_CONTEXT_LABELS[r.context] ?? r.context
                    )}</span></span><strong>${r.pain_rating}/10</strong></li>`
                )
                .join("")}</ol>`
        }
      </details>
    </article>
  `;
}

const ADD_INJURY_FORM = `
  <form class="card" data-form="add-manual-injury">
    <h2>Add Injury</h2>
    <p class="card-helper">Injury notes are only suggestions. They never stop you from working out.</p>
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
      <label style="grid-column:1/-1">Description
        <input type="text" name="description" placeholder="Optional details" />
      </label>
      <label style="grid-column:1/-1">Restrictions
        <input type="text" name="restrictions" placeholder="Optional, separated by commas" />
      </label>
    </div>
    <div class="btn-row">
      <button type="submit" class="btn primary">Save Injury</button>
      <button type="button" class="btn" data-action="close-injury-form">Cancel</button>
    </div>
  </form>
`;

export async function renderInjuriesView(state: AppState): Promise<string> {
  const [injuries, suggestions] = await Promise.all([
    listInjuries(state.db),
    findPainToInjurySuggestions(state.db)
  ]);
  const current = injuries.filter((inj) => inj.status !== "resolved");
  const resolved = injuries.filter((inj) => inj.status === "resolved");

  const suggestionHtml = suggestions
    .map((s) =>
      noticeRow({
        level: "warn",
        key: `suggest-${s.body_area}`,
        title: `Repeated pain: ${BODY_AREA_LABELS[s.body_area]}`,
        detail: `${s.report_count} reports, latest ${formatFriendlyDate(s.latest_date)}.`,
        actions: `<button class="btn small primary" data-action="accept-pain-injury" data-area="${s.body_area}">Add Injury</button>`
      })
    )
    .join("");

  return `
    <h2 class="screen-title">Injuries</h2>
    ${suggestionHtml}
    ${
      state.injuryFormOpen
        ? ADD_INJURY_FORM
        : '<button type="button" class="btn full-btn" data-action="open-injury-form">+ Add Injury</button>'
    }
    ${
      current.length > 0
        ? `<h3 class="month-title">Active</h3>${current.map(renderInjuryCard).join("")}`
        : `<div class="card"><p style="text-align:center">${
            injuries.length === 0 ? "No injuries recorded." : "No active injuries."
          }</p></div>`
    }
    ${
      resolved.length > 0
        ? `<details class="fold" data-persist-open="injuries-resolved" data-resolved>
            <summary><span>Resolved</span><span class="fold-count">${resolved.length}</span></summary>
            ${resolved.map(renderInjuryCard).join("")}
          </details>`
        : ""
    }
  `;
}
