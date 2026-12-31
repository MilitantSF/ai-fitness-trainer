import {
  HUME_FAT_INDICATORS,
  HUME_LEAN_INDICATORS,
  HUME_SEGMENTS,
  type HumeFatIndicator,
  type HumeLeanIndicator,
  type HumeSegment
} from "../db/enums.ts";
import {
  deriveTotalLeanMass,
  type HumeEntryInput,
  type HumeEntryWithSegments,
  type HumeSegmentInput
} from "../data/hume.ts";
import { deltaPill } from "./charts.ts";
import { icon } from "./icons.ts";
import { escapeHtml, formatFriendlyDate, type BodyCompFlowState } from "./state.ts";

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
 * Renders the 5 main Hume Pod metrics (body fat %, lean mass, skeletal muscle mass,
 * visceral fat, BMR). Missing optional values render cleanly as "—".
 * With a previous entry, each tile also shows the change since it when both values exist.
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
  const count = HUME_METRICS.filter((m) => m.value(e) != null).length;
  return `
    <dl class="metric-tiles hume-metrics-grid">${tiles}</dl>
    <div class="param-key" style="margin-top:8px">${escapeHtml(formatFriendlyDate(e.measured_at))} · ${
      e.is_partial ? `${count} main metric${count === 1 ? "" : "s"}` : `${count} metric${count === 1 ? "" : "s"} and 5 segments`
    }</div>
  `;
}

/** Classic form kept for editing existing Hume entries (including legacy entries without segments). */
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
          `<h3>${e ? "Edit Hume Pod Entry" : "Log Body Composition"}</h3>`,
          `<button type="button" class="icon-btn" data-action="close-hume-editor" aria-label="Close">${icon("close")}</button>`,
          "</div>"
        ]),
    "<p>Lean mass is required (or derived from all 5 lean segments). Body fat, skeletal muscle, visceral fat, BMR, and weight are optional.</p>",
    '<div class="form-grid" style="margin-top:8px">',
    `<label>Lean Mass (lb) *<input type="number" step="0.1" min="1" required name="lean_mass" value="${e ? e.lean_mass : ""}" placeholder="e.g. 158.2" /></label>`,
    `<label>Body Fat (%)<input type="number" step="0.1" min="2" max="75" name="body_fat_pct" value="${e?.body_fat_pct ?? ""}" placeholder="e.g. 16.5" /></label>`,
    `<label>Skeletal Muscle Mass (lb)<input type="number" step="0.1" min="1" name="skeletal_muscle_mass" value="${e?.skeletal_muscle_mass ?? ""}" placeholder="e.g. 92.4" /></label>`,
    `<label>Visceral Fat<input type="number" step="0.1" min="0" name="visceral_fat" value="${e?.visceral_fat ?? ""}" placeholder="e.g. 6" /></label>`,
    `<label>BMR (kcal)<input type="number" step="1" min="500" name="bmr" value="${e?.bmr ?? ""}" placeholder="e.g. 1920" /></label>`,
    `<label>Weight (lb)<input type="number" step="0.1" min="50" max="600" name="weight_lb" value="${e?.weight_lb ?? ""}" placeholder="50–600 lb" /></label>`,
    "</div>",
    `<details style="margin-top:10px" ${editing && editing.segments.length > 0 ? "open" : ""}>`,
    "<summary>Segmental Breakdown (Right Arm, Left Arm, Torso, Right Leg, Left Leg)</summary>",
    `<div class="hume-segments-wrap" style="margin-top:8px">${segmentRows}</div>`,
    "</details>",
    '<div class="btn-row" style="margin-top:12px">',
    `<button type="submit" class="btn primary">${e ? "Update Entry" : "Save Entry"}</button>`,
    '<button type="button" class="btn" data-action="close-hume-editor">Cancel</button>',
    "</div>",
    "</form>"
  ].join("\n");
}

export function parseHumeFormData(fd: FormData): HumeEntryInput {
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
    body_fat_pct: optNum("body_fat_pct"),
    lean_mass: optNum("lean_mass"),
    skeletal_muscle_mass: optNum("skeletal_muscle_mass"),
    visceral_fat: optNum("visceral_fat"),
    bmr: optNum("bmr"),
    segments: segments.length > 0 ? segments : null
  };
}

