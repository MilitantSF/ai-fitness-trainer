import type { NumericTrendSeries } from "../data/trends.ts";
import { icon } from "./icons.ts";
import { escapeHtml } from "./state.ts";

const W = 84;
const H = 28;
const PAD = 4;

/**
 * 7-day sparkline from stored daily values only. Missing days are small grey dots and break
 * the line, so gaps are never filled in with invented readings.
 */
export function sparkline(daily: ReadonlyArray<number | null>, label: string): string {
  const values = daily.filter((v): v is number => Number.isFinite(v));
  const min = Math.min(...values);
  const span = Math.max(...values) - min;
  const step = (W - PAD * 2) / Math.max(1, daily.length - 1);
  const x = (i: number) => Math.round((PAD + i * step) * 10) / 10;
  const y = (v: number) => (span === 0 ? H / 2 : Math.round((H - PAD - ((v - min) / span) * (H - PAD * 2)) * 10) / 10);

  const runs: Array<Array<[number, number]>> = [];
  let missing = "";
  let previousMissing = true;
  daily.forEach((v, i) => {
    if (v === null || !Number.isFinite(v)) {
      missing += `<circle class="missing" cx="${x(i)}" cy="${H - PAD}" r="1.6"/>`;
      previousMissing = true;
      return;
    }
    if (previousMissing) runs.push([]);
    runs[runs.length - 1]!.push([x(i), y(v)]);
    previousMissing = false;
  });
  const shapes = runs
    .map((run) => {
      if (run.length === 1) return `<circle class="point" cx="${run[0]![0]}" cy="${run[0]![1]}" r="2"/>`;
      const pts = run.map((p) => p.join(",")).join(" ");
      return `<polygon class="area" points="${run[0]![0]},${H} ${pts} ${run[run.length - 1]![0]},${H}"/><polyline class="line" points="${pts}"/>`;
    })
    .join("");
  const last = runs.at(-1)?.at(-1);
  const end = last ? `<circle class="point" cx="${last[0]}" cy="${last[1]}" r="2.6"/>` : "";
  return `<svg class="sparkline" viewBox="0 0 ${W} ${H}" role="img" aria-label="${escapeHtml(label)}: ${values.length} of ${daily.length} days recorded" data-sparkline>${missing}${shapes}${end}</svg>`;
}

/** Arrow pill for a signed change. A change that rounds to zero is shown as muted "0". */
export function deltaPill(delta: number, format: (abs: number) => string, context: string): string {
  const text = format(Math.abs(delta));
  const flat = !/[1-9]/.test(text);
  const dir = flat ? "No change" : delta > 0 ? "Up" : "Down";
  return `<span class="delta ${flat ? "flat" : ""}" data-delta aria-label="${dir}${flat ? "" : " " + escapeHtml(text)} ${escapeHtml(context)}">${icon(
    flat ? "minus" : delta > 0 ? "arrowUp" : "arrowDown"
  )}${escapeHtml(text)}</span>`;
}

/**
 * 7-day average against the baseline. The baseline window includes the last 7 days, so with no
 * older readings the two are the same numbers and there is nothing honest to compare yet.
 */
export function trendDelta(series: NumericTrendSeries | null): number | null {
  if (!series || series.mean_7d === null || series.baseline.mean === null) return null;
  const recent = series.daily.filter((v) => v !== null).length;
  if (series.baseline.n <= recent) return null;
  return series.mean_7d - series.baseline.mean;
}

/** Top of the strength arc. The score has no fixed maximum, so this is a display choice only. */
export const STRENGTH_GAUGE_MAX_PCT = 20;

export function gaugeFill(scorePct: number | null): number {
  if (scorePct === null) return 0;
  return Math.min(1, Math.max(0, scorePct / STRENGTH_GAUGE_MAX_PCT));
}

export function strengthDirection(scorePct: number): "Gaining" | "Holding" | "Down" {
  return scorePct >= 0.5 ? "Gaining" : scorePct <= -0.5 ? "Down" : "Holding";
}

export function strengthGauge(scorePct: number | null): string {
  const arc = "M14 92 A76 76 0 0 1 166 92";
  const fill = gaugeFill(scorePct);
  const text = scorePct === null ? "—" : `${scorePct > 0 ? "+" : ""}${scorePct}%`;
  return `
    <div class="gauge-wrap">
      <svg class="gauge" viewBox="0 0 180 110" aria-hidden="true" data-strength-gauge="${Math.round(fill * 100)}">
        <defs><linearGradient id="gauge-gradient" x1="0" x2="1"><stop offset="0" stop-color="#2f8fe0"/><stop offset="1" stop-color="#7fe3ff"/></linearGradient></defs>
        <path class="gauge-track" d="${arc}"/>
        ${fill > 0 ? `<path class="gauge-fill" d="${arc}" pathLength="100" stroke-dasharray="${Math.round(fill * 1000) / 10} 200"/>` : ""}
        <text class="gauge-scale" x="14" y="109" text-anchor="middle">0%</text>
        <text class="gauge-scale" x="166" y="109" text-anchor="middle">${STRENGTH_GAUGE_MAX_PCT}%</text>
      </svg>
      <div class="gauge-value ${scorePct === null ? "is-empty" : ""}" data-strength-score>${text}</div>
    </div>
  `;
}
