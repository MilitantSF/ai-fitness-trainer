import { DEFAULT_AVAILABLE_DAYS_PER_WEEK } from "../onboarding/service.ts";
import { escapeHtml } from "./state.ts";
import { COVERAGE_GROUP_LABELS } from "../onboarding/goals.ts";
import type { CoverageGroup } from "../db/enums.ts";
import { buildWeeklyFixtureSkeleton, targetsBelowTwice } from "../plans/schedule.ts";
import {
  SPLIT_ADDONS,
  SPLIT_ADDON_LABELS,
  WEEKDAYS,
  automaticLayout,
  buildSplitKey,
  getSplitDefinition,
  layoutProblem,
  normalizeSplitDayCount,
  parseSplitAddons,
  resolvePreferredSplit,
  sessionNames,
  type SplitAddon,
  type Weekday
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
  /** Comma-separated weekdays in session order, or "" for automatic. */
  weekday_layout?: string;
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
  weekday_layout?: readonly string[] | null;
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
    ),
    weekday_layout: (input.weekday_layout ?? []).join(",")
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

export interface SplitFieldsInput {
  days: string | number | null | undefined;
  split: string | null | undefined;
  /** Weekday per session, or null/empty for automatic days. */
  layout?: readonly string[] | null;
  targets?: readonly CoverageGroup[];
  /** Onboarding leaves weekdays out: they are automatic, and the Home calendar moves them. */
  hideWeekdays?: boolean;
}

const WEEKDAY_NAMES: Record<Weekday, string> = {
  mon: "Monday", tue: "Tuesday", wed: "Wednesday", thu: "Thursday", fri: "Friday", sat: "Saturday", sun: "Sunday"
};