/** Creates an initial state for the full-screen Body Composition body-map entry flow. */
export function createBodyCompFlowState(editing: HumeEntryWithSegments | null = null): BodyCompFlowState {
  const segByName = new Map(editing?.segments.map((s) => [s.segment, s]) ?? []);
  const lean = {} as Record<HumeSegment, string>;
  const leanIndicator = {} as Record<HumeSegment, HumeLeanIndicator>;
  const fat = {} as Record<HumeSegment, string>;
  const fatIndicator = {} as Record<HumeSegment, HumeFatIndicator>;
  for (const seg of HUME_SEGMENTS) {
    const existing = segByName.get(seg);
    lean[seg] = existing ? String(existing.lean_lb) : "";
    leanIndicator[seg] = existing?.lean_indicator ?? "Standard";
    fat[seg] = existing ? String(existing.fat_pct) : "";
    fatIndicator[seg] = existing?.fat_indicator ?? "Standard";
  }
  const e = editing?.entry ?? null;
  return {
    step: 0,
    editId: e?.id ?? null,
    lean,
    leanIndicator,
    fat,
    fatIndicator,
    body_fat_pct: e?.body_fat_pct != null ? String(e.body_fat_pct) : "",
    skeletal_muscle_mass: e?.skeletal_muscle_mass != null ? String(e.skeletal_muscle_mass) : "",
    visceral_fat: e?.visceral_fat != null ? String(e.visceral_fat) : "",
    bmr: e?.bmr != null ? String(e.bmr) : "",
    weight_lb: e?.weight_lb != null ? String(e.weight_lb) : "",
    error: null
  };
}

/** Derives total lean mass from the 5 lean segments in the flow state (or null if incomplete). */
export function flowDerivedLeanMass(flow: BodyCompFlowState): number | null {
  const vals = HUME_SEGMENTS.map((seg) => {
    const raw = flow.lean[seg].trim();
    return raw === "" ? Number.NaN : Number(raw);
  });
  if (vals.some((v) => !Number.isFinite(v) || v < 0)) return null;
  const total = deriveTotalLeanMass(vals.map((lean_lb) => ({ lean_lb })));
  return total > 0 ? total : null;
}

/** Converts a completed BodyCompFlowState into a HumeEntryInput ready for saveHumeEntry / updateHumeEntry. */
export function bodyCompFlowToInput(flow: BodyCompFlowState): HumeEntryInput {
  const opt = (raw: string): number | null => {
    const t = raw.trim();
    return t === "" ? null : Number(t);
  };
  const segments: HumeSegmentInput[] = HUME_SEGMENTS.map((seg) => ({
    segment: seg,
    lean_lb: Number(flow.lean[seg].trim()),
    lean_indicator: flow.leanIndicator[seg] ?? "Standard",
    fat_pct: Number(flow.fat[seg].trim()),
    fat_indicator: flow.fatIndicator[seg] ?? "Standard"
  }));
  const derivedLean = deriveTotalLeanMass(segments);
  return {
    lean_mass: derivedLean,
    body_fat_pct: opt(flow.body_fat_pct),
    skeletal_muscle_mass: opt(flow.skeletal_muscle_mass),
    visceral_fat: opt(flow.visceral_fat),
    bmr: opt(flow.bmr),
    weight_lb: opt(flow.weight_lb),
    segments
  };
}

/** Continuous front-view silhouette, figure facing the viewer: viewer's left is the figure's right (R). */
const BODY_OUTLINE =
  "M100 8 C114 8 122 19 122 33 C122 44 118 52 112 56 L112 64 C118 68 130 70 142 73 C154 76 160 84 162 96 C166 116 170 140 173 160 C175 174 176 184 174 192 C172 199 164 200 161 193 C158 184 157 172 155 160 C153 146 150 128 146 114 C143 106 141 104 140 112 C139 128 138 146 137 160 C136 176 134 186 132 196 C131 206 136 214 137 226 C138 250 137 276 135 300 C133 324 131 344 130 360 C130 368 133 372 136 376 C138 380 132 383 124 382 C118 381 116 376 116 368 C116 350 115 326 114 304 C113 282 112 262 108 246 C106 238 102 238 100 246 C98 262 97 282 96 304 C95 326 94 350 94 368 C94 376 92 381 86 382 C78 383 72 380 74 376 C77 372 80 368 80 360 C79 344 77 324 75 300 C73 276 72 250 73 226 C74 214 79 206 78 196 C76 186 74 176 73 160 C72 146 71 128 70 112 C69 104 67 106 64 114 C60 128 57 146 55 160 C53 172 52 184 49 193 C46 200 38 199 36 192 C34 184 35 174 37 160 C40 140 44 116 48 96 C50 84 56 76 68 73 C80 70 92 68 98 64 L98 56 C92 52 88 44 88 33 C88 19 96 8 100 8 Z";

