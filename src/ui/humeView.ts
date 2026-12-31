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

/** Continuous athletic front-view silhouette, figure facing the viewer: viewer's left is the figure's right (R). */
const BODY_OUTLINE = "M100 4 C103 4 106.5 4.5 109 6 C111.5 7.5 113.7 10 115 13 C116.3 16 116.8 20.3 117 24 C117.2 27.7 116.7 31.7 116 35 C115.3 38.3 114.3 41.5 113 44 C111.7 46.5 108.8 47.7 108 50 C107.2 52.3 107.3 55.8 108 58 C108.7 60.2 109.5 61.3 112 63 C114.5 64.7 118.9 66.7 123 68 C127.1 69.3 132.9 69.7 136.6 71 C140.3 72.3 143.1 73.5 145.4 76 C147.7 78.5 149.1 82.3 150.2 86 C151.3 89.7 151.7 94.3 151.8 98 C151.9 101.7 150.7 104 151 108 C151.3 112 152.5 117.3 153.4 122 C154.3 126.7 155.3 131.3 156.6 136 C157.9 140.7 160.3 145.8 161.4 150 C162.5 154.2 162.9 157 163 161 C163.1 165 162.3 170.5 162.2 174 C162.1 177.5 161.7 179.7 162.2 182 C162.7 184.3 164.5 185.5 165.4 188 C166.3 190.5 167.7 194.3 167.8 197 C167.9 199.7 167 202 166.2 204 C165.4 206 164.2 208.5 163 209 C161.8 209.5 160.1 208.5 159 207 C157.9 205.5 157.4 202 156.6 200 C155.8 198 154.6 197.5 154.2 195 C153.8 192.5 154.3 188.5 154.2 185 C154.1 181.5 153.9 178.2 153.4 174 C152.9 169.8 152.2 164.8 151 160 C149.8 155.2 147.7 149.5 146.2 145 C144.7 140.5 143.4 137.3 142.2 133 C141 128.7 140.2 123.8 139 119 C137.8 114.2 135.8 104.5 135 104 C134.2 103.5 134.7 111.3 134 116 C133.3 120.7 132.2 126.7 131 132 C129.8 137.3 128.2 143 127 148 C125.8 153 124.3 157.7 124 162 C123.7 166.3 124.2 169.8 125 174 C125.8 178.2 127.7 182.5 129 187 C130.3 191.5 132 195.8 133 201 C134 206.2 134.7 212.3 135 218 C135.3 223.7 135.5 229 135 235 C134.5 241 133 247.7 132 254 C131 260.3 130 267.5 129 273 C128 278.5 126.5 282.8 126 287 C125.5 291.2 125.5 294.2 126 298 C126.5 301.8 128.3 306.2 129 310 C129.7 313.8 130.3 316.8 130 321 C129.7 325.2 128.2 330.2 127 335 C125.8 339.8 124.3 345 123 350 C121.7 355 119.8 361 119 365 C118.2 369 117.8 371.5 118 374 C118.2 376.5 118.8 378 120 380 C121.2 382 124.2 384.2 125 386 C125.8 387.8 125.8 389.8 125 391 C124.2 392.2 122.5 392.7 120 393 C117.5 393.3 112.2 393.5 110 393 C107.8 392.5 107.3 391.8 107 390 C106.7 388.2 107.7 384.8 108 382 C108.3 379.2 109 376.2 109 373 C109 369.8 108.3 367 108 363 C107.7 359 107.5 353.8 107 349 C106.5 344.2 105.5 338.8 105 334 C104.5 329.2 103.8 324.7 104 320 C104.2 315.3 105.5 310.3 106 306 C106.5 301.7 107 297.8 107 294 C107 290.2 106.5 287.7 106 283 C105.5 278.3 104.7 272 104 266 C103.3 260 102.7 254.3 102 247 C101.3 239.7 100.7 222 100 222 C99.3 222 98.7 239.7 98 247 C97.3 254.3 96.7 260 96 266 C95.3 272 94.5 278.3 94 283 C93.5 287.7 93 290.2 93 294 C93 297.8 93.5 301.7 94 306 C94.5 310.3 95.8 315.3 96 320 C96.2 324.7 95.5 329.2 95 334 C94.5 338.8 93.5 344.2 93 349 C92.5 353.8 92.3 359 92 363 C91.7 367 91 369.8 91 373 C91 376.2 91.7 379.2 92 382 C92.3 384.8 93.3 388.2 93 390 C92.7 391.8 92.2 392.5 90 393 C87.8 393.5 82.5 393.3 80 393 C77.5 392.7 75.8 392.2 75 391 C74.2 389.8 74.2 387.8 75 386 C75.8 384.2 78.8 382 80 380 C81.2 378 81.8 376.5 82 374 C82.2 371.5 81.8 369 81 365 C80.2 361 78.3 355 77 350 C75.7 345 74.2 339.8 73 335 C71.8 330.2 70.3 325.2 70 321 C69.7 316.8 70.3 313.8 71 310 C71.7 306.2 73.5 301.8 74 298 C74.5 294.2 74.5 291.2 74 287 C73.5 282.8 72 278.5 71 273 C70 267.5 69 260.3 68 254 C67 247.7 65.5 241 65 235 C64.5 229 64.7 223.7 65 218 C65.3 212.3 66 206.2 67 201 C68 195.8 69.7 191.5 71 187 C72.3 182.5 74.2 178.2 75 174 C75.8 169.8 76.3 166.3 76 162 C75.7 157.7 74.2 153 73 148 C71.8 143 70.2 137.3 69 132 C67.8 126.7 66.7 120.7 66 116 C65.3 111.3 65.8 103.5 65 104 C64.2 104.5 62.2 114.2 61 119 C59.8 123.8 59 128.7 57.8 133 C56.6 137.3 55.3 140.5 53.8 145 C52.3 149.5 50.2 155.2 49 160 C47.8 164.8 47.1 169.8 46.6 174 C46.1 178.2 45.9 181.5 45.8 185 C45.7 188.5 46.2 192.5 45.8 195 C45.4 197.5 44.2 198 43.4 200 C42.6 202 42.1 205.5 41 207 C39.9 208.5 38.2 209.5 37 209 C35.8 208.5 34.6 206 33.8 204 C33 202 32.1 199.7 32.2 197 C32.3 194.3 33.7 190.5 34.6 188 C35.5 185.5 37.3 184.3 37.8 182 C38.3 179.7 37.9 177.5 37.8 174 C37.7 170.5 36.9 165 37 161 C37.1 157 37.5 154.2 38.6 150 C39.7 145.8 42.1 140.7 43.4 136 C44.7 131.3 45.7 126.7 46.6 122 C47.5 117.3 48.7 112 49 108 C49.3 104 48.1 101.7 48.2 98 C48.3 94.3 48.7 89.7 49.8 86 C50.9 82.3 52.3 78.5 54.6 76 C56.9 73.5 59.7 72.3 63.4 71 C67.1 69.7 72.9 69.3 77 68 C81.1 66.7 85.5 64.7 88 63 C90.5 61.3 91.3 60.2 92 58 C92.7 55.8 92.8 52.3 92 50 C91.2 47.7 88.3 46.5 87 44 C85.7 41.5 84.7 38.3 84 35 C83.3 31.7 82.8 27.7 83 24 C83.2 20.3 83.7 16 85 13 C86.3 10 88.5 7.5 91 6 C93.5 4.5 97 4 100 4 Z";

