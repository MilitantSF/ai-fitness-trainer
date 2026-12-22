/**
 * CL-61: RPE is always a whole-number integer from 1 to 10, everywhere in the app
 * (Grok prescriptions, fallback plans, logged sets, session RPE, and every display).
 */
export const RPE_MIN = 1;
export const RPE_MAX = 10;

/** Rounds a finite RPE down to a whole number, so effort is never raised, and clamps it to 1..10. */
export function toWholeRpe(value: number): number {
  return Math.min(RPE_MAX, Math.max(RPE_MIN, Math.floor(value)));
}

/** Same as toWholeRpe, but passes null/undefined/non-finite values through as null. */
export function toWholeRpeOrNull(value: number | null | undefined): number | null {
  if (value === null || value === undefined || typeof value !== "number" || !Number.isFinite(value)) {
    return null;
  }
  return toWholeRpe(value);
}

/** Display helper: whole-number RPE text ("8"), never "8.0" or "7.5". */
export function formatRpe(value: number | null | undefined, fallback = 7): string {
  const n = toWholeRpeOrNull(value);
  return String(n ?? fallback);
}

/** CL-61: option list for the native RPE <select> (whole numbers 1-10, anchors on 1, 5, 10). */
export function renderRpeOptions(
  selected: number | null | undefined,
  opts: { optional?: boolean; defaultValue?: number } = {}
): string {
  const whole = toWholeRpeOrNull(selected);
  const chosen = opts.optional ? whole : whole ?? opts.defaultValue ?? 7;
  const anchors: Record<number, string> = { 1: "1 — Very Easy", 5: "5 — Moderate", 10: "10 — All Out" };
  let html = "";
  if (opts.optional) {
    html += '<option value=""' + (chosen === null ? " selected" : "") + ">—</option>";
  }
  for (let v = RPE_MIN; v <= RPE_MAX; v++) {
    html += '<option value="' + v + '"' + (chosen === v ? " selected" : "") + ">" + (anchors[v] ?? String(v)) + "</option>";
  }
  return html;
}
