import {
  BODY_AREA_LABELS,
  findPainToInjurySuggestions,
  getFlaggedInjuries
} from "../injuries/injuries.ts";
import { getDayBoundaryStatus } from "../logging/dayBoundary.ts";
import { loadWeekSchedule } from "../plans/schedule.ts";
import { loadWeekBoard } from "../plans/weekMoves.ts";
import { isRestDayPayload, isStretchingSessionPayload } from "../plans/stretching.ts";
import { HEALTH_METRICS, healthWidgetTrends, type HealthMetric, type HealthWidgetSeries } from "../services/healthWidgetStub.ts";
import { loadBodyCompSummary, type BodyCompSummary } from "../services/bodyComposition.ts";
import { loadStrengthSummary, type StrengthSummary } from "../services/strengthSummary.ts";
import { loadPlannedStretchDates, loadWeekSummaries } from "../services/weekSummary.ts";
import { loadIntegrationSettings } from "../data/settingsStore.ts";
import {
  getPendingProposal,
  getTodayPlanForHome,
  listActiveDayOverrides,
  listPendingAdvisoryFlags
} from "../grok/planEngine.ts";
import { getLatestHumeEntry, shouldShowWeeklyHumePrompt } from "../data/hume.ts";
import { computeSevenDayTrendsAndReadings } from "../data/trends.ts";
import { renderHumeSummaryMetrics } from "./humeView.ts";
import { deltaPill, gaugeFill, sparkline, strengthDirection, trendDelta } from "./charts.ts";
import { bottomSheet, injuryRatingStrip, type NoticeOptions } from "./components.ts";
import { icon } from "./icons.ts";
import { renderNotificationSheet } from "./notificationCenter.ts";
import { renderWeekCard, renderFullWeek, type WeekContext } from "./weekView.ts";
import { escapeHtml, formatFriendlyDate, type AppState, type HomeWidget } from "./state.ts";
import { exerciseSummaryRows, renderFallbackSheet, resolveTodayAction, titleWords } from "./todayWorkout.ts";

export interface HeadsUpRow {
  rule: string;
  title: string;
  detail: string;
  ids: number[];
}

const RULE_TITLES: Record<string, string> = {
  V29b: "Weekly muscle coverage",
  V12: "Effort above your RPE limit",
  V30b: "Muscle spacing you chose"
};

/** CL-53: turn pending advisory flags into clean rows; all V29b coverage flags collapse into one row. */
export function buildHeadsUpRows(
  flags: ReadonlyArray<{ id?: number; rule: string; origin: string; detail: string }>
): HeadsUpRow[] {
  const rows: HeadsUpRow[] = [];
  const coverageGroups: string[] = [];
  const coverageIds: number[] = [];
  const seen = new Set<string>();
  for (const f of flags) {
    const id = f.id ?? 0;
    if (f.rule === "V29b") {
      const m = /"([^"]+)"/.exec(f.detail);
      const g = (m?.[1] ?? f.detail).replace(/_/g, " ");
      if (!coverageGroups.includes(g)) coverageGroups.push(g);
      coverageIds.push(id);
      continue;
    }
    const key = f.rule + "|" + f.detail;
    if (seen.has(key)) {
      rows.find((r) => r.rule + "|" + r.detail === key)?.ids.push(id);
      continue;
    }
    seen.add(key);
    rows.push({
      rule: f.rule,
      title: RULE_TITLES[f.rule] ?? (f.origin === "user_override" ? "Your override note" : "Training note"),
      detail: f.detail,
      ids: [id]
    });
  }
  if (coverageIds.length > 0) {
    rows.unshift({
      rule: "V29b",
      title: "Weekly muscle coverage",
      detail: "No planned work this week: " + coverageGroups.join(", "),
      ids: coverageIds
    });
  }
  return rows;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/** The full week as saved. */
async function renderWeekWithMoves(
  state: AppState,
  ctx: WeekContext,
  extras: Pick<Parameters<typeof renderFullWeek>[2], "menu" | "extra">
): Promise<string> {
  const board = await loadWeekBoard(state.db, ctx.today);
  return renderFullWeek(board, ctx, {
    busy: Boolean(state.grokBusy),
    message: state.weekMessage,
    ...extras
  });
}

/** Plans saved before the beta may still carry the old "(Fixture)" suffix. */
export function cleanDayLabel(label: string): string {
  return label.replace(/\s*\(fixture\)\s*$/i, "").trim() || label;
}

/** Plans saved before the beta may still carry the old built-in plan note. */
export function cleanPlanSummary(summary: string): string {
  return /^Fixture mode plan/i.test(summary.trim())
    ? "Built-in workout based on your home equipment and recent progress."
    : summary;
}

