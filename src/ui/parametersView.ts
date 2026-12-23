import { PARAMETER_GROUPS } from "../db/enums.ts";
import {
  getParameterChanges,
  getParameterSnapshots,
  type EffectiveParameter
} from "../parameters/engine.ts";
import { escapeHtml, type AppState } from "./state.ts";

export async function renderParametersView(state: AppState): Promise<string> {
  const [changes, snapshots] = await Promise.all([
    getParameterChanges(state.db),
    getParameterSnapshots(state.db)
  ]);

  const groupOptions = [
    `<option value="ALL" ${state.selectedParamGroup === "ALL" ? "selected" : ""}>All groups (52)</option>`,
    ...PARAMETER_GROUPS.map(
      (grp) =>
        `<option value="${escapeHtml(grp)}" ${state.selectedParamGroup === grp ? "selected" : ""}>${escapeHtml(grp)}</option>`
    )
  ].join("");

  const filtered =
    state.selectedParamGroup === "ALL"
      ? state.parameters
      : state.parameters.filter((p) => p.definition.grp === state.selectedParamGroup);

  const grouped = new Map<string, EffectiveParameter[]>();
  for (const item of filtered) {
    const list = grouped.get(item.definition.grp) ?? [];
    list.push(item);
    grouped.set(item.definition.grp, list);
  }

  let sectionsHtml = "";
  for (const [grp, items] of grouped) {
    sectionsHtml += `<h3 class="param-group-title">${escapeHtml(grp)} (${items.length})</h3>`;
    for (const item of items) {
      const def = item.definition;
      const msg = state.paramMessages[def.key];
      const step = def.value_type === "integer" || def.unit === "rpe" ? "1" : "any";

      sectionsHtml += `
        <article class="param-card" data-param-key="${escapeHtml(def.key)}">
          <div class="param-header">
            <div>
              <div class="param-label">#${def.sort_order} ${escapeHtml(def.label)}</div>
              <div class="param-key">${escapeHtml(def.key)}</div>
            </div>
            <div class="badges">
              <span class="badge ${def.kind}">${def.kind}</span>
              <span class="badge">${def.enforcement}</span>
              ${item.is_overridden ? '<span class="badge override">edited</span>' : ""}
            </div>
          </div>
          <p class="param-desc">${escapeHtml(def.description)}</p>
          <div class="param-controls">
            <input
              type="number"
              step="${step}"
              value="${item.value}"
              aria-label="${escapeHtml(def.label)} value"
              data-input-value="${escapeHtml(def.key)}"
            />
            <span class="param-key">${escapeHtml(def.unit)}</span>
            <label class="toggle-wrap">
              <input
                type="checkbox"
                ${item.enabled ? "checked" : ""}
                data-input-enabled="${escapeHtml(def.key)}"
              />
              <span>${def.kind === "rigid" ? "Always on (rigid)" : item.enabled ? "On" : "Off (null)"}</span>
            </label>
            <button class="btn small primary" data-action="save-param" data-key="${escapeHtml(def.key)}">
              Save
            </button>
            <button
              class="btn small"
              data-action="reset-param"
              data-key="${escapeHtml(def.key)}"
              ${item.is_overridden ? "" : "disabled"}
            >
              Reset
            </button>
          </div>
          <div class="param-meta">
            Default: ${def.default_value} ${escapeHtml(def.unit)} (${def.default_on ? "On" : "Off"}) ·
            Bounds: ${def.min_value}–${def.max_value} (${def.value_type})${
              def.key === "min_training_days" ? " · Can't be more than your training days per week" : ""
            }
          </div>
          ${
            msg
              ? `<div class="${msg.type === "error" ? "inline-error" : "inline-ok"}">${escapeHtml(msg.text)}</div>`
              : ""
          }
        </article>
      `;
    }
  }

  const historyLines =
    changes.length === 0
      ? "No parameter edits recorded yet."
      : changes
          .map(
            (c) =>
              `[${c.changed_at}] ${c.key}: ${c.old_value} (${c.old_enabled ? "on" : "off"}) -> ${c.new_value} (${c.new_enabled ? "on" : "off"})${c.reason ? ` — ${c.reason}` : ""}`
          )
          .join("\n");

  const snapshotLines = snapshots
    .map((s) => `v${s.version} @ ${s.created_at} (${s.snapshot_json.length} chars)`)
    .join("\n");

  return `
    <div class="card">
      <div class="card-head">
        <h2>Training Preferences</h2>
        <span class="chip" aria-label="Settings version ${state.parametersVersion}">v${state.parametersVersion}</span>
      </div>
      <div style="margin-top:8px">
        <select style="width:100%" data-action="filter-group" aria-label="Filter parameter group">
          ${groupOptions}
        </select>
      </div>
      <details class="fold" data-persist-open="param-history">
        <summary><span>Change History</span><span class="fold-count">${changes.length}</span></summary>
        <p>Recent edits:</p>
        <div class="mono-list">${escapeHtml(historyLines)}</div>
        <p style="margin-top:10px">Stored snapshots: ${snapshots.length}</p>
        <div class="mono-list">${escapeHtml(snapshotLines)}</div>
      </details>
    </div>
    ${sectionsHtml}
  `;
}
