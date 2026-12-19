import type { AppState } from "./state.ts";
import { escapeHtml } from "./state.ts";
import { HOME_GYM_PRESET } from "../equipment/homeGymPreset.ts";

/** CL-22: shared one-tap preset control for the Equipment onboarding step and Settings. */
export function renderHomeGymPresetControls(state: AppState): string {
  return `
    <div class="preset-controls">
      <button type="button" class="btn" data-action="load-home-gym-preset">Load Home Gym Preset</button>
      <span class="param-key">Adds your ${HOME_GYM_PRESET.length} researched home gym items in one tap. You can edit or remove any of them.</span>
      ${
        state.equipmentPresetMessage
          ? `<div class="inline-ok" role="status" data-preset-feedback>${escapeHtml(state.equipmentPresetMessage)}</div>`
          : ""
      }
    </div>
  `;
}