const TREND_ROWS: Record<HealthMetric, { label: string; value: (v: number) => string; change: (abs: number) => string }> = {
  readiness: { label: "Readiness", value: (v) => String(v), change: (d) => String(round1(d)) },
  sleep: { label: "Sleep", value: (v) => `${(v / 3600).toFixed(1)} h`, change: (d) => `${Math.round(d / 60)} min` },
  hrv: { label: "HRV", value: (v) => `${v} ms`, change: (d) => `${round1(d)} ms` },
  resting_hr: { label: "Resting HR", value: (v) => `${v} bpm`, change: (d) => `${round1(d)} bpm` }
};

/** The newest reading of the last 7 days. */
function latestOf({ series }: HealthWidgetSeries): number | null {
  return series?.daily.filter((v) => v !== null).at(-1) ?? null;
}

export function readinessStatus(score: number): { text: string; tone: "good" | "fair" | "low" } {
  return score >= 85
    ? { text: "Optimal", tone: "good" }
    : score >= 70
      ? { text: "Good", tone: "good" }
      : score >= 60
        ? { text: "Fair", tone: "fair" }
        : { text: "Pay attention", tone: "low" };
}

function hoursMinutes(seconds: number): string {
  const min = Math.round(seconds / 60);
  return `${Math.floor(min / 60)}h ${min % 60}m`;
}

const WIDGET_STATES = ["default", "expanded", "slim"] as const;
type WidgetState = (typeof WIDGET_STATES)[number];

/** Opening one widget shrinks the other to a single line. */
export function widgetState(id: HomeWidget, expanded: HomeWidget | null | undefined): WidgetState {
  return !expanded ? "default" : expanded === id ? "expanded" : "slim";
}

/**
 * A widget with all three of its sizes in the page, so data-state alone switches between them.
 * The panel and body are separate layers for ui/widgetMotion.ts to slide.
 * The header button's hit area covers the card. `asides` is the text beside the title in each state.
 */
function homeWidget(w: {
  id: HomeWidget;
  title: string;
  attrs: string;
  extraClass?: string;
  expanded: HomeWidget | null | undefined;
  asides: Record<WidgetState, string>;
  overview: string;
  detail: string;
}): string {
  const state = widgetState(w.id, w.expanded);
  return `
    <section class="home-widget ${w.id}-widget${w.extraClass ? ` ${w.extraClass}` : ""}" data-widget="${w.id}" data-state="${state}" ${w.attrs}>
      <div class="card widget-panel"><div class="widget-body">
      <button type="button" class="widget-toggle" data-action="toggle-widget" aria-expanded="${state === "expanded"}" aria-controls="widget-${w.id}">
        <span class="widget-title brand-heading">${w.title}</span>
        ${WIDGET_STATES.map((s) => `<span class="widget-aside in-${s}">${w.asides[s]}</span>`).join("")}
        ${icon("chevron")}
      </button>
      <div class="widget-fold widget-overview"><div>${w.overview}</div></div>
      <div class="widget-fold widget-detail" id="widget-${w.id}"${state === "expanded" ? "" : " inert"}><div>${w.detail}</div></div>
      </div></div>
    </section>
  `;
}

function healthWidget(
  health: Record<HealthMetric, HealthWidgetSeries>,
  expanded: HomeWidget | null | undefined
): string {
  const readiness = latestOf(health.readiness);
  const sleep = latestOf(health.sleep);
  const hrv = latestOf(health.hrv);
  const status = readiness === null ? null : readinessStatus(readiness);
  const tone = `tone-${status?.tone ?? "none"}`;
  const sleepText = sleep === null ? "—" : hoursMinutes(sleep);
  const noReadings = HEALTH_METRICS.every((m) => latestOf(health[m]) === null);
  const compared = HEALTH_METRICS.some((m) => trendDelta(health[m].series) !== null);
  return homeWidget({
    id: "health",
    title: "Readiness &amp; Recovery",
    attrs: "data-trends",
    expanded,
    asides: {
      default: '<span class="widget-hint">7 days</span>',
      expanded: '<span class="widget-hint">7-day averages</span>',
      slim: `<span class="slim-value ${tone}"><b>${readiness ?? "—"}</b> ${status?.text ?? "No reading"}</span><span class="slim-value">Sleep <b>${sleepText}</b></span>`
    },
    overview: `
      <div class="health-row">
        <span class="health-main ${tone}"><b data-readiness>${readiness ?? "—"}</b><span>${status?.text ?? "No reading yet"}</span></span>
        ${sparkline(health.readiness.series?.daily ?? Array<null>(7).fill(null), "Readiness")}
      </div>
      <div class="health-sub"><span>Sleep <b>${sleepText}</b></span><span>HRV <b>${hrv === null ? "—" : `${hrv} ms`}</b></span>${
        noReadings
          ? '<button type="button" class="health-connect" data-action="open-integrations-from-home" data-health-connect>Connect</button>'
          : ""
      }</div>`,
    detail: `
      <div class="trend-grid">
        ${HEALTH_METRICS.map((metric) => {
          const { label, value, change } = TREND_ROWS[metric];
          const { series } = health[metric];
          const delta = trendDelta(series);
          const mean = series?.mean_7d ?? null;
          return `
          <div class="trend-tile" data-trend="${metric}">
            <span class="trend-label">${label}</span>
            <span class="trend-value">${mean === null ? "—" : value(mean)}</span>
            ${delta === null ? '<span class="delta flat" aria-label="No baseline to compare yet">—</span>' : deltaPill(delta, change, "against your baseline")}
            ${sparkline(series?.daily ?? Array<null>(7).fill(null), label)}
          </div>`;
        }).join("")}
      </div>
      ${
        noReadings
          ? `<div class="health-empty" data-health-empty>
        <span class="widget-hint">Connect Oura or Apple Health in Settings → Integrations to see your readings. Readiness comes from Oura; Sleep, HRV, and Resting HR can come from Apple Health or Oura.</span>
        <button type="button" class="btn small" data-action="open-integrations-from-home">Open Integrations</button>
      </div>`
          : ""
      }
      <div class="widget-foot">
        <span class="widget-hint">${compared ? "7-day average, with change from your baseline" : "Changes appear after more than a week of readings"}</span>
      </div>`
  });
}