/** Segment regions as clip areas of the one silhouette (figure coordinates). */
const BODY_REGIONS: Record<HumeSegment, string> = {
  "Right Arm": "M0 0 L84 0 L84 71 Q72 84 70.5 108 Q69 150 68 206 L0 206 Z",
  "Left Arm": "M116 0 L200 0 L200 206 L132 206 Q131 150 129.5 108 Q128 84 116 71 Z",
  Torso: "M84 0 L116 0 L116 71 Q128 84 129.5 108 Q131 150 132 206 L132 222 L68 222 L68 206 Q69 150 70.5 108 Q72 84 84 71 Z",
  "Right Leg": "M0 220 L100 220 L100 400 L0 400 Z",
  "Left Leg": "M100 220 L200 220 L200 400 L100 400 Z"
};

/** Where each leader line meets the silhouette, and which side its card sits on. */
export const BODY_ANCHORS: Record<HumeSegment, { x: number; y: number; side: "left" | "right" | "top" }> = {
  "Right Arm": { x: 55, y: 112, side: "left" },
  "Left Arm": { x: 155, y: 112, side: "right" },
  Torso: { x: 105, y: 120, side: "top" },
  "Right Leg": { x: 86, y: 300, side: "left" },
  "Left Leg": { x: 114, y: 300, side: "right" }
};

const SEG_SHORT: Record<HumeSegment, string> = {
  "Right Arm": "R Arm",
  "Left Arm": "L Arm",
  Torso: "Torso",
  "Right Leg": "R Leg",
  "Left Leg": "L Leg"
};

const RATING_SHORT: Record<string, string> = {
  "Very Low": "V. Low",
  Low: "Low",
  Standard: "Std",
  High: "High",
  "Very High": "V. High"
};

export type BodyCompFlowPhase = "lean" | "fat";

export function bodyCompFlowPhase(flow: BodyCompFlowState): BodyCompFlowPhase {
  return flow.step === 1 ? "fat" : "lean";
}

function segmentValueProblem(phase: BodyCompFlowPhase, seg: HumeSegment, raw: string): string | null {
  const t = raw.trim();
  const v = t === "" ? Number.NaN : Number(t);
  if (phase === "lean") {
    return !Number.isFinite(v) || v < 0 ? "Enter a lean mass in lb for " + seg + "." : null;
  }
  return !Number.isFinite(v) || v < 0 || v > 90 ? "Enter a fat % from 0 to 90 for " + seg + "." : null;
}

/** True when one segment value on the given step is a usable number. */
export function isBodyCompSegmentValid(phase: BodyCompFlowPhase, seg: HumeSegment, raw: string): boolean {
  return segmentValueProblem(phase, seg, raw) === null;
}

/** Validates every segment on a step (lean or fat). Continue/Complete stay disabled until this returns null. */
export function validateBodyCompFlowPhase(flow: BodyCompFlowState, phase: BodyCompFlowPhase): string | null {
  const values = phase === "lean" ? flow.lean : flow.fat;
  for (const seg of HUME_SEGMENTS) {
    const problem = segmentValueProblem(phase, seg, values[seg] ?? "");
    if (problem) return problem;
  }
  if (phase === "lean" && (flowDerivedLeanMass(flow) ?? 0) <= 0) {
    return "Total lean mass across the 5 segments must be greater than 0.";
  }
  return null;
}

/** Next rating in the cycle for a segment's optional indicator. */
export function nextBodyCompRating(phase: BodyCompFlowPhase, current: string): string {
  const list: readonly string[] = phase === "lean" ? HUME_LEAN_INDICATORS : HUME_FAT_INDICATORS;
  const i = list.indexOf(current);
  return list[(i + 1) % list.length]!;
}

const BODY_TINTS = ["empty", "filled", "focus"] as const;
type BodyTint = (typeof BODY_TINTS)[number];

function bodyTints(flow: BodyCompFlowState, phase: BodyCompFlowPhase): Record<HumeSegment, BodyTint> {
  const values = phase === "lean" ? flow.lean : flow.fat;
  return Object.fromEntries(
    HUME_SEGMENTS.map((seg) => [seg, isBodyCompSegmentValid(phase, seg, values[seg] ?? "") ? "filled" : "empty"])
  ) as Record<HumeSegment, BodyTint>;
}

