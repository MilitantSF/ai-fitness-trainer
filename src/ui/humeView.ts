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

/** Validates the current step (0..9) of the body-map flow; returns an error message or null if valid. */
export function validateBodyCompFlowStep(flow: BodyCompFlowState): string | null {
  if (flow.step >= 0 && flow.step <= 4) {
    const seg = HUME_SEGMENTS[flow.step]!;
    const raw = flow.lean[seg].trim();
    const val = raw === "" ? Number.NaN : Number(raw);
    if (!Number.isFinite(val) || val < 0) return `Enter a valid lean mass in lb for ${seg}.`;
    if (flow.step === 4) {
      const sum = flowDerivedLeanMass(flow);
      if (sum === null || sum <= 0) return "Total lean mass across the 5 segments must be greater than 0.";
    }
    return null;
  }
  if (flow.step >= 5 && flow.step <= 9) {
    const seg = HUME_SEGMENTS[flow.step - 5]!;
    const raw = flow.fat[seg].trim();
    const val = raw === "" ? Number.NaN : Number(raw);
    if (!Number.isFinite(val) || val < 0 || val > 90) return `Enter a valid fat % (0–90) for ${seg}.`;
    return null;
  }
  return null;
}

/** Inline SVG human silhouette with the 5 Hume segments individually highlightable and tappable. */
function renderBodyMapSvg(flow: BodyCompFlowState, activeSegment: HumeSegment | null, phase: "lean" | "fat" | "complete"): string {
  const segClass = (seg: HumeSegment): string => {
    const active = activeSegment === seg ? " is-active" : "";
    const done =
      phase === "complete"
        ? " is-done"
        : phase === "lean"
          ? flow.lean[seg].trim() !== ""
            ? " is-done"
            : ""
          : flow.fat[seg].trim() !== ""
            ? " is-done"
            : "";
    return `body-seg${active}${done}`;
  };
  const stepFor = (seg: HumeSegment): number => {
    const idx = HUME_SEGMENTS.indexOf(seg);
    return phase === "fat" ? idx + 5 : idx;
  };
  // Viewer's left = subject's Right Arm / Right Leg; viewer's right = subject's Left Arm / Left Leg.
  return `
    <svg class="body-map-svg" viewBox="0 0 180 260" role="img" aria-label="${
      activeSegment ? `Body map highlighting ${activeSegment}` : "Body map complete"
    }">
      <circle cx="90" cy="26" r="17" class="body-head" />
      <g class="${segClass("Right Arm")}" data-action="body-flow-jump" data-step="${stepFor("Right Arm")}" data-segment="Right Arm">
        <rect x="26" y="54" width="24" height="86" rx="12" />
      </g>
      <g class="${segClass("Left Arm")}" data-action="body-flow-jump" data-step="${stepFor("Left Arm")}" data-segment="Left Arm">
        <rect x="130" y="54" width="24" height="86" rx="12" />
      </g>
      <g class="${segClass("Torso")}" data-action="body-flow-jump" data-step="${stepFor("Torso")}" data-segment="Torso">
        <rect x="56" y="50" width="68" height="94" rx="18" />
      </g>
      <g class="${segClass("Right Leg")}" data-action="body-flow-jump" data-step="${stepFor("Right Leg")}" data-segment="Right Leg">
        <rect x="58" y="150" width="28" height="100" rx="13" />
      </g>
      <g class="${segClass("Left Leg")}" data-action="body-flow-jump" data-step="${stepFor("Left Leg")}" data-segment="Left Leg">
        <rect x="94" y="150" width="28" height="100" rx="13" />
      </g>
      <text x="16" y="44" class="body-side-label">R</text>
      <text x="164" y="44" class="body-side-label">L</text>
    </svg>
  `;
}