function bodyWidget(
  b: BodyCompSummary,
  expanded: HomeWidget | null | undefined,
  weeklyDue: boolean,
  hasHume: boolean,
  targetEditOpen: boolean
): string {
  const fmtWeight = b.weight.latest === null ? "—" : `${round1(b.weight.latest)} lb`;
  const fmtBf = b.bodyFat.latest === null ? "—" : `${round1(b.bodyFat.latest)}%`;
  const fmtLean = b.leanMass.latest === null ? "—" : `${round1(b.leanMass.latest)} lb`;

  const weightPill = b.weight.delta === null ? "" : deltaPill(b.weight.delta, (d) => `${round1(d)} lb`, "against your baseline");
  const bfPill = b.bodyFat.delta === null ? "" : deltaPill(b.bodyFat.delta, (d) => `${round1(d)} pt`, "against your baseline");
  const leanPill = b.leanMass.delta === null ? "" : deltaPill(b.leanMass.delta, (d) => `${round1(d)} lb`, "since your previous entry");

  const targetProgress = (() => {
    if (b.targetWeightLb === null) return '<span class="widget-hint">Target weight: Not set</span>';
    if (b.deltaToTargetLb === null) return `<span class="body-target-text">Target <b>${b.targetWeightLb} lb</b></span>`;
    const abs = Math.abs(b.deltaToTargetLb);
    if (abs < 0.1) return `<span class="body-target-text">Target <b>${b.targetWeightLb} lb</b> · At target</span>`;
    const dir = b.deltaToTargetLb > 0 ? "above" : "below";
    return `<span class="body-target-text">Target <b>${b.targetWeightLb} lb</b> · ${abs} lb ${dir}</span>`;
  })();

  const targetRow = targetEditOpen
    ? `
      <form class="body-target-form" data-form="body-target-weight">
        <label class="body-target-field">Target (lb)<input type="number" inputmode="decimal" step="0.1" min="50" max="600" name="target_weight_lb" value="${b.targetWeightLb ?? ""}" placeholder="e.g. 175" /></label>
        <button type="submit" class="btn small primary">Save</button>
        ${b.targetWeightLb !== null ? '<button type="button" class="btn small" data-action="clear-target-weight">Clear</button>' : ""}
        <button type="button" class="btn small" data-action="toggle-target-weight">Cancel</button>
      </form>`
    : `
      <div class="body-target-row" data-target-weight-row>
        ${targetProgress}
        <button type="button" class="btn small" data-action="toggle-target-weight">${b.targetWeightLb === null ? "Set Target" : "Edit Target"}</button>
      </div>`;

  return homeWidget({
    id: "body",
    title: "Body Composition",
    attrs: `data-body-card${weeklyDue ? ' data-weekly-due="true"' : ""}`,
    extraClass: weeklyDue ? "is-pulse-due" : "",
    expanded,
    asides: {
      default: weeklyDue ? '<span class="body-due-tag">Weekly log due</span>' : "",
      expanded: weeklyDue ? '<span class="body-due-tag">Weekly log due</span>' : '<span class="widget-hint">Trends</span>',
      slim: `<span class="slim-value"><b>${fmtWeight}</b></span><span class="slim-value">BF <b>${fmtBf}</b></span><span class="slim-value">Lean <b>${fmtLean}</b></span>`
    },
    overview: `
      <div class="body-cols">
        <div class="body-col" data-body-col="weight">
          <span class="body-col-label">Weight</span>
          <span class="body-col-val"><b>${fmtWeight}</b>${weightPill}</span>
        </div>
        <div class="body-col" data-body-col="body_fat">
          <span class="body-col-label">Body Fat</span>
          <span class="body-col-val"><b>${fmtBf}</b>${bfPill}</span>
        </div>
        <div class="body-col" data-body-col="lean_mass">
          <span class="body-col-label">Lean Mass</span>
          <span class="body-col-val"><b>${fmtLean}</b>${leanPill}</span>
        </div>
      </div>`,
    detail: `
      <div class="body-trend-list">
        <div class="trend-tile body-trend-tile" data-body-metric="weight">
          <span class="trend-label">Weight</span>
          <span class="trend-value">${fmtWeight}</span>
          ${weightPill || '<span class="delta flat" aria-label="No baseline to compare yet">—</span>'}
          ${sparkline(b.weight.points, "Weight")}
        </div>
        <div class="trend-tile body-trend-tile" data-body-metric="body_fat">
          <span class="trend-label">Body Fat</span>
          <span class="trend-value">${fmtBf}</span>
          ${bfPill || '<span class="delta flat" aria-label="No baseline to compare yet">—</span>'}
          ${sparkline(b.bodyFat.points, "Body Fat")}
        </div>
        <div class="trend-tile body-trend-tile" data-body-metric="lean_mass">
          <span class="trend-label">Lean Mass</span>
          <span class="trend-value">${fmtLean}</span>
          ${leanPill || '<span class="delta flat" aria-label="No baseline to compare yet">—</span>'}
          ${sparkline(b.leanMass.points, "Lean Mass")}
        </div>
      </div>
      ${targetRow}
      <div class="widget-foot">
        <button type="button" class="btn small primary" data-action="open-hume-editor">Log Body Composition</button>
        ${hasHume ? '<button type="button" class="btn small" data-action="open-latest-hume">Details</button>' : ""}
      </div>`
  });
}