export function parseLayout(raw: string | null | undefined): string[] | null {
  const parts = (raw ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return parts.length > 0 ? parts : null;
}

/**
 * CL-52: training split and weekday controls. PPL is always the base, so 3 and 6 days show a
 * plain summary, and 4 and 5 days add a menu for each extra day.
 */
export function renderSplitFields(input: SplitFieldsInput): string {
  const n = normalizeSplitDayCount(Number(input.days) || DEFAULT_AVAILABLE_DAYS_PER_WEEK);
  const key = resolvePreferredSplit(n, input.split);
  const addons = parseSplitAddons(key) ?? [];
  const targets = input.targets ?? [];
  const hide = input.hideWeekdays === true;
  const custom = !hide && input.layout && input.layout.length === n ? [...input.layout] : null;
  const problem = custom ? layoutProblem(n, custom) : null;
  const def = getSplitDefinition(n, key, { targets, layout: custom });
  const auto = getSplitDefinition(n, key, { targets });

  const addonMenus = addons
    .map(
      (a, i) =>
        `<label>Day ${i + 4} add-on<select data-addon="${i}" aria-label="Day ${i + 4} add-on">${SPLIT_ADDONS.map(
          (o) => `<option value="${o}" ${o === a ? "selected" : ""}>${escapeHtml(SPLIT_ADDON_LABELS[o])}</option>`
        ).join("")}</select></label>`
    )
    .join("");
  const names = sessionNames(n, key);
  const weekdayMenus = hide
    ? ""
    : `<label>Usual weekdays<select data-layout-mode aria-label="Usual weekdays">
      <option value="auto" ${custom ? "" : "selected"}>Automatic (${escapeHtml(auto.description.replace(/: [^,]+/g, ""))})</option>
      <option value="custom" ${custom ? "selected" : ""}>Choose my days</option>
    </select></label>
    <p class="param-key" data-week-tip>These repeat every week. To move workouts in the current week only, tap the calendar on Home.</p>`;
  const dayMenus = custom
    ? names
        .map(
          (name, i) =>
            `<label>${escapeHtml(name)}<select data-session-day="${i}" aria-label="${escapeHtml(name)} day">${WEEKDAYS.map(
              (wd) => `<option value="${wd}" ${custom[i] === wd ? "selected" : ""}>${WEEKDAY_NAMES[wd]}</option>`
            ).join("")}</select></label>`
        )
        .join("")
    : "";
  const short = problem || hide
    ? []
    : targetsBelowTwice(buildWeeklyFixtureSkeleton("2026-01-05", n, key, targets, custom), targets);

  return `<div class="split-fields" data-split-field data-days="${n}" data-targets="${targets.join(",")}"${hide ? " data-hide-weekdays" : ""}>
    <input type="hidden" name="preferred_split" value="${escapeHtml(key)}" />
    ${hide ? "" : `<input type="hidden" name="weekday_layout" value="${custom ? custom.join(",") : ""}" />`}
    <div class="split-summary"><span class="field-label">Training Split</span>
      <strong data-split-label>${escapeHtml(def.label)}</strong>
      ${problem ? "" : `<span class="param-key" data-split-summary>${escapeHtml(
        hide ? names.map((s) => s.replace(/^Day \d: /, "")).join(", ") : def.description
      )}</span>`}
    </div>
    ${addonMenus}
    ${weekdayMenus}
    ${dayMenus}
    ${problem ? `<p class="inline-error" role="alert" data-layout-problem>${escapeHtml(problem)}</p>` : ""}
    ${
      short.length > 0
        ? `<p class="param-key" data-layout-note>With these days, ${escapeHtml(
            short.map((g) => COVERAGE_GROUP_LABELS[g]).join(" and ")
          )} fits one hard session a week instead of two.${custom ? " Automatic days fit more." : ""}</p>`
        : ""
    }
  </div>`;
}

/** Keeps the split controls in step with each other and with the days-per-week field. */
export function wireSplitSelector(root: HTMLElement): void {
  root.querySelectorAll<HTMLElement>("[data-split-field]").forEach((field) => {
    const form = field.closest("form");
    if (!form) return;
    const daysInput = form.querySelector<HTMLInputElement>('input[name="available_days_per_week"]');
    const redraw = (days: string, addons: SplitAddon[], layout: string[] | null) => {
      const current = form.querySelector<HTMLElement>("[data-split-field]");
      if (!current) return;
      const targets = (current.dataset.targets ?? "").split(",").filter(Boolean) as CoverageGroup[];
      const tmp = document.createElement("div");
      tmp.innerHTML = renderSplitFields({ days, split: buildSplitKey(Number(days), addons), layout, targets, hideWeekdays: current.hasAttribute("data-hide-weekdays") });
      const fresh = tmp.querySelector<HTMLElement>("[data-split-field]");
      if (fresh) current.replaceWith(fresh);
    };
    const read = () => {
      const current = form.querySelector<HTMLElement>("[data-split-field]")!;
      const pick = (sel: string) => [...current.querySelectorAll<HTMLSelectElement>(sel)].map((s) => s.value);
      const mode = current.querySelector<HTMLSelectElement>("[data-layout-mode]")?.value;
      const days = current.dataset.days ?? "3";
      const addons = pick("select[data-addon]") as SplitAddon[];
      const targets = (current.dataset.targets ?? "").split(",").filter(Boolean) as CoverageGroup[];
      const chosen = pick("select[data-session-day]");
      // Switching to custom starts from the automatic days.
      return { days, addons, layout: mode === "custom" ? (chosen.length > 0 ? chosen : automaticLayout(Number(days), targets)) : null };
    };
    form.addEventListener("change", (ev) => {
      if (!(ev.target as HTMLElement).closest("[data-split-field]")) return;
      const { days, addons, layout } = read();
      redraw(days, addons, layout);
    });
    const onDays = () => {
      const n = Number(daysInput!.value);
      if (!Number.isInteger(n) || n < 3 || n > 6) return;
      const { days, addons } = read();
      // The day count changes how many sessions there are, so weekday choices start over.
      if (String(n) !== days) redraw(String(n), addons, null);
    };
    daysInput?.addEventListener("input", onDays);
    daysInput?.addEventListener("change", onDays);
  });
}

/** Tells the user when a schedule edit starts. Empty when edits apply right away. */
export function renderWeekLockNote(
  change: { starts_on: string; label: string; description: string } | null,
  locked: boolean
): string {
  if (!locked) return "";
  return `<p class="muscle-helper" data-week-lock>This week is already planned, so its days stay as they are. ${
    change
      ? `Your new layout starts Monday, ${escapeHtml(formatShortDate(change.starts_on))}: ${escapeHtml(change.description)}.`
      : "Changes to your split or weekdays start next Monday."
  }</p>`;
}

export function formatShortDate(iso: string): string {
  return new Date(iso + "T12:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}
