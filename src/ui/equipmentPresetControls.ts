import type { EquipmentRecord } from "../db/schema.ts";
import {
  EQUIPMENT_PRESETS,
  formatLoadModesSummary,
  getLoadModes
} from "../equipment/homeGymPreset.ts";
import type { AppState } from "./state.ts";
import { icon } from "./icons.ts";
import { escapeHtml } from "./state.ts";

/** CL-44: compact preset dropdown placed on the right side of the Add Equipment button. */
export function renderEquipmentPresetSelect(): string {
  return `
    <select class="preset-select" data-action="load-equipment-preset" aria-label="Load equipment preset">
      <option value="" selected>Load Preset ▾</option>
      ${EQUIPMENT_PRESETS.map(
        (preset) => `<option value="${escapeHtml(preset.id)}">${escapeHtml(preset.label)}</option>`
      ).join("")}
    </select>
  `;
}

/** CL-43 & CL-44: shared Add Equipment form (Brand, Item Name, Model Number + Load Preset dropdown). */
export function renderAddEquipmentForm(state: AppState, formName: string): string {
  return `
    <form data-form="${escapeHtml(formName)}" class="form-grid equip-form">
      <label>Brand
        <input type="text" name="brand" placeholder="e.g. Rogue" />
      </label>
      <label>Item name *
        <input type="text" name="name" required placeholder="e.g. Adjustable Dumbbells" />
      </label>
      <label>Model number
        <input type="text" name="model_number" placeholder="e.g. RA2889-EBLACK-DC" />
      </label>
      <div class="equip-action-row" style="grid-column:1/-1">
        <button type="submit" class="btn">Add Equipment</button>
        ${renderEquipmentPresetSelect()}
      </div>
    </form>
    ${
      state.equipmentPresetMessage
        ? `<div class="chip ok preset-chip" role="status" data-preset-feedback>${icon("check")}${escapeHtml(state.equipmentPresetMessage)}</div>`
        : ""
    }
  `;
}

/** CL-43: clean equipment row formatting showing Brand, Item Name, Model Number, and preset load ranges. */
export function renderEquipmentList(
  equipment: EquipmentRecord[],
  removeAction: string,
  emptyMessage: string
): string {
  if (equipment.length === 0) {
    return `<p class="muted">${escapeHtml(emptyMessage)}</p>`;
  }
  return `<div class="list-stack">${equipment
    .map((eq) => {
      const metaParts: string[] = [];
      if (eq.brand) metaParts.push(escapeHtml(eq.brand));
      if (eq.model_number) metaParts.push(`Model ${escapeHtml(eq.model_number)}`);
      const loadModes = getLoadModes(eq);
      const loadSummary = loadModes
        ? `<div class="param-key equipment-load-modes" data-load-modes="${escapeHtml(
            loadModes.map((m) => m.id).join(" ")
          )}">${escapeHtml(formatLoadModesSummary(loadModes))}</div>`
        : eq.load_options_lb && eq.load_options_lb.length > 0
          ? `<div class="param-key">${eq.load_options_lb.join(", ")} lb</div>`
          : "";
      return `
        <div class="list-row">
          <div>
            <strong>${escapeHtml(eq.name)}</strong>
            ${metaParts.length > 0 ? `<div class="param-key">${metaParts.join(" · ")}</div>` : ""}
            ${loadSummary}
          </div>
          <button type="button" class="btn small danger" data-action="${escapeHtml(removeAction)}" data-id="${eq.id}">Remove</button>
        </div>
      `;
    })
    .join("")}</div>`;
}
