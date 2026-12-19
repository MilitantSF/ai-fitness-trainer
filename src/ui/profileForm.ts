import { DEFAULT_AVAILABLE_DAYS_PER_WEEK } from "../onboarding/service.ts";
import { escapeHtml } from "./state.ts";
import {
  getSplitOptionsForDays,
  resolvePreferredSplit,
  splitAfterDaysChange
} from "../plans/splits.ts";

/** Raw Profile step values as entered, kept as strings so nothing is lost on a validation error (CL-13). */
export interface ProfileDraft {
  name: string;
  birth_date: string;
  height_ft: string;
  height_inch: string;
  weight_lb: string;
  sex: string;
  available_days_per_week: string;
  preferred_split?: string;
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
  preferred_split?: string | null;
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
    available_days_per_week: String(input.available_days_per_week ?? DEFAULT_AVAILABLE_DAYS_PER_WEEK),
    preferred_split: resolvePreferredSplit(
      input.available_days_per_week ?? DEFAULT_AVAILABLE_DAYS_PER_WEEK,
      input.preferred_split
    )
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

/** CL-52: Training Split selector showing only the options for the selected training days per week. */
export function renderSplitSelector(days: string | number | null | undefined, selected: string | null | undefined): string {
  const n = Number(days);
  const dayCount = Number.isFinite(n) && n > 0 ? n : DEFAULT_AVAILABLE_DAYS_PER_WEEK;
  const key = resolvePreferredSplit(dayCount, selected);
  const options = getSplitOptionsForDays(dayCount)
    .map(
      (o) =>
        '<option value="' + escapeHtml(o.key) + '" ' + (o.key === key ? "selected" : "") + '>' + escapeHtml(o.label) +
          (o.key === "adaptive" ? "" : " — " + escapeHtml(o.description)) +
        "</option>"
    )
    .join("");
  return '<label data-split-field>Training Split<select name="preferred_split" data-split-select>' + options + '</select></label>';
}

/** CL-52: repopulate split options in place when Training Days per Week changes (keeps other typed values). */
export function wireSplitSelector(root: HTMLElement): void {
  const form = root.querySelector<HTMLFormElement>('[data-form="onb-profile"]');
  if (!form) return;
  const daysInput = form.querySelector<HTMLInputElement>('input[name="available_days_per_week"]');
  const select = form.querySelector<HTMLSelectElement>("select[data-split-select]");
  if (!daysInput || !select) return;
  let lastDays = daysInput.value;
  const refresh = () => {
    const raw = daysInput.value.trim();
    const n = Number(raw);
    if (!raw || !Number.isInteger(n) || n < 3 || n > 6) return;
    if (raw === lastDays) return;
    lastDays = raw;
    const next = splitAfterDaysChange(n, select.value);
    const tmp = document.createElement("div");
    tmp.innerHTML = renderSplitSelector(n, next);
    const fresh = tmp.querySelector<HTMLSelectElement>("select[data-split-select]");
    if (fresh) select.innerHTML = fresh.innerHTML;
    select.value = next;
  };
  daysInput.addEventListener("input", refresh);
  daysInput.addEventListener("change", refresh);
}
