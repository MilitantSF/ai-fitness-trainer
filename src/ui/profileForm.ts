import { DEFAULT_AVAILABLE_DAYS_PER_WEEK } from "../onboarding/service.ts";
import { escapeHtml } from "./state.ts";

/** Raw Profile step values as entered, kept as strings so nothing is lost on a validation error (CL-13). */
export interface ProfileDraft {
  name: string;
  birth_date: string;
  height_ft: string;
  height_inch: string;
  weight_lb: string;
  sex: string;
  available_days_per_week: string;
}

export const HEIGHT_FEET_MIN = 4;
export const HEIGHT_FEET_MAX = 7;
export const DEFAULT_HEIGHT_IN = 70; // 5'10" starting position for the wheel

export function splitHeightInches(totalIn: number | null | undefined): { feet: number; inches: number } {
  const total =
    totalIn === null || totalIn === undefined || !Number.isFinite(totalIn)
      ? DEFAULT_HEIGHT_IN
      : Math.round(totalIn);
  const clamped = Math.min(HEIGHT_FEET_MAX * 12 + 11, Math.max(HEIGHT_FEET_MIN * 12, total));
  return { feet: Math.floor(clamped / 12), inches: clamped % 12 };
}

export function combineHeightFeetInches(feet: unknown, inches: unknown): number {
  const f = Number(feet);
  const i = Number(inches);
  if (!Number.isInteger(f) || !Number.isInteger(i)) return Number.NaN;
  return f * 12 + i;
}

export function formatHeightFeetInches(totalIn: number | null | undefined): string {
  if (totalIn === null || totalIn === undefined || !Number.isFinite(totalIn)) return "";
  const { feet, inches } = splitHeightInches(totalIn);
  return `${feet}'${inches}"`;
}

export function defaultProfileDraft(input: {
  name?: string | null;
  birth_date?: string | null;
  height_in?: number | null;
  weight_lb?: number | null;
  sex?: string | null;
  available_days_per_week?: number | null;
}): ProfileDraft {
  const h = splitHeightInches(input.height_in);
  const sex = input.sex === "male" || input.sex === "female" ? input.sex : "";
  return {
    name: input.name ?? "",
    birth_date: input.birth_date ?? "",
    height_ft: String(h.feet),
    height_inch: String(h.inches),
    weight_lb: input.weight_lb === null || input.weight_lb === undefined ? "" : String(input.weight_lb),
    sex,
    available_days_per_week: String(input.available_days_per_week ?? DEFAULT_AVAILABLE_DAYS_PER_WEEK)
  };
}

function wheelItems(kind: "ft" | "in", from: number, to: number, selected: string): string {
  const items: string[] = [];
  for (let v = from; v <= to; v++) {
    const label = kind === "ft" ? `${v}'` : `${v}"`;
    items.push(
      `<div class="wheel-item ${String(v) === selected ? "selected" : ""}" role="option" aria-selected="${
        String(v) === selected
      }" data-wheel-value="${v}">${label}</div>`
    );
  }
  return items.join("");
}

/** CL-10: feet + inches rolling wheel picker (scroll-snap wheels, click, and keyboard). */
export function renderHeightWheel(feet: string, inches: string): string {
  const total = combineHeightFeetInches(feet, inches);
  return `
    <div class="height-field">
      <span class="field-label" id="height-label">Height * <span class="height-readout" data-height-readout>${
        Number.isFinite(total) ? `${escapeHtml(feet)}'${escapeHtml(inches)}"` : ""
      }</span></span>
      <div class="height-wheels" role="group" aria-labelledby="height-label">
        <div class="wheel-col">
          <div class="wheel" data-wheel="ft" tabindex="0" role="listbox" aria-label="Height feet">
            <div class="wheel-pad" aria-hidden="true"></div>
            ${wheelItems("ft", HEIGHT_FEET_MIN, HEIGHT_FEET_MAX, feet)}
            <div class="wheel-pad" aria-hidden="true"></div>
          </div>
          <span class="wheel-caption">Feet</span>
        </div>
        <div class="wheel-col">
          <div class="wheel" data-wheel="in" tabindex="0" role="listbox" aria-label="Height inches">
            <div class="wheel-pad" aria-hidden="true"></div>
            ${wheelItems("in", 0, 11, inches)}
            <div class="wheel-pad" aria-hidden="true"></div>
          </div>
          <span class="wheel-caption">Inches</span>
        </div>
        <div class="wheel-highlight" aria-hidden="true"></div>
      </div>
      <input type="hidden" name="height_ft" value="${escapeHtml(feet)}" />
      <input type="hidden" name="height_inch" value="${escapeHtml(inches)}" />
      <input type="hidden" name="height_in" value="${Number.isFinite(total) ? total : ""}" />
    </div>
  `;
}