/** Tight bounds around the figure, shared by rendering and leader-line mapping. */
export const BODY_VIEWBOX = { x: 30, y: 2, width: 140, height: 394 } as const;

/** Subtle anatomical detail, grouped so the active segment can be emphasized. */
const BODY_DETAILS: Record<HumeSegment, string> = {
  "Right Arm": "M C C M C M C M C M C M L M L",
  "Left Arm": "M C C M C M C M C M C M L M L",
  "Torso": "M91 60 C87 66 80 69 73 71 M77 77 C85 75 93 77 99 79 M72 83 C73 97 78 106 88 108 C94 109 98 106 99 102 M99 81 L99 164 M88 116 C92 114 96 114 99 115 M89 116 C88 124 89 134 90 139 C90 148 91 160 94 168 M90 128 C94 127 97 127 99 128 M90 140 C94 139 97 139 99 140 M91 152 C94 151 97 151 99 152 M73 112 C75 122 78 128 82 131 M75 127 C78 136 81 140 85 141 M77 141 C80 148 83 150 86 151 M78 158 C81 174 89 190 99 197 M99 166 L99 169 M 109 60 C 113 66 120 69 127 71 M 123 77 C 115 75 107 77 101 79 M 128 83 C 127 97 122 106 112 108 C 106 109 102 106 101 102 M 101 81 L 101 164 M 112 116 C 108 114 104 114 101 115 M 111 116 C 112 124 111 134 110 139 C 110 148 109 160 106 168 M 110 128 C 106 127 103 127 101 128 M 110 140 C 106 139 103 139 101 140 M 109 152 C 106 151 103 151 101 152 M 127 112 C 125 122 122 128 118 131 M 125 127 C 122 136 119 140 115 141 M 123 141 C 120 148 117 150 114 151 M 122 158 C 119 174 111 190 101 197 M 101 166 L 101 169",
  "Right Leg": "M73 207 C70 222 71 243 76 260 C79 272 82 278 83 283 M84 211 C82 231 82 251 85 270 M96 230 C94 247 93 263 89 277 C85 283 82 287 82 291 M82 291 C88 289 92 292 92 297 C90 303 84 305 81 300 M77 313 C74 323 76 335 81 346 M91 313 C94 324 92 337 87 348 M83 388 L84 385 M89 389 L89 386",
  "Left Leg": "M 127 207 C 130 222 129 243 124 260 C 121 272 118 278 117 283 M 116 211 C 118 231 118 251 115 270 M 104 230 C 106 247 107 263 111 277 C 115 283 118 287 118 291 M 118 291 C 112 289 108 292 108 297 C 110 303 116 305 119 300 M 123 313 C 126 323 124 335 119 346 M 109 313 C 106 324 108 337 113 348 M 117 388 L 116 385 M 111 389 L 111 386",
};