const signedPct = (score: number | null): string => (score === null ? "—" : `${score > 0 ? "+" : ""}${score}%`);

const LOAD_SUFFIX = { per_hand: "lb each", total: "lb", bodyweight: "lb added" } as const;

function strengthWidget(s: StrengthSummary, expanded: HomeWidget | null | undefined): string {
  const count = `${s.qualifyingMovements} movement${s.qualifyingMovements === 1 ? "" : "s"}`;
  const pill = s.monthDelta === null ? "" : deltaPill(s.monthDelta, (d) => `${round1(d)} pts`, "in the last 30 days");
  const direction = s.scorePct === null ? "" : `${strengthDirection(s.scorePct)} · ${count}`;
  return homeWidget({
    id: "strength",
    title: "Composite Strength",
    attrs: "data-strength-card",
    expanded,
    asides: {
      default: `<span class="widget-hint">${direction}</span>`,
      expanded: `<span class="widget-hint">${direction}</span>`,
      slim: `<span class="slim-value"><b>${s.scorePct === null ? "No score yet" : signedPct(s.scorePct)}</b></span>${pill}`
    },
    overview: `
      <div class="strength-row"><b data-strength-score>${signedPct(s.scorePct)}</b><span class="strength-month">${
        s.scorePct === null
          ? '<span class="widget-hint">Log a weighted movement twice to see your score</span>'
          : pill && `${pill}<span class="widget-hint">30 days</span>`
      }</span></div>
      <div class="strength-bar" aria-hidden="true"><span style="transform:scaleX(${Math.round(gaugeFill(s.scorePct) * 1000) / 1000})"></span></div>
      <div class="strength-areas">${(["push", "pull", "legs"] as const)
        .map((a) => `<span data-strength-area="${a}">${titleWords(a)} <b>${signedPct(s.areas[a])}</b></span>`)
        .join("")}</div>`,
    detail: `
      ${
        s.movements.length > 0
          ? `<ul class="strength-list" aria-label="Top movements">${s.movements
              .slice(0, 4)
              .map(
                (m) => `<li data-strength-movement><span class="strength-name">${escapeHtml(m.name)}</span><span class="strength-loads">${m.firstLoad} → ${m.latestLoad} ${LOAD_SUFFIX[m.load_basis]}</span><b>${signedPct(round1(m.changePct))}</b></li>`
              )
              .join("")}</ul>`
          : '<p class="widget-empty">Each movement you log with weight at least twice counts toward your score. Your biggest gains will be listed here.</p>'
      }
      <div class="widget-foot">
        <span class="widget-hint">${s.movements.length > 0 ? `Average change since first logged, ${count}` : "No movements counted yet"}</span>
        <button type="button" class="btn small" data-nav="prs">View PRs</button>
      </div>`
  });
}

