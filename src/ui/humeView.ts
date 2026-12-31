import {
  HUME_FAT_INDICATORS,
  HUME_LEAN_INDICATORS,
  HUME_SEGMENTS,
  type HumeFatIndicator,
  type HumeLeanIndicator,
  type HumeSegment
} from "../db/enums.ts";
import type { HumeEntryInput, HumeEntryWithSegments, HumeSegmentInput } from "../data/hume.ts";
import { deltaPill } from "./charts.ts";
import { icon } from "./icons.ts";
import { escapeHtml, formatFriendlyDate } from "./state.ts";

function segSlug(seg: HumeSegment): string {
  return seg.toLowerCase().replace(/\s+/g, "_");
}

interface HumeMetric {
  label: string;
  unit: string;
  value: (e: HumeEntryWithSegments["entry"]) => number | null;
}

const HUME_METRICS: HumeMetric[] = [
  { label: "Body Fat", unit: "%", value: (e) => e.body_fat_pct },
  { label: "Lean Mass", unit: "lb", value: (e) => e.lean_mass },
  { label: "Skeletal Muscle", unit: "lb", value: (e) => e.skeletal_muscle_mass },
  { label: "Visceral Fat", unit: "", value: (e) => e.visceral_fat },
  { label: "BMR", unit: "kcal", value: (e) => e.bmr }
];

/**
 * Renders the 5 main Hume Pod metrics ONLY (body fat %, lean mass, skeletal muscle mass,
 * visceral fat, BMR). Raw segmental data is stored locally but never shown on the main display.
 * With a previous entry, each tile also shows the change since it.
 */
export function renderHumeSummaryMetrics(
  item: HumeEntryWithSegments,
  previous: HumeEntryWithSegments | null = null
): string {
  const e = item.entry;
  const tiles = HUME_METRICS.map((m) => {
    const value = m.value(e);
    const previousValue = previous ? m.value(previous.entry) : null;
    const change =
      value != null && previousValue != null
        ? deltaPill(value - previousValue, (d) => String(Math.round(d * 10) / 10), "since the previous entry")
        : "";
    const display = value == null ? "—" : `${value}${m.unit ? ` <small>${m.unit}</small>` : ""}`;
    return `<div class="metric-tile"><dt>${m.label}</dt><dd>${display}</dd>${change}</div>`;
  }).join("");
  const count = e.bmr == null ? 4 : 5;
  return `
    <dl class="metric-tiles hume-metrics-grid">${tiles}</dl>
    <div class="param-key" style="margin-top:8px">${escapeHtml(formatFriendlyDate(e.measured_at))} · ${
      e.is_partial ? `${count} main metrics` : `${count} metrics and 5 segments`
    }</div>
  `;
}