/** Paint each highlight state as one union, so equally tinted segments form one continuous shape. */
export function syncBodySilhouette(root: HTMLElement): void {
  const figure = root.querySelector<SVGSVGElement>(".body-figure");
  if (!figure) return;
  for (const tint of BODY_TINTS) {
    const segments = HUME_SEGMENTS.filter((seg) => {
      const region = figure.querySelector('.body-region[data-segment="' + seg + '"]');
      const current: BodyTint = region?.classList.contains("is-focus")
        ? "focus"
        : region?.classList.contains("is-filled")
          ? "filled"
          : "empty";
      return current === tint;
    });
    const clip = figure.querySelector('#body-tint-' + tint);
    const paint = figure.querySelector('[data-body-tint="' + tint + '"]');
    if (!clip || !paint) continue;
    clip.replaceChildren(...segments.map((seg) => {
      const p = document.createElementNS("http://www.w3.org/2000/svg", "path");
      p.setAttribute("d", BODY_REGIONS[seg]);
      return p;
    }));
    if (segments.length === 0 || segments.length === HUME_SEGMENTS.length) paint.removeAttribute("clip-path");
    else paint.setAttribute("clip-path", "url(#body-tint-" + tint + ")");
    if (segments.length === 0) paint.setAttribute("display", "none");
    else paint.removeAttribute("display");
  }
}

function renderBodySilhouette(flow: BodyCompFlowState, phase: BodyCompFlowPhase): string {
  const tints = bodyTints(flow, phase);
  const clips = BODY_TINTS.map(
    (tint) => '<clipPath id="body-tint-' + tint + '">' +
      HUME_SEGMENTS.filter((seg) => tints[seg] === tint).map((seg) => '<path d="' + BODY_REGIONS[seg] + '"/>').join("") +
      "</clipPath>"
  ).join("");
  const regions = HUME_SEGMENTS.map((seg) => {
    const filled = tints[seg] === "filled" ? " is-filled" : "";
    return '<path class="body-region' + filled + '" data-segment="' + seg + '" display="none" d="' + BODY_OUTLINE + '"/>';
  }).join("");
  const paints = BODY_TINTS.map((tint) => {
    const count = HUME_SEGMENTS.filter((seg) => tints[seg] === tint).length;
    const attrs =
      count === 0 ? ' display="none"' : count === HUME_SEGMENTS.length ? "" : ' clip-path="url(#body-tint-' + tint + ')"';
    return '<path class="body-tint tint-' + tint + '" data-body-tint="' + tint + '"' + attrs + ' d="' + BODY_OUTLINE + '"/>';
  }).join("");
  return (
    '<svg class="body-figure" width="200" height="392" viewBox="0 0 200 392" role="img" aria-label="Body map, ' +
    (phase === "lean" ? "lean mass" : "body fat") +
    ' by segment">' +
    "<defs>" +
    '<linearGradient id="body-glass" x1="0" y1="0" x2="0.6" y2="1"><stop offset="0" stop-color="#ffffff" stop-opacity="0.22"/><stop offset="0.5" stop-color="#9fb6d6" stop-opacity="0.12"/><stop offset="1" stop-color="#5b7396" stop-opacity="0.10"/></linearGradient>' +
    clips +
    "</defs>" +
    '<path class="body-base" d="' + BODY_OUTLINE + '" fill="url(#body-glass)"/>' +
    regions +
    paints +
    '<path class="body-outline" d="' + BODY_OUTLINE + '"/>' +
    "</svg>"
  );
}

function renderSegmentCard(flow: BodyCompFlowState, phase: BodyCompFlowPhase, seg: HumeSegment, order: number): string {
  const isLean = phase === "lean";
  const value = (isLean ? flow.lean[seg] : flow.fat[seg]) ?? "";
  const rating = (isLean ? flow.leanIndicator[seg] : flow.fatIndicator[seg]) ?? "Standard";
  const side = BODY_ANCHORS[seg].side;
  const valid = isBodyCompSegmentValid(phase, seg, value);
  return (
    '<div class="seg-card side-' + side + (valid ? " is-filled" : "") + '" data-seg-card="' + seg + '">' +
    '<div class="seg-card-head"><span class="seg-card-name">' + SEG_SHORT[seg] + "</span>" +
    '<button type="button" class="seg-rating" data-action="body-flow-rating" data-segment="' + seg + '" tabindex="-1" aria-label="' +
    escapeHtml(seg) + " rating: " + rating + '. Tap to change.">' + RATING_SHORT[rating] + "</button></div>" +
    '<label class="seg-card-input"><input type="text" inputmode="decimal" autocomplete="off" enterkeyhint="' +
    (order === 5 ? "done" : "next") +
    '" data-seg-input data-segment="' + seg + '" aria-label="' + escapeHtml(seg) + (isLean ? " lean mass in lb" : " fat percentage") +
    '" value="' + escapeHtml(value) + '" placeholder="—" /><span>' + (isLean ? "lb" : "%") + "</span></label>" +
    "</div>"
  );
}