/** Full-screen Hume-app-style body-map entry flow: 5 lean segments -> 5 fat % segments -> Complete. */
export function renderBodyCompFlow(flow: BodyCompFlowState): string {
  const phase: "lean" | "fat" | "complete" = flow.step < 5 ? "lean" : flow.step < 10 ? "fat" : "complete";
  const phaseLabel =
    phase === "lean"
      ? `Lean Mass · ${flow.step + 1} of 5`
      : phase === "fat"
        ? `Fat Percentage · ${flow.step - 4} of 5`
        : "Complete";
  const pct = Math.round(((flow.step + 1) / 11) * 100);
  const activeSegment: HumeSegment | null =
    phase === "lean" ? HUME_SEGMENTS[flow.step]! : phase === "fat" ? HUME_SEGMENTS[flow.step - 5]! : null;

  const errorBanner = flow.error
    ? `<div class="body-flow-error" role="alert">${escapeHtml(flow.error)}</div>`
    : "";

  let bodyHtml = "";
  if (phase === "lean" || phase === "fat") {
    const seg = activeSegment!;
    const isLean = phase === "lean";
    const value = isLean ? flow.lean[seg] : flow.fat[seg];
    const unit = isLean ? "lb" : "%";
    const indicators = isLean ? HUME_LEAN_INDICATORS : HUME_FAT_INDICATORS;
    const activeInd = isLean ? flow.leanIndicator[seg] : flow.fatIndicator[seg];
    const placeholder = isLean
      ? seg === "Torso"
        ? "e.g. 68.5"
        : seg.includes("Leg")
          ? "e.g. 24.5"
          : "e.g. 8.5"
      : "e.g. 18.5";

    bodyHtml = `
      <div class="body-flow-stage" data-flow-phase="${phase}" data-flow-segment="${escapeHtml(seg)}">
        <div class="body-flow-figure">
          ${renderBodyMapSvg(flow, seg, phase)}
        </div>
        <form class="body-flow-form" data-form="body-flow-step">
          <div class="body-flow-seg-head">
            <span class="body-flow-kicker">${isLean ? "Lean Mass" : "Fat Percentage"}</span>
            <h2>${escapeHtml(seg)}</h2>
          </div>
          <label class="body-flow-input-wrap">
            <input
              type="number"
              inputmode="decimal"
              step="0.1"
              min="0"
              ${isLean ? "" : 'max="90"'}
              name="segment_value"
              value="${escapeHtml(value)}"
              placeholder="${placeholder}"
              required
              autofocus
            />
            <span class="body-flow-unit">${unit}</span>
          </label>
          <div class="body-flow-indicators" role="group" aria-label="Optional rating">
            <span class="body-flow-ind-label">Rating (optional)</span>
            <div class="body-flow-ind-pills">
              ${indicators
                .map(
                  (ind) =>
                    `<button type="button" class="body-ind-pill${activeInd === ind ? " is-selected" : ""}" data-action="body-flow-indicator" data-value="${ind}">${ind}</button>`
                )
                .join("")}
            </div>
          </div>
          ${errorBanner}
          <div class="body-flow-actions">
            ${flow.step > 0 ? '<button type="button" class="btn" data-action="body-flow-back">Back</button>' : ""}
            <button type="submit" class="btn primary">${flow.step === 9 ? "Review & Complete" : "Next"}</button>
          </div>
        </form>
      </div>
    `;
  } else {
    const derivedLean = flowDerivedLeanMass(flow);
    const segRows = HUME_SEGMENTS.map(
      (seg) => `
        <div class="body-flow-summary-chip">
          <span>${escapeHtml(seg)}</span>
          <b>${escapeHtml(flow.lean[seg] || "—")} lb · ${escapeHtml(flow.fat[seg] || "—")}%</b>
        </div>`
    ).join("");
    bodyHtml = `
      <div class="body-flow-stage body-flow-complete" data-flow-phase="complete">
        <div class="body-flow-total-card">
          <span class="body-flow-kicker">Derived Total Lean Mass</span>
          <b class="body-flow-total-val" data-derived-lean>${derivedLean != null ? `${derivedLean} lb` : "—"}</b>
          <span class="widget-hint">Sum of your 5 lean segments</span>
        </div>
        <div class="body-flow-summary-grid">${segRows}</div>
        <form class="body-flow-form" data-form="body-flow-complete">
          <details class="fold body-flow-optional">
            <summary>Optional totals (Body Fat %, SMM, Visceral Fat, BMR, Weight)</summary>
            <div class="form-grid" style="margin-top:8px">
              <label>Body Fat (%)<input type="number" inputmode="decimal" step="0.1" min="2" max="75" name="body_fat_pct" value="${escapeHtml(flow.body_fat_pct)}" placeholder="Optional" /></label>
              <label>Skeletal Muscle (lb)<input type="number" inputmode="decimal" step="0.1" min="1" name="skeletal_muscle_mass" value="${escapeHtml(flow.skeletal_muscle_mass)}" placeholder="Optional" /></label>
              <label>Visceral Fat<input type="number" inputmode="decimal" step="0.1" min="0" name="visceral_fat" value="${escapeHtml(flow.visceral_fat)}" placeholder="Optional" /></label>
              <label>BMR (kcal)<input type="number" inputmode="numeric" step="1" min="500" name="bmr" value="${escapeHtml(flow.bmr)}" placeholder="Optional" /></label>
              <label>Weight (lb)<input type="number" inputmode="decimal" step="0.1" min="50" max="600" name="weight_lb" value="${escapeHtml(flow.weight_lb)}" placeholder="Optional" /></label>
            </div>
          </details>
          ${errorBanner}
          <div class="body-flow-actions">
            <button type="button" class="btn" data-action="body-flow-back">Back</button>
            <button type="submit" class="btn primary" data-action="body-flow-submit">Log Body Composition</button>
          </div>
        </form>
      </div>
    `;
  }

  return `
    <div class="body-flow-overlay" data-body-comp-flow data-step="${flow.step}" role="dialog" aria-modal="true" aria-label="Log Body Composition">
      <div class="body-flow-shell">
        <header class="body-flow-header">
          <div class="body-flow-header-row">
            <span class="body-flow-phase">${phaseLabel}</span>
            <button type="button" class="icon-btn" data-action="close-body-flow" aria-label="Close">${icon("close")}</button>
          </div>
          <div class="body-flow-progress" aria-hidden="true"><span style="transform:scaleX(${pct / 100})"></span></div>
        </header>
        ${bodyHtml}
      </div>
    </div>
  `;
}