/** Segment regions as clip areas of the one silhouette (figure coordinates). */
const BODY_REGIONS: Record<HumeSegment, string> = {
  "Right Arm": "M0 0 L83 0 L83 65 Q66 77 64 104 Q66 145 60 214 L0 214 Z",
  "Left Arm": "M117 0 L200 0 L200 214 L140 214 Q134 145 136 104 Q134 77 117 65 Z",
  "Torso": "M83 0 L117 0 L117 65 Q134 77 136 104 Q134 145 140 214 L140 222 L60 222 L60 214 Q66 145 64 104 Q66 77 83 65 Z",
  "Right Leg": "M0 221 L100 221 L100 400 L0 400 Z",
  "Left Leg": "M100 221 L200 221 L200 400 L100 400 Z",
};

/** Where each leader line meets the silhouette, and which side its card sits on. */
export const BODY_ANCHORS: Record<HumeSegment, { x: number; y: number; side: "left" | "right" | "top" }> = {
  "Right Arm": { x: 54, y: 113, side: "left" },
  "Left Arm": { x: 146, y: 113, side: "right" },
  Torso: { x: 88, y: 115, side: "top" },
  "Right Leg": { x: 82, y: 290, side: "left" },
  "Left Leg": { x: 118, y: 290, side: "right" }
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
  figure.querySelectorAll<SVGElement>("[data-body-detail]").forEach((detail) => {
    const region = figure.querySelector('.body-region[data-segment="' + (detail.dataset.bodyDetail ?? "") + '"]');
    detail.classList.toggle("is-active", region?.classList.contains("is-focus") ?? false);
  });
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
  const details = HUME_SEGMENTS.map(
    (seg) => '<path class="body-detail" data-body-detail="' + seg + '" d="' + BODY_DETAILS[seg] + '"/>'
  ).join("");
  const gradients = BODY_TINTS.map((tint) => {
    const opacity = tint === "empty" ? [0.08, 0.16, 0.05] : tint === "filled" ? [0.3, 0.5, 0.23] : [0.55, 0.78, 0.46];
    return '<linearGradient id="body-fill-' + tint + '" gradientUnits="userSpaceOnUse" x1="24" y1="0" x2="176" y2="0">' +
      '<stop offset="0" class="body-stop" stop-opacity="' + opacity[0] + '"/>' +
      '<stop offset="0.48" class="body-stop" stop-opacity="' + opacity[1] + '"/>' +
      '<stop offset="1" class="body-stop" stop-opacity="' + opacity[2] + '"/>' +
      "</linearGradient>";
  }).join("");
  return (
    '<svg class="body-figure" viewBox="' + [BODY_VIEWBOX.x, BODY_VIEWBOX.y, BODY_VIEWBOX.width, BODY_VIEWBOX.height].join(" ") + '" preserveAspectRatio="xMidYMid meet" role="img" aria-label="Body map, ' +
    (phase === "lean" ? "lean mass" : "body fat") +
    ' by segment">' +
    "<defs>" +
    '<linearGradient id="body-glass" x1="0" y1="0" x2="1" y2="0.15"><stop offset="0" stop-color="#0b1728" stop-opacity="0.65"/><stop offset="0.45" stop-color="#a8c5dc" stop-opacity="0.24"/><stop offset="1" stop-color="#07101d" stop-opacity="0.65"/></linearGradient>' +
    gradients +
    '<radialGradient id="body-light" cx="0.46" cy="0.29" r="0.65"><stop offset="0" stop-color="#ffffff" stop-opacity="0.3"/><stop offset="0.45" stop-color="#ffffff" stop-opacity="0.06"/><stop offset="1" stop-color="#020812" stop-opacity="0.32"/></radialGradient>' +
    '<clipPath id="body-full-clip"><path d="' + BODY_OUTLINE + '"/></clipPath>' +
    '<filter id="body-inner-glow" x="-20%" y="-10%" width="140%" height="120%"><feGaussianBlur stdDeviation="2.4"/></filter>' +
    clips +
    "</defs>" +
    '<path class="body-halo" d="' + BODY_OUTLINE + '" aria-hidden="true"/>' +
    '<path class="body-base" d="' + BODY_OUTLINE + '" fill="url(#body-glass)"/>' +
    regions +
    paints +
    '<path class="body-light" d="' + BODY_OUTLINE + '" fill="url(#body-light)"/>' +
    '<g clip-path="url(#body-full-clip)" aria-hidden="true">' +
    '<path class="body-inner-glow" d="' + BODY_OUTLINE + '" filter="url(#body-inner-glow)"/>' +
    details +
    "</g>" +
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
      '<div class="body-flow-total"><span title="Sum of 5 segments">Total lean mass</span><b data-derived-lean>' +
      (derived != null ? derived + " lb" : "—") +
      "</b></div>" +
      '<details class="fold body-flow-optional"' + (flow.optionalOpen ? " open" : "") + ">" +
      '<summary aria-label="Optional totals (Body Fat %, SMM, Visceral Fat, BMR, Weight)">Optional totals</summary>' +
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