/** In a sheet the form drops its own card, title and close button. */
export function renderHumeEntryForm(
  editing: HumeEntryWithSegments | null = null,
  opts: { inSheet?: boolean } = {}
): string {
  const e = editing?.entry ?? null;
  const segByName = new Map(editing?.segments.map((s) => [s.segment, s]) ?? []);

  const segmentRows = HUME_SEGMENTS.map((seg) => {
    const slug = segSlug(seg);
    const existing = segByName.get(seg);
    const leanOpts = HUME_LEAN_INDICATORS.map(
      (ind) => `<option value="${ind}" ${(existing?.lean_indicator ?? "Standard") === ind ? "selected" : ""}>${ind}</option>`
    ).join("");
    const fatOpts = HUME_FAT_INDICATORS.map(
      (ind) => `<option value="${ind}" ${(existing?.fat_indicator ?? "Standard") === ind ? "selected" : ""}>${ind}</option>`
    ).join("");
    return [
      '<fieldset class="hume-seg-row">',
      `<legend>${escapeHtml(seg)}</legend>`,
      '<div class="hume-seg-inputs">',
      `<label>Lean (lb)<input type="number" step="0.1" min="0" name="seg_${slug}_lean_lb" value="${existing ? existing.lean_lb : ""}" placeholder="lb" /></label>`,
      `<label>Lean Level<select name="seg_${slug}_lean_ind">${leanOpts}</select></label>`,
      `<label>Fat (%)<input type="number" step="0.1" min="0" max="90" name="seg_${slug}_fat_pct" value="${existing ? existing.fat_pct : ""}" placeholder="%" /></label>`,
      `<label>Fat Level<select name="seg_${slug}_fat_ind">${fatOpts}</select></label>`,
      "</div>",
      "</fieldset>"
    ].join("\n");
  }).join("\n");

  return [
    `<form${opts.inSheet ? "" : ' class="card" style="border-color:var(--accent-line)"'} data-form="hume-entry" data-edit-id="${e?.id ?? ""}">`,
    ...(opts.inSheet
      ? []
      : [
          '<div class="row-between">',
          `<h3>${e ? "Edit Hume Pod Entry" : "Log Weekly Hume Pod"}</h3>`,
          `<button type="button" class="icon-btn" data-action="close-hume-editor" aria-label="Close">${icon("close")}</button>`,
          "</div>"
        ]),
    "<p>Enter your main body composition metrics. BMR and weight are optional. Segmental data is stored locally for history and trends.</p>",
    '<div class="form-grid" style="margin-top:8px">',
    `<label>Body Fat (%) *<input type="number" step="0.1" min="2" max="75" required name="body_fat_pct" value="${e ? e.body_fat_pct : ""}" placeholder="e.g. 16.5" /></label>`,
    `<label>Lean Mass (lb) *<input type="number" step="0.1" min="1" required name="lean_mass" value="${e ? e.lean_mass : ""}" placeholder="e.g. 158.2" /></label>`,
    `<label>Skeletal Muscle Mass (lb) *<input type="number" step="0.1" min="1" required name="skeletal_muscle_mass" value="${e ? e.skeletal_muscle_mass : ""}" placeholder="e.g. 92.4" /></label>`,
    `<label>Visceral Fat *<input type="number" step="0.1" min="0" required name="visceral_fat" value="${e ? e.visceral_fat : ""}" placeholder="e.g. 6" /></label>`,
    `<label>BMR (kcal)<input type="number" step="1" min="500" name="bmr" value="${e?.bmr ?? ""}" placeholder="e.g. 1920" /></label>`,
    `<label>Weight (lb)<input type="number" step="0.1" min="50" max="600" name="weight_lb" value="${e?.weight_lb ?? ""}" placeholder="50–600 lb" /></label>`,
    "</div>",
    `<details style="margin-top:10px" ${editing && editing.segments.length > 0 ? "open" : ""}>`,
    "<summary>Segmental Breakdown (Right Arm, Left Arm, Torso, Right Leg, Left Leg)</summary>",
    `<div class="hume-segments-wrap" style="margin-top:8px">${segmentRows}</div>`,
    "</details>",
    '<div class="btn-row" style="margin-top:12px">',
    `<button type="submit" class="btn primary">${e ? "Update Hume Entry" : "Save Hume Entry"}</button>`,
    '<button type="button" class="btn" data-action="close-hume-editor">Cancel</button>',
    "</div>",
    "</form>"
  ].join("\n");
}

export function parseHumeFormData(fd: FormData): HumeEntryInput {
  const num = (k: string): number => Number(String(fd.get(k) ?? "").trim());
  const optNum = (k: string): number | null => {
    const raw = String(fd.get(k) ?? "").trim();
    if (!raw) return null;
    return Number(raw);
  };

  const segments: HumeSegmentInput[] = [];
  for (const seg of HUME_SEGMENTS) {
    const slug = segSlug(seg);
    const leanRaw = String(fd.get(`seg_${slug}_lean_lb`) ?? "").trim();
    const fatRaw = String(fd.get(`seg_${slug}_fat_pct`) ?? "").trim();
    if (leanRaw !== "" && fatRaw !== "") {
      segments.push({
        segment: seg,
        lean_lb: Number(leanRaw),
        lean_indicator: String(fd.get(`seg_${slug}_lean_ind`) ?? "Standard") as HumeLeanIndicator,
        fat_pct: Number(fatRaw),
        fat_indicator: String(fd.get(`seg_${slug}_fat_ind`) ?? "Standard") as HumeFatIndicator
      });
    }
  }

  return {
    weight_lb: optNum("weight_lb"),
    body_fat_pct: num("body_fat_pct"),
    lean_mass: num("lean_mass"),
    skeletal_muscle_mass: num("skeletal_muscle_mass"),
    visceral_fat: num("visceral_fat"),
    bmr: optNum("bmr"),
    segments: segments.length > 0 ? segments : null
  };
}