function renderLeaders(): string {
  return (
    '<svg class="body-leaders" aria-hidden="true">' +
    HUME_SEGMENTS.map((seg) => '<g data-leader="' + seg + '"><path/><circle r="3"/></g>').join("") +
    "</svg>"
  );
}

/** Full-screen body-map entry: Lean Mass (all 5 segments) -> Continue -> Body Fat (all 5) -> Complete logs the entry. */
export function renderBodyCompFlow(flow: BodyCompFlowState): string {
  const phase = bodyCompFlowPhase(flow);
  const isLean = phase === "lean";
  const ready = validateBodyCompFlowPhase(flow, phase) === null;
  const derived = flowDerivedLeanMass(flow);
  const errorBanner = flow.error ? '<div class="body-flow-error" role="alert">' + escapeHtml(flow.error) + "</div>" : "";

  const fatExtras = isLean
    ? ""
    : '<div class="body-flow-fat-extras">' +
      '<div class="body-flow-total"><span>Total lean mass <small>sum of 5 segments</small></span><b data-derived-lean>' +
      (derived != null ? derived + " lb" : "—") +
      "</b></div>" +
      '<details class="fold body-flow-optional"' + (flow.optionalOpen ? " open" : "") + ">" +
      "<summary>Optional totals (Body Fat %, SMM, Visceral Fat, BMR, Weight)</summary>" +
      '<div class="form-grid body-flow-optional-grid">' +
      '<label>Body Fat (%)<input type="text" inputmode="decimal" name="body_fat_pct" value="' + escapeHtml(flow.body_fat_pct) + '" placeholder="Optional" /></label>' +
      '<label>Skeletal Muscle (lb)<input type="text" inputmode="decimal" name="skeletal_muscle_mass" value="' + escapeHtml(flow.skeletal_muscle_mass) + '" placeholder="Optional" /></label>' +
      '<label>Visceral Fat<input type="text" inputmode="decimal" name="visceral_fat" value="' + escapeHtml(flow.visceral_fat) + '" placeholder="Optional" /></label>' +
      '<label>BMR (kcal)<input type="text" inputmode="numeric" name="bmr" value="' + escapeHtml(flow.bmr) + '" placeholder="Optional" /></label>' +
      '<label>Weight (lb)<input type="text" inputmode="decimal" name="weight_lb" value="' + escapeHtml(flow.weight_lb) + '" placeholder="Optional" /></label>' +
      "</div></details></div>";

  return (
    '<div class="body-flow-overlay tone-' + phase + '" data-body-comp-flow data-phase="' + phase + '" role="dialog" aria-modal="true" aria-label="Log Body Composition">' +
    '<div class="body-flow-shell">' +
    '<header class="body-flow-header">' +
    (isLean
      ? '<span class="body-flow-back-spacer" aria-hidden="true"></span>'
      : '<button type="button" class="btn small body-flow-back" data-action="body-flow-back">Back</button>') +
    '<div class="body-flow-toggle" role="tablist" aria-label="Step">' +
    '<button type="button" role="tab" class="body-flow-tab' + (isLean ? " is-active" : "") + '" aria-selected="' + isLean + '" data-action="body-flow-goto" data-phase="lean">Lean (lbs)</button>' +
    '<button type="button" role="tab" class="body-flow-tab' + (isLean ? "" : " is-active") + '" aria-selected="' + !isLean + '" data-action="body-flow-goto" data-phase="fat">Fat (%)</button>' +
    "</div>" +
    '<button type="button" class="icon-btn" data-action="close-body-flow" aria-label="Close">' + icon("close") + "</button>" +
    "</header>" +
    '<form class="body-flow-form" data-form="body-flow" novalidate>' +
    '<div class="body-flow-title"><h2>' + (isLean ? "Lean Mass (lb)" : "Body Fat (%)") + "</h2><span>" + (isLean ? "Step 1 of 2" : "Step 2 of 2") + "</span></div>" +
    '<div class="body-stage" data-body-stage>' +
    renderLeaders() +
    '<div class="body-stage-figure">' + renderBodySilhouette(flow, phase) + "</div>" +
    HUME_SEGMENTS.map((seg, i) => renderSegmentCard(flow, phase, seg, i + 1)).join("") +
    "</div>" +
    fatExtras +
    errorBanner +
    '<div class="body-flow-actions">' +
    '<button type="submit" class="btn primary body-flow-primary" data-flow-primary' + (ready ? "" : " disabled") + ">" +
    (isLean ? "Continue" : "Complete") +
    "</button></div>" +
    "</form></div></div>"
  );
}
