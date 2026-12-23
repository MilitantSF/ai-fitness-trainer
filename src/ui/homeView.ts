import { computeCompositeStrengthScore } from "../catalog/catalog.ts";
import { FALLBACK_SLOTS } from "../db/enums.ts";
import {
  BODY_AREA_LABELS,
  findPainToInjurySuggestions,
  getFlaggedInjuries
} from "../injuries/injuries.ts";
import { getDayBoundaryStatus } from "../logging/dayBoundary.ts";
import { listCompletedWorkouts } from "../logging/logger.ts";
import { isStretchOnlyPlan } from "../plans/movementMeta.ts";
import { loadWeekSchedule } from "../plans/schedule.ts";
import { isRestDayPayload, isStretchingSessionPayload } from "../plans/stretching.ts";
import type { WorkoutPlanPayload } from "../plans/types.ts";
import { loadIntegrationSettings } from "../data/settingsStore.ts";
import {
  getPendingProposal,
  getTodayPlanForHome,
  listActiveDayOverrides,
  listPendingAdvisoryFlags
} from "../grok/planEngine.ts";
import { getLatestHumeEntry, shouldShowWeeklyHumePrompt } from "../data/hume.ts";
import { computeSevenDayTrendsAndReadings, type NumericTrendSeries } from "../data/trends.ts";
import { renderHumeEntryForm, renderHumeSummaryMetrics } from "./humeView.ts";
import { deltaPill, sparkline, strengthDirection, strengthGauge, trendDelta } from "./charts.ts";
import { bottomSheet, injuryRatingStrip, noticeRow, overflowMenu, statusChip, type NoticeOptions } from "./components.ts";
import { icon } from "./icons.ts";
import { escapeHtml, formatFriendlyDate, type AppState } from "./state.ts";

/** "full body" / "safe_standard" → "Full Body" / "Safe Standard". */
function titleWords(text: string): string {
  return text.replace(/_/g, " ").replace(/\b[a-z]/g, (c) => c.toUpperCase());
}

export interface HeadsUpRow {
  rule: string;
  title: string;
  detail: string;
  ids: number[];
}