export async function renderHomeView(state: AppState): Promise<string> {
  const dayStatus = await getDayBoundaryStatus(state.db);
  const { planRecord, payload, mode: appMode, needsLiveGeneration } = await getTodayPlanForHome(
    state.db,
    dayStatus.currentTrainingDay
  );
  const [
    flaggedInjuries,
    strength,
    painSuggestions,
    trendsBundle,
    humePrompt,
    latestHume,
    integrations,
    advisoryFlags,
    pendingProposal,
    activeOverrides
  ] = await Promise.all([
    getFlaggedInjuries(state.db),
    loadStrengthSummary(state.db, dayStatus.currentTrainingDay),
    findPainToInjurySuggestions(state.db),
    computeSevenDayTrendsAndReadings(state.db, dayStatus.currentTrainingDay),
    shouldShowWeeklyHumePrompt(state.db, Boolean(state.humePromptDismissedThisOpen)),
    getLatestHumeEntry(state.db),
    loadIntegrationSettings(state.db),
    listPendingAdvisoryFlags(state.db),
    getPendingProposal(state.db),
    listActiveDayOverrides(state.db)
  ]);

  // The strip shows the week in force: Grok's stored week once generated, otherwise the profile's
  // schedule, with the user's day overrides applied.
  const schedule = await loadWeekSchedule(state.db, dayStatus.currentTrainingDay);
  const skeleton = schedule.days;
  const weekDates = skeleton.map((d) => d.date);
  const [summaries, stretchDates] = await Promise.all([
    loadWeekSummaries(state.db, weekDates),
    loadPlannedStretchDates(state.db, weekDates)
  ]);
  // A check pops in once, on the first Home render after that day was completed.
  const seen = state.seenDoneDates;
  const freshDates = new Set(seen ? [...summaries.keys()].filter((d) => !seen.has(d)) : []);
  state.seenDoneDates = new Set(summaries.keys());

  // Phase 3.5: every Home notice becomes one compact row in a single Notices card.
  const notices: NoticeOptions[] = [];

  // Pending end-of-workout export (§4.5, §5.4)
  if (state.pendingWorkoutExport) {
    notices.push({
      level: "ok",
      key: "export",
      title: "Workout saved. Export backup?",
      detail: "Keep an off-device copy in Files. Your workout stays saved on this phone either way.",
      actions: '<button class="btn small primary" data-action="export-pending-backup">Export</button>'
    });
  }

  // Pain -> Injury suggestions (§4.5)
  for (const s of painSuggestions) {
    notices.push({
      level: "warn",
      key: `pain-${s.body_area}`,
      title: `Repeated pain: ${BODY_AREA_LABELS[s.body_area]}`,
      detail: `${s.report_count} recent pain reports for this area. Adding an injury flag lets your trainer plan around it.`,
      actions: `<button class="btn small" data-action="accept-pain-injury" data-area="${s.body_area}">Add Injury</button>`
    });
  }

  // Pre-workout injury re-rating prompt (§4.0, §4.4, §4.6)
  const preWorkoutInjuryCard =
    flaggedInjuries.length > 0
      ? `
      <div class="card" data-injury-check>
        <h2>Pre-Workout Injury Check</h2>
        <p class="card-helper">1 = worst, 10 = recovered. 9 or 10 clears it.</p>
        ${flaggedInjuries
          .map(
            (inj) => `
            <div class="injury-rate-block">
              <div class="row-between">
                <strong>${escapeHtml(BODY_AREA_LABELS[inj.body_area])}</strong>
                <span class="badge">${inj.severity} · ${inj.status}</span>
              </div>
              ${injuryRatingStrip(inj.id, BODY_AREA_LABELS[inj.body_area])}
            </div>
          `
          )
          .join("")}
      </div>
    `
      : "";

  const hasInProgress = state.activeSession !== null;

  // CL-51: rest-day vs optional stretching/mobility vs normal training day.
  const isRestDay = isRestDayPayload(payload);
  const isStretchSession = !isRestDay && isStretchingSessionPayload(payload);
  const isScheduledRest =
    skeleton.find((d) => d.date === dayStatus.currentTrainingDay)?.day_kind === "rest";
  const heroBadge = isRestDay
    ? "Rest Day"
    : isStretchSession
      ? "Mobility &amp; Stretching"
      : "Training Day";
  const trainingDaysThisWeek = skeleton.filter((d) => d.day_kind !== "rest").length;
  const exerciseSummary = exerciseSummaryRows(payload);

  const fallbackSheet = renderFallbackSheet(state);

  // Phase 3: Fallback plan notice with Retry when the Grok call failed or was rejected
  if (planRecord.state === "fallback") {
    notices.push({
      level: "warn",
      key: "fallback",
      title: "Built-in Workout Active",
      detail: "The live AI plan was unavailable or did not pass the safety checks. You can start this safe built-in workout right away or retry.",
      actions: isScheduledRest
        ? ""
        : `<button type="button" class="btn small primary" data-action="generate-live-plan" ${state.grokBusy ? "disabled" : ""}>${
            state.grokBusy ? "Retrying…" : "Retry"
          }</button>`
    });
  }

  // Phase 3: ZDR warning (dismissible; never blocks training)
  if (integrations.zdr_confirmed === false && !integrations.zdr_warning_dismissed) {
    notices.push({
      level: "warn",
      key: "zdr",
      title: "xAI privacy setting not confirmed",
      detail: "The last xAI response did not confirm zero data retention. Training is not blocked.",
      actions: `<button type="button" class="icon-btn" data-action="dismiss-zdr-warning" aria-label="Dismiss">${icon("close")}</button>`
    });
  }

  // Phase 3 / CL-53: Advisory Flags ("Heads Up") card — plain-English, grouped, deduplicated.
  const flagRows = buildHeadsUpRows(advisoryFlags);
  const advisoryFlagsHtml =
    flagRows.length > 0
      ? `
      <section class="card" data-heads-up>
        <h3>Heads Up</h3>
        <p>Advisory notes from your guardrails. They never block your workout and are shared with Grok on the next call.</p>
        <div class="list-stack">
          ${flagRows
            .map(
              (row) => `
              <div class="list-row" data-heads-up-row="${escapeHtml(row.rule)}">
                <div>
                  <strong>${escapeHtml(row.title)}</strong>
                  <div class="param-key">${escapeHtml(row.detail)}</div>
                </div>
                <button type="button" class="btn small" data-action="ack-advisory-flag" data-id="${row.ids[0]}" data-ids="${row.ids.join(",")}">Acknowledge</button>
              </div>
            `
            )
            .join("")}
        </div>
        ${
          flagRows.length >= 2
            ? `<div class="btn-row"><button type="button" class="btn small" data-action="ack-all-advisory-flags">Acknowledge All</button></div>`
            : ""
        }
      </section>
    `
      : "";

  // Phase 3: Pending Day-Count / Split Proposal card
  const proposalCardHtml = pendingProposal
    ? `
      <div class="card" style="border-color:var(--accent-line)">
        <h3>Proposed Schedule Change</h3>
        <p>
          Grok recommends <strong>${pendingProposal.proposed_days_per_week} training days/week</strong>
          (${escapeHtml(pendingProposal.proposed_split_key)}) starting <strong>${escapeHtml(pendingProposal.proposed_start_date)}</strong>.
        </p>
        ${
          pendingProposal.reason
            ? `<details class="fold" data-persist-open="proposal-why"><summary>Why?</summary><p>${escapeHtml(pendingProposal.reason)}</p></details>`
            : ""
        }
        <div class="btn-row" style="margin-top:10px">
          <button type="button" class="btn small primary" data-action="decide-proposal" data-id="${pendingProposal.id}" data-decision="approved">Approve</button>
          <button type="button" class="btn small" data-action="decide-proposal" data-id="${pendingProposal.id}" data-decision="declined">Decline</button>
        </div>
      </div>
    `
    : "";

  // Phase 3: User Day Overrides drawer
  const dayOverrideSheet = state.dayOverrideFormOpen
    ? bottomSheet({
        id: "day-override",
        title: "Schedule Day Override",
        closeAction: "close-day-override",
        body: `
      <form data-form="add-day-override">
        <p>Add an extra training day or remove a planned day. Grok will program around your override.</p>
        <p>This week has ${trainingDaysThisWeek} training day${trainingDaysThisWeek === 1 ? "" : "s"} planned. You can train up to 6 days a week.${
          trainingDaysThisWeek >= 6 ? " You are already at 6 training days this week." : ""
        }</p>
        <div class="form-grid" style="margin-top:8px">
          <label>Override type
            <select name="kind">
              <option value="extra_day">Add Extra Training Day</option>
              <option value="remove_day">Remove Planned Day</option>
            </select>
          </label>
          <label>Date
            <input type="date" name="date" required value="${escapeHtml(dayStatus.currentTrainingDay)}" />
          </label>
          <label>Note
            <input type="text" name="note" placeholder="Optional note for Grok" />
          </label>
        </div>
        <div class="btn-row" style="margin-top:12px">
          <button type="submit" class="btn primary">Save Override</button>
          <button type="button" class="btn" data-action="close-day-override">Cancel</button>
        </div>
        ${
          activeOverrides.length > 0
            ? `<div class="list-stack" style="margin-top:10px">${activeOverrides
                .map(
                  (o) => `
                <div class="list-row">
                  <span><strong>${escapeHtml(formatFriendlyDate(o.date))}</strong> · ${o.kind === "remove_day" ? "Rest day" : "Extra training day"}${o.note ? ` · ${escapeHtml(o.note)}` : ""}</span>
                  <button type="button" class="btn small" data-action="cancel-day-override" data-id="${o.id}">Remove</button>
                </div>
              `
                )
                .join("")}</div>`
            : ""
        }
      </form>
    `
      })
    : "";

  // Phase 2: suspect night, weekly Hume Pod prompt and missing data
  if (trendsBundle.quality.suspect_night.is_suspect) {
    notices.push({
      level: "warn",
      key: "suspect-night",
      title: `Suspect night flagged${
        trendsBundle.quality.suspect_night.day ? ` for ${formatFriendlyDate(trendsBundle.quality.suspect_night.day)}` : ""
      }`,
      detail: trendsBundle.quality.suspect_night.reasons.join("; ")
    });
  }

  if (humePrompt.show && !state.humeEditorOpen) {
    notices.push({
      level: "info",
      key: "weekly-hume",
      title: "Weekly Hume Pod entry",
      detail:
        humePrompt.daysSinceLast !== null
          ? `It has been ${humePrompt.daysSinceLast} days since your last Hume Pod entry.`
          : "Log your 5 Hume Pod metrics to track body fat, lean mass, and skeletal muscle mass.",
      actions: `<button type="button" class="btn small primary" data-action="open-hume-editor">Log Now</button><button type="button" class="icon-btn" data-action="dismiss-hume-prompt" aria-label="Later">${icon("close")}</button>`
    });
  }

  for (const b of trendsBundle.quality.banners) {
    notices.push({
      level: b.level === "warn" ? "warn" : "info",
      key: `data-${b.source}`,
      title: b.title,
      detail: b.detail,
      actions:
        b.actionType === "import-hae"
          ? `<label class="btn small" for="home-hae-file-input">${escapeHtml(b.actionLabel)}</label><input id="home-hae-file-input" class="hidden-file" type="file" accept="application/json,.json" data-hae-input="1" />`
          : `<button type="button" class="btn small" data-action="${
              b.actionType === "open-hume" ? "open-hume-editor" : "open-integrations-from-home"
            }">${escapeHtml(b.actionLabel)}</button>`
    });
  }

  // Review Item 3: the header bell adds this to its count.
  state.homeNoticeCount = notices.length;
  const notificationSheet =
    state.fallbackMenuOpen || state.dayOverrideFormOpen ? "" : renderNotificationSheet(state, notices);

  // The compact calendar is pinned under the header and launches the workout (§4.3 #1, §4.7).
  const todayAction = resolveTodayAction({
    inProgress: hasInProgress,
    restDay: isRestDay,
    completed: summaries.has(dayStatus.currentTrainingDay),
    scheduledRest: isScheduledRest,
    needsLiveGeneration,
    planRecord,
    busy: Boolean(state.grokBusy)
  });
  const weekCtx: WeekContext = {
    today: dayStatus.currentTrainingDay,
    summaries,
    stretchDates,
    todayAction,
    freshDates,
    todayPlan: isRestDay ? null : { lifts: payload.exercises.length, minutes: payload.est_minutes },
    planStart: (await state.db.getAll("profile"))[0]?.onboarding_completed_at?.slice(0, 10) ?? null
  };
  const cta = hasInProgress
    ? '<div class="strip-cta"><button type="button" class="btn small primary" data-nav="workout">Resume Workout →</button></div>'
    : state.grokBusy
      ? '<div class="strip-cta busy-line" role="status">Building your live workout…</div>'
      : todayAction.kind === "generate"
        ? `<div class="strip-cta">
            <button type="button" class="btn small primary" data-action="generate-live-plan">Generate Today's Workout</button>
            <button type="button" class="btn small" data-action="open-fallback-menu">Other Options</button>
          </div>`
        : "";
  // Everything the old Today card listed, folded into the open week.
  const calibrationDoneToday = summaries.get(dayStatus.currentTrainingDay)?.calibration === true && !hasInProgress;
  const planDetails = `
    <details class="week-plan" data-today-card data-persist-open="today-plan">
      <summary>Today's Plan${icon("chevron")}</summary>
      <p><strong>${escapeHtml(cleanDayLabel(payload.day_label))}</strong></p>
      <p>${heroBadge} · ${escapeHtml(formatFriendlyDate(dayStatus.currentTrainingDay))}${isRestDay ? "" : ` · ${payload.est_minutes} min`}</p>
      <p>${escapeHtml(cleanPlanSummary(payload.grok_summary))}</p>
      ${
        payload.warmup
          ? `<p data-home-warmup><strong>Warm-up: ${escapeHtml(payload.warmup.equipment_name)} · ${payload.warmup.minutes} min</strong>, easy pace</p>`
          : payload.exercises.some((ex) => ex.sets.some((st) => st.set_type === "warmup"))
            ? `<p data-home-warmup><strong>Warm-up:</strong> start with lighter sets on your opening lift</p>`
            : ""
      }
      ${
        payload.cardio_session
          ? `<p data-home-cardio><strong>Cardio: ${escapeHtml(payload.cardio_session.equipment_name)} · ${payload.cardio_session.minutes} min</strong>, ${escapeHtml(payload.cardio_session.effort)} effort</p>`
          : ""
      }
      ${payload.exercises.length > 0 ? `<ul class="summary-list">${exerciseSummary}</ul>` : ""}
      ${isRestDay ? "<p>Stretching won't count as a training day.</p>" : ""}
    </details>`;
  // The calibration session finished today, so today is done: no new plan is offered for it.
  const todayPlan = calibrationDoneToday
    ? `
    <details class="week-plan" data-today-card data-today-complete="calibration" data-persist-open="today-plan">
      <summary>Today's Plan${icon("chevron")}</summary>
      <p><strong>Calibration complete</strong></p>
      <p>Calibration · ${escapeHtml(formatFriendlyDate(dayStatus.currentTrainingDay))}</p>
      <p>Today's training is done. Your starting weights are saved, and your first regular workout is on your next training day.</p>
    </details>`
    : planDetails;

  // Safety and schedule cards that need an answer share one slim row, so Home never scrolls.
  const alerts = [
    ...(flaggedInjuries.length > 0 ? ["Injury check"] : []),
    ...(pendingProposal ? ["Schedule change"] : []),
    ...(flagRows.length > 0 ? [`${flagRows.length} heads up`] : [])
  ];
  if (alerts.length === 0 && state.homeSheet === "alerts") state.homeSheet = null;
  const alertRow =
    alerts.length > 0
      ? `<button type="button" class="alert-row" data-action="open-home-alerts" aria-haspopup="dialog">${icon("alert")}<span><b>Before You Train</b> ${alerts.join(" · ")}</span>${icon("chevron")}</button>`
      : "";

  const health = healthWidgetTrends(trendsBundle.trends_7d);
  const bodyComp = await loadBodyCompSummary(state.db, trendsBundle.trends_7d, trendsBundle.readings);
  const todayMenu = [
    ...(appMode === "live" && !hasInProgress && !isScheduledRest && !calibrationDoneToday
      ? [
          {
            label: needsLiveGeneration ? "Get Live Workout" : "Refresh Live Plan",
            action: "generate-live-plan",
            disabled: Boolean(state.grokBusy)
          }
        ]
      : []),
    { label: "Other Workout Options", action: "open-fallback-menu" }
  ];

  // Both views of the calendar card are drawn together, so opening it never waits on anything.
  const fullWeek = await renderWeekWithMoves(state, weekCtx, { menu: todayMenu, extra: todayPlan }).catch((err) => {
    console.error("The full week could not be drawn", err);
    return '<p class="week-hint">Your full week could not be loaded. Please reopen the app.</p>';
  });
  const calendarCard = renderWeekCard(skeleton, weekCtx, { open: Boolean(state.weekOpen), full: fullWeek, cta });

  // One sheet at a time, most specific first.
  const sheet =
    fallbackSheet ||
    dayOverrideSheet ||
    (state.homeSheet === "hume" && latestHume
      ? bottomSheet({
          id: "latest-hume",
          title: "Latest Hume Pod",
          closeAction: "close-home-sheet",
          body: renderHumeSummaryMetrics(latestHume)
        })
      : "") ||
    (state.homeSheet === "alerts"
      ? bottomSheet({
          id: "alerts",
          title: "Before You Train",
          closeAction: "close-home-sheet",
          body: `${preWorkoutInjuryCard}${proposalCardHtml}${advisoryFlagsHtml}`
        })
      : "") ||
    notificationSheet;

  return `
    ${calendarCard}
    <div class="home-dash" data-home-dash>
      ${alertRow}
      ${strengthWidget(strength, state.homeExpandedWidget)}
      ${healthWidget(health, state.homeExpandedWidget)}
      ${bodyWidget(bodyComp, state.homeExpandedWidget, humePrompt.show, latestHume !== null, Boolean(state.bodyTargetEditOpen))}
    </div>
    ${sheet}
  `;
}