const RULE_TITLES: Record<string, string> = {
  V29b: "Weekly muscle coverage",
  V12: "Effort above your RPE limit",
  V30b: "Added day muscle spacing"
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

/**
 * Review Item 3: pending Home notices live in the Notification Center sheet, opened from the
 * header bell, so the primary workout card always sits at the top of Home.
 */
function renderNotificationSheet(notices: NoticeOptions[]): string {
  return bottomSheet({
    id: "notifications",
    title: `Notifications (${notices.length})`,
    closeAction: "close-notifications",
    body: `<div class="notification-list" data-notifications>${notices.map(noticeRow).join("")}</div>`
  });
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

export async function renderHomeView(state: AppState): Promise<string> {
  const dayStatus = await getDayBoundaryStatus(state.db);
  const { planRecord, payload, mode: appMode, needsLiveGeneration } = await getTodayPlanForHome(
    state.db,
    dayStatus.currentTrainingDay
  );
  const [
    flaggedInjuries,
    completedLogs,
    strengthScore,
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
    listCompletedWorkouts(state.db),
    computeCompositeStrengthScore(state.db),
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
  const stretchPlanIds = new Set(
    (await state.db.getAll("workout_plans"))
      .filter((p) => isStretchOnlyPlan(p.plan_json as WorkoutPlanPayload | null))
      .map((p) => p.id)
  );
  // An optional stretching session does not check off a training day.
  const completedDates = new Set(
    completedLogs
      .filter((l) => !(l.counts_as_training === false || (l.plan_id !== null && stretchPlanIds.has(l.plan_id))))
      .map((l) => l.date)
  );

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

  // 24h Day Boundary Rollover prompt (§3.4)
  if (dayStatus.shouldPromptRollover || state.inProgressRolloverConfirm) {
    notices.push({
      level: "warn",
      key: "rollover",
      title: `${formatFriendlyDate(dayStatus.currentTrainingDay)} has been open ${dayStatus.hoursElapsed}h`,
      detail: dayStatus.hasInProgressWorkout
        ? "A workout is in progress. Starting a new day will not close your active workout."
        : "Roll over to a new 24-hour training day whenever you are ready.",
      actions: `<button class="btn small primary" data-action="rollover-day" data-confirm="${
        dayStatus.hasInProgressWorkout ? "1" : "0"
      }">${dayStatus.hasInProgressWorkout ? "Confirm New Day" : "Start New Day"}</button>`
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
      <div class="card">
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

  // Thin Monday–Sunday Calendar Strip (§4.7)
  const calendarStrip = `
    <div class="calendar-strip" aria-label="Weekly training calendar">
      ${skeleton
        .map((d) => {
          const isToday = d.date === dayStatus.currentTrainingDay;
          const isDone = completedDates.has(d.date);
          const isPlanned = d.day_kind !== "rest";
          return `
            <div class="cal-day ${isToday ? "today" : ""}"${isToday ? ' aria-current="date"' : ""}>
              <span class="cal-wd">${d.weekday.toUpperCase()}</span>
              <span class="cal-mark ${isDone ? "done" : isPlanned ? "dot" : "rest"}" role="img" aria-label="${
                isDone ? "Completed" : isPlanned ? "Planned" : "Rest"
              }">${isDone ? icon("checkCircle") : isPlanned ? "" : icon("minus")}</span>
            </div>
          `;
        })
        .join("")}
    </div>
  `;

  // Dominant Today's Workout Card (§4.3 #1, §4.8)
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
  const exerciseSummary = payload.exercises
    .map(
      (ex) => `
      <li class="summary-ex">${(() => {
        const workingSets = ex.sets.filter((st) => st.set_type !== "warmup");
        const ref = workingSets[0] ?? ex.sets[0];
        const warm = workingSets.length > 0 ? ex.sets.length - workingSets.length : 0;
        const load =
          ex.load_basis === "bodyweight" ? "Bodyweight" : (ref?.load ?? 0) > 0 ? `${ref!.load} lb` : "Choose load";
        return `
          <span class="summary-name">${escapeHtml(ex.movement_name)}${
            warm > 0 ? `<span class="summary-tag">+ ${warm} warm-up set${warm === 1 ? "" : "s"}</span>` : ""
          }</span>
          <span class="summary-sets">${workingSets.length || ex.sets.length} × ${ref?.rep_min ?? 8}–${ref?.rep_max ?? 10}</span>
          <span class="summary-load">${load}</span>`;
      })()}
      </li>
    `
    )
    .join("");

  const fallbackSheet = state.fallbackMenuOpen
    ? bottomSheet({
        id: "fallback",
        title: "Other Workout Options",
        closeAction: "close-fallback-menu",
        body: `
        <p>Built strictly from your owned equipment and history. Never calls Grok.</p>
        <label class="stacked-field" style="margin:0 0 10px">Workout type
          <select data-action="change-fallback-slot">
            ${FALLBACK_SLOTS.map(
              (slot) =>
                `<option value="${slot}" ${state.fallbackSlot === slot ? "selected" : ""}>${titleWords(slot)}</option>`
            ).join("")}
          </select>
        </label>
        <div class="list-stack">
          ${state.fallbackCandidates
            .map(
              (c) => `
              <div class="list-row">
                <div>
                  <strong>${escapeHtml(c.label)}</strong>
                  <div class="param-key">${escapeHtml(titleWords(c.tier))} · ${escapeHtml(c.subtitle)}</div>
                </div>
                <button class="btn small primary" data-action="start-fallback" data-candidate-id="${escapeHtml(c.id)}">Start</button>
              </div>
            `
            )
            .join("")}
        </div>
      `
      })
    : "";

  // Phase 3: Fallback plan notice with Retry when the Grok call failed or was rejected
  if (planRecord.state === "fallback") {
    notices.push({
      level: "warn",
      key: "fallback",
      title: "Fallback Workout Active",
      detail: "Live AI plan was unavailable or rejected by guardrails. You can start this safe fallback right away or retry.",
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
      title: "Zero Data Retention not confirmed",
      detail: "The last xAI response did not include a confirmed zero-data-retention header. Training is not blocked.",
      actions: `<button type="button" class="icon-btn" data-action="dismiss-zdr-warning" aria-label="Dismiss">${icon("close")}</button>`
    });
  }

  // Phase 3 / CL-53: Advisory Flags ("Heads Up") card — plain-English, grouped, deduplicated.
  const flagRows = buildHeadsUpRows(advisoryFlags);
  const advisoryFlagsHtml =
    flagRows.length > 0
      ? `
      <details class="card fold" data-heads-up data-persist-open="heads-up">
        <summary><span>Heads Up</span><span class="fold-count">${flagRows.length}</span></summary>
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
      </details>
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

  // Review Item 3: the header bell shows this count; 0 hides the bell entirely.
  state.homeNoticeCount = notices.length;
  if (notices.length === 0) state.notificationsOpen = false;
  const notificationSheet =
    notices.length > 0 && state.notificationsOpen && !state.fallbackMenuOpen && !state.dayOverrideFormOpen
      ? renderNotificationSheet(notices)
      : "";
  const humeEditorHtml = state.humeEditorOpen ? renderHumeEntryForm(null) : "";

  // Phase 2 / 3.5: 7-day trends with sparklines from the stored daily values
  const t = trendsBundle.trends_7d;
  const trendRows: Array<[string, NumericTrendSeries | null, (v: number) => string, (abs: number) => string]> = [
    ["Weight", t.weight, (v) => `${v} lb`, (d) => `${round1(d)} lb`],
    ["Body Fat", t.body_fat, (v) => `${v}%`, (d) => `${round1(d)} pt`],
    ["Sleep", t.sleep, (v) => `${(v / 3600).toFixed(1)} h`, (d) => `${Math.round(d / 60)} min`],
    ["HRV", t.hrv, (v) => `${v} ms`, (d) => `${round1(d)} ms`],
    ["Resting HR", t.resting_hr, (v) => `${v} bpm`, (d) => `${round1(d)} bpm`],
    ["Readiness", t.readiness, (v) => String(v), (d) => String(round1(d))]
  ];
  const hasDelta = trendRows.some(([, series]) => trendDelta(series) !== null);
  const trendsCard = `
    <section class="card" data-trends>
      <div class="card-head centered">
        <h3>7-Day Trends</h3>
        ${overflowMenu("trends", "7-Day Trends options", [{ label: "Log Hume", action: "open-hume-editor" }])}
      </div>
      <div class="trend-list">
        ${trendRows
          .map(([label, series, value, change]) => {
            const delta = trendDelta(series);
            return `
          <div class="trend-row">
            <div><span class="trend-label">${label}</span><span class="trend-value">${
              series?.mean_7d !== null && series?.mean_7d !== undefined ? value(series.mean_7d) : "—"
            }</span></div>
            ${sparkline(series?.daily ?? Array<null>(7).fill(null), label)}
            ${delta === null ? '<span class="delta flat" aria-label="No baseline to compare yet">—</span>' : deltaPill(delta, change, "against your baseline")}
          </div>`;
          })
          .join("")}
      </div>
      <p class="trends-note">7-day averages${hasDelta ? ", with change from your longer baseline" : ". Changes appear once you have more than a week of readings"}.</p>
      ${
        latestHume
          ? `<details class="fold" data-persist-open="latest-hume"><summary>Latest Hume Pod</summary>${renderHumeSummaryMetrics(latestHume)}</details>`
          : ""
      }
    </section>
  `;

  const score = strengthScore.scorePct;
  const strengthCard = `
    <section class="card hero-card strength-card" data-strength-card>
      <h3>Composite Strength Score</h3>
      ${strengthGauge(score)}
      ${
        score === null
          ? '<p>Log at least 2 sessions of a weighted movement to see your score.</p>'
          : `<div class="pill-row">
              ${statusChip(strengthDirection(score), score >= 0.5 ? "ok" : "muted")}
              ${statusChip(`${strengthScore.qualifyingMovements} movement${strengthScore.qualifyingMovements === 1 ? "" : "s"}`, "muted")}
            </div>`
      }
    </section>
  `;

  const todayMenu = overflowMenu("today", "More options for today", [
    ...(appMode === "live" && !hasInProgress && !isScheduledRest
      ? [
          {
            label: needsLiveGeneration ? "Get Live Workout" : "Refresh Live Plan",
            action: "generate-live-plan",
            disabled: Boolean(state.grokBusy)
          }
        ]
      : []),
    { label: "Other Workout Options", action: "open-fallback-menu" },
    { label: "Log Unplanned Workout", action: "start-unplanned-workout" },
    { label: "Day Override", action: "open-day-override" },
    { label: "Start New Day", action: "rollover-day", data: { confirm: "0" }, tag: "Testing" }
  ]);

  return `
    ${humeEditorHtml}
    ${calendarStrip}

    <section class="card hero-card" data-today-card>
      <div class="card-head">
        <span class="hero-badge">${heroBadge} · ${escapeHtml(formatFriendlyDate(dayStatus.currentTrainingDay))}${
          isRestDay ? "" : ` · ${payload.est_minutes} min`
        }</span>
        ${todayMenu}
      </div>
      <h2 class="hero-title">${escapeHtml(payload.day_label)}</h2>
      <p>${escapeHtml(payload.grok_summary)}</p>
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
      <div class="btn-row" style="margin-top:14px">
        ${
          hasInProgress
            ? '<button class="btn primary big-cta" data-nav="workout">Resume Active Workout</button>'
            : isRestDay
              ? `<button class="btn primary big-cta" data-action="generate-stretching-session" ${state.grokBusy ? "disabled" : ""}>${
                  state.grokBusy ? "Generating…" : "Generate Stretching Session"
                }</button>`
              : `<button class="btn primary big-cta" data-action="start-today-workout" data-plan-id="${planRecord.id}">${
                  isStretchSession ? "Start Stretching Session" : "Start Today's Workout"
                }</button>`
        }
      </div>
      ${isRestDay && !hasInProgress ? '<p class="hero-caption">Stretching won\'t count as a training day.</p>' : ""}
      ${state.grokBusy && !isRestDay ? '<div class="busy-line" role="status">Building your live workout…</div>' : ""}
    </section>

    ${proposalCardHtml}
    ${advisoryFlagsHtml}
    ${preWorkoutInjuryCard}
    ${trendsCard}
    ${strengthCard}
    ${fallbackSheet}
    ${dayOverrideSheet}
    ${notificationSheet}
  `;
}
