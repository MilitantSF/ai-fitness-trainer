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
import { computeSevenDayTrendsAndReadings } from "../data/trends.ts";
import { renderHumeEntryForm, renderHumeSummaryMetrics } from "./humeView.ts";
import { escapeHtml, type AppState } from "./state.ts";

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

  // Pending end-of-workout export banner (§4.5, §5.4)
  const pendingExportBanner = state.pendingWorkoutExport
    ? `
      <div class="banner ok" role="status">
        <div class="banner-row">
          <strong>Workout saved. Export backup?</strong>
          <button class="btn small primary" data-action="export-pending-backup">Export</button>
        </div>
        <p>Keep an off-device copy in Files. Dismissing keeps your workout saved locally.</p>
      </div>
    `
    : "";

  // 24h Day Boundary Rollover prompt (§3.4)
  const rolloverBanner =
    dayStatus.shouldPromptRollover || state.inProgressRolloverConfirm
      ? `
      <div class="banner warn" role="status">
        <div class="banner-row">
          <strong>Training day ${escapeHtml(dayStatus.currentTrainingDay)} has been open ${dayStatus.hoursElapsed}h</strong>
          <button class="btn small primary" data-action="rollover-day" data-confirm="${
            dayStatus.hasInProgressWorkout ? "1" : "0"
          }">${dayStatus.hasInProgressWorkout ? "Confirm New Day" : "Start New Day"}</button>
        </div>
        ${
          dayStatus.hasInProgressWorkout
            ? "<p>A workout is currently in progress. Starting a new day will NOT close your active workout.</p>"
            : "<p>Roll over to a new 24-hour training day whenever you are ready.</p>"
        }
      </div>
    `
      : "";

  // Pain -> Injury suggestion banner (§4.5)
  const suggestionBanner =
    painSuggestions.length > 0
      ? `
      <div class="banner warn">
        <strong>Repeated pain reports detected</strong>
        ${painSuggestions
          .map(
            (s) => `
            <div class="banner-row" style="margin-top:4px">
              <span>${escapeHtml(BODY_AREA_LABELS[s.body_area])}: ${s.report_count} reports in window</span>
              <button class="btn small" data-action="accept-pain-injury" data-area="${s.body_area}">Add Injury Flag</button>
            </div>
          `
          )
          .join("")}
      </div>
    `
      : "";

  // Pre-workout injury re-rating prompt (§4.0, §4.4, §4.6)
  const preWorkoutInjuryCard =
    flaggedInjuries.length > 0
      ? `
      <div class="card">
        <h2>Pre-Workout Injury Check</h2>
        <p>Rate how each flagged area feels today (1 = worst, 10 = fully recovered). <strong>9 or 10 will clear injury.</strong></p>
        ${flaggedInjuries
          .map(
            (inj) => `
            <div class="injury-rate-block">
              <div class="row-between">
                <strong>${escapeHtml(BODY_AREA_LABELS[inj.body_area])}</strong>
                <span class="badge">${inj.severity} · ${inj.status}</span>
              </div>
              <div class="rating-strip" role="group" aria-label="Rate ${escapeHtml(BODY_AREA_LABELS[inj.body_area])}">
                ${Array.from({ length: 10 }, (_, idx) => {
                  const score = idx + 1;
                  const cls = score >= 9 ? "clear-score" : score >= 7 ? "mod-score" : "";
                  return `<button class="rate-btn ${cls}" data-action="rate-injury" data-id="${inj.id}" data-score="${score}" data-ctx="pre_workout">${score}</button>`;
                }).join("")}
              </div>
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
            <div class="cal-day ${isToday ? "today" : ""}">
              <span class="cal-wd">${d.weekday.toUpperCase()}</span>
              <span class="cal-mark ${isDone ? "done" : isPlanned ? "dot" : ""}">${
                isDone ? "✓" : isPlanned ? "•" : "–"
              }</span>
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
  const modeLabel = appMode === "live" ? "Live AI" : "Fixture Mode";
  const heroBadge = isRestDay
    ? "Rest Day"
    : isStretchSession
      ? "Mobility &amp; Stretching"
      : "Training Day";
  const trainingDaysThisWeek = skeleton.filter((d) => d.day_kind !== "rest").length;
  const exerciseSummary = payload.exercises
    .map(
      (ex) => `
      <li class="summary-ex">
        <span><strong>${escapeHtml(ex.movement_name)}</strong></span>
        <span class="param-key">${(() => {
          const workingSets = ex.sets.filter((st) => st.set_type !== "warmup");
          const ref = workingSets[0] ?? ex.sets[0];
          const warm = ex.sets.length - workingSets.length;
          return `${workingSets.length || ex.sets.length}×${ref?.rep_min ?? 8}–${ref?.rep_max ?? 10} · ${
            ex.load_basis === "bodyweight" ? "BW" : (ref?.load ?? 0) > 0 ? `${ref!.load} lb` : "choose load"
          }${warm > 0 ? ` + ${warm} warm-up` : ""}`;
        })()}</span>
      </li>
    `
    )
    .join("");

  const fallbackDrawer = state.fallbackMenuOpen
    ? `
      <div class="card" style="border-color:var(--accent)">
        <div class="row-between">
          <h3>Other Workout Options</h3>
          <button class="btn small" data-action="close-fallback-menu">Close</button>
        </div>
        <p>Built strictly from your owned equipment and history. Never calls Grok.</p>
        <div class="param-toolbar" style="margin-top:8px">
          <label class="param-key">Slot:
            <select data-action="change-fallback-slot">
              ${FALLBACK_SLOTS.map(
                (slot) =>
                  `<option value="${slot}" ${state.fallbackSlot === slot ? "selected" : ""}>${slot}</option>`
              ).join("")}
            </select>
          </label>
        </div>
        <div class="list-stack">
          ${state.fallbackCandidates
            .map(
              (c) => `
              <div class="list-row">
                <div>
                  <strong>${escapeHtml(c.label)}</strong>
                  <div class="param-key">${escapeHtml(c.tier)} · ${escapeHtml(c.subtitle)}</div>
                </div>
                <button class="btn small primary" data-action="start-fallback" data-candidate-id="${escapeHtml(c.id)}">Start</button>
              </div>
            `
            )
            .join("")}
        </div>
      </div>
    `
    : "";



  // Phase 3: ZDR warning banner (dismissible; never blocks training)
  const zdrBanner =
    integrations.zdr_confirmed === false && !integrations.zdr_warning_dismissed
      ? `
      <div class="banner warn" role="status">
        <div class="banner-row">
          <strong>Zero Data Retention not confirmed</strong>
          <button type="button" class="btn small" data-action="dismiss-zdr-warning">Dismiss</button>
        </div>
        <p>The last xAI response did not include a confirmed zero-data-retention header. Training is not blocked.</p>
      </div>
    `
      : "";

  // Phase 3: Fallback banner with Retry button when Grok call failed or was rejected
  const fallbackPlanBanner =
    planRecord.state === "fallback"
      ? `
      <div class="banner warn" role="status">
        <div class="banner-row">
          <strong>Fallback Workout Active</strong>
          ${
            isScheduledRest
              ? ""
              : `<button type="button" class="btn small primary" data-action="generate-live-plan" ${state.grokBusy ? "disabled" : ""}>${
                  state.grokBusy ? "Retrying…" : "Retry Live Grok"
                }</button>`
          }
        </div>
        <p>Live AI plan was unavailable or rejected by guardrails. You can start this safe fallback right away or retry.</p>
      </div>
    `
      : "";

  // Phase 3 / CL-53: Advisory Flags ("Heads Up") card — plain-English, grouped, deduplicated.
  const flagRows = buildHeadsUpRows(advisoryFlags);
  const advisoryFlagsHtml =
    flagRows.length > 0
      ? `
      <div class="card" data-heads-up>
        <div class="banner-row">
          <h3>Heads Up (${flagRows.length})</h3>
          ${
            flagRows.length >= 2
              ? `<button type="button" class="btn small" data-action="ack-all-advisory-flags">Acknowledge All</button>`
              : ""
          }
        </div>
        <p>Advisory notes from your guardrails. They never block your workout and are shared with Grok on the next call.</p>
        <div class="list-stack" style="margin-top:8px">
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
      </div>
    `
      : "";

  // Phase 3: Pending Day-Count / Split Proposal card
  const proposalCardHtml = pendingProposal
    ? `
      <div class="card" style="border-color:var(--accent)">
        <h3>Proposed Schedule Change</h3>
        <p>
          Grok recommends <strong>${pendingProposal.proposed_days_per_week} training days/week</strong>
          (${escapeHtml(pendingProposal.proposed_split_key)}) starting <strong>${escapeHtml(pendingProposal.proposed_start_date)}</strong>.
        </p>
        ${pendingProposal.reason ? `<p class="param-key">${escapeHtml(pendingProposal.reason)}</p>` : ""}
        <div class="btn-row" style="margin-top:10px">
          <button type="button" class="btn small primary" data-action="decide-proposal" data-id="${pendingProposal.id}" data-decision="approved">Approve</button>
          <button type="button" class="btn small" data-action="decide-proposal" data-id="${pendingProposal.id}" data-decision="declined">Decline</button>
        </div>
      </div>
    `
    : "";

  // Phase 3: User Day Overrides drawer
  const dayOverrideDrawer = state.dayOverrideFormOpen
    ? `
      <form class="card" data-form="add-day-override" style="border-color:var(--accent)">
        <div class="row-between">
          <h3>Schedule Day Override</h3>
          <button type="button" class="btn small" data-action="close-day-override">Close</button>
        </div>
        <p>Add an extra training day or remove a planned day. Grok will program around your override.</p>
        <p class="param-key">This week has ${trainingDaysThisWeek} training day${trainingDaysThisWeek === 1 ? "" : "s"} planned. You can add extra training days up to 6 days a week (soft ceiling).${
          trainingDaysThisWeek >= 6 ? " You are already at 6 training days this week." : ""
        }</p>
        <div class="form-grid" style="margin-top:8px">
          <label>Override Type
            <select name="kind">
              <option value="extra_day">Add Extra Training Day</option>
              <option value="remove_day">Remove Planned Day (Rest)</option>
            </select>
          </label>
          <label>Date
            <input type="date" name="date" required value="${escapeHtml(dayStatus.currentTrainingDay)}" />
          </label>
          <label>Note
            <input type="text" name="note" placeholder="Optional note for Grok" />
          </label>
        </div>
        <div class="btn-row" style="margin-top:10px">
          <button type="submit" class="btn small primary">Save Override</button>
          <button type="button" class="btn small" data-action="close-day-override">Cancel</button>
        </div>
        ${
          activeOverrides.length > 0
            ? `<div class="list-stack" style="margin-top:10px">${activeOverrides
                .map(
                  (o) => `
                <div class="list-row">
                  <span><strong>${escapeHtml(o.date)}</strong> · ${escapeHtml(o.kind)} ${o.note ? `(${escapeHtml(o.note)})` : ""}</span>
                  <button type="button" class="btn small" data-action="cancel-day-override" data-id="${o.id}">Remove</button>
                </div>
              `
                )
                .join("")}</div>`
            : ""
        }
      </form>
    `
    : "";

  // Phase 2: Suspect-night badge & missing-data banners
  const suspectNightBanner = trendsBundle.quality.suspect_night.is_suspect
    ? `
      <div class="banner warn" role="status">
        <strong>Suspect night flagged (${escapeHtml(trendsBundle.quality.suspect_night.day ?? "")})</strong>
        <p>${escapeHtml(trendsBundle.quality.suspect_night.reasons.join("; "))}</p>
      </div>
    `
    : "";

  const missingDataBanners =
    trendsBundle.quality.banners.length > 0
      ? trendsBundle.quality.banners
          .map((b) => {
            if (b.actionType === "import-hae") {
              return `
                <div class="banner ${b.level === "warn" ? "warn" : "info"}" role="status">
                  <div class="banner-row">
                    <strong>${escapeHtml(b.title)}</strong>
                    <label class="btn small" for="home-hae-file-input">${escapeHtml(b.actionLabel)}</label>
                    <input id="home-hae-file-input" class="hidden-file" type="file" accept="application/json,.json" data-hae-input="1" />
                  </div>
                  <p>${escapeHtml(b.detail)}</p>
                </div>
              `;
            }
            const actionAttr =
              b.actionType === "open-hume"
                ? 'data-action="open-hume-editor"'
                : 'data-action="open-integrations-from-home"';
            return `
              <div class="banner ${b.level === "warn" ? "warn" : "info"}" role="status">
                <div class="banner-row">
                  <strong>${escapeHtml(b.title)}</strong>
                  <button type="button" class="btn small" ${actionAttr}>${escapeHtml(b.actionLabel)}</button>
                </div>
                <p>${escapeHtml(b.detail)}</p>
              </div>
            `;
          })
          .join("")
      : "";

  // Phase 2: Weekly Hume Pod prompt (dismissible until next app open)
  const weeklyHumeBanner =
    humePrompt.show && !state.humeEditorOpen
      ? `
      <div class="banner info" role="status">
        <div class="banner-row">
          <strong>Weekly Hume Pod Body Composition</strong>
          <div class="btn-row" style="margin:0">
            <button type="button" class="btn small primary" data-action="open-hume-editor">Log Now</button>
            <button type="button" class="btn small" data-action="dismiss-hume-prompt">Later</button>
          </div>
        </div>
        <p>${
          humePrompt.daysSinceLast !== null
            ? `It has been ${humePrompt.daysSinceLast} days since your last Hume Pod entry.`
            : "Log your 5 Hume Pod metrics to track body fat, lean mass, and skeletal muscle mass."
        }</p>
      </div>
    `
      : "";

  const humeEditorHtml = state.humeEditorOpen ? renderHumeEntryForm(null) : "";

  // Phase 2: 7-day trends summary card
  const t = trendsBundle.trends_7d;
  const formatSleep = (sec: number | null) =>
    sec === null ? "—" : `${(sec / 3600).toFixed(1)}h`;
  const trendsCard = `
    <section class="card">
      <div class="row-between">
        <h3>7-Day Trends</h3>
        <button type="button" class="btn small" data-action="open-hume-editor">Log Hume</button>
      </div>
      <dl class="kv-grid" style="margin-top:8px">
        <dt>Weight (7d avg)</dt><dd>${t.weight?.mean_7d !== null && t.weight?.mean_7d !== undefined ? `${t.weight.mean_7d} lb` : "—"}</dd>
        <dt>Body Fat (7d avg)</dt><dd>${t.body_fat?.mean_7d !== null && t.body_fat?.mean_7d !== undefined ? `${t.body_fat.mean_7d}%` : "—"}</dd>
        <dt>Sleep (7d avg)</dt><dd>${formatSleep(t.sleep?.mean_7d ?? null)}</dd>
        <dt>HRV (7d avg)</dt><dd>${t.hrv?.mean_7d !== null && t.hrv?.mean_7d !== undefined ? `${t.hrv.mean_7d} ms` : "—"}</dd>
        <dt>Resting HR (7d avg)</dt><dd>${t.resting_hr?.mean_7d !== null && t.resting_hr?.mean_7d !== undefined ? `${t.resting_hr.mean_7d} bpm` : "—"}</dd>
        <dt>Readiness (7d avg)</dt><dd>${t.readiness?.mean_7d !== null && t.readiness?.mean_7d !== undefined ? `${t.readiness.mean_7d}` : "—"}</dd>
      </dl>
      ${latestHume ? `<details style="margin-top:8px"><summary>Latest Hume Pod (5 metrics)</summary><div style="margin-top:8px">${renderHumeSummaryMetrics(latestHume)}</div></details>` : ""}
    </section>
  `;

  const strengthText =
    strengthScore.scorePct === null
      ? "Log at least 2 sessions of a weighted movement to compute"
      : `${strengthScore.scorePct >= 0 ? "+" : ""}${strengthScore.scorePct}% across ${strengthScore.qualifyingMovements} movement${
          strengthScore.qualifyingMovements === 1 ? "" : "s"
        }`;

  return `
    ${pendingExportBanner}
    ${rolloverBanner}
    ${suggestionBanner}
    ${zdrBanner}
    ${fallbackPlanBanner}
    ${suspectNightBanner}
    ${weeklyHumeBanner}
    ${humeEditorHtml}
    ${calendarStrip}

    <section class="card hero-card">
      <div class="row-between">
        <span class="badge soft">${heroBadge} · ${escapeHtml(dayStatus.currentTrainingDay)} · ${modeLabel}</span>
        ${isRestDay ? "" : `<span class="param-key">~${payload.est_minutes} min</span>`}
      </div>
      <h2 style="margin-top:8px;font-size:1.3rem">${escapeHtml(payload.day_label)}</h2>
      <p>${escapeHtml(payload.grok_summary)}</p>
      ${
        payload.warmup
          ? `<div class="warmup-opener" data-home-warmup style="margin-bottom:8px"><span class="badge soft">Warm-up</span> <strong>Start with: ${escapeHtml(
              payload.warmup.equipment_name
            )} · ${payload.warmup.minutes} min</strong> <span class="param-key">(easy pace, not counted as cardio)</span></div>`
          : payload.exercises.some((ex) => ex.sets.some((st) => st.set_type === "warmup"))
            ? `<div class="warmup-opener" data-home-warmup style="margin-bottom:8px"><span class="badge soft">Warm-up</span> <strong>Start with lighter warm-up sets</strong> <span class="param-key">on your opening lift before the working sets</span></div>`
            : ""
      }
      ${
        payload.cardio_session
          ? `<p data-home-cardio><strong>Cardio: ${escapeHtml(payload.cardio_session.equipment_name)} · ${payload.cardio_session.minutes} min</strong> <span class="param-key">${escapeHtml(payload.cardio_session.effort)} effort</span></p>`
          : ""
      }
      <ul class="summary-list">${exerciseSummary}</ul>
      <div class="btn-row" style="margin-top:14px">
        ${
          hasInProgress
            ? '<button class="btn primary big-cta" data-nav="workout">Resume Active Workout</button>'
            : isRestDay
              ? ""
              : isStretchSession
                ? `<button class="btn primary big-cta" data-action="start-today-workout" data-plan-id="${planRecord.id}">Start Stretching Session</button>`
                : `<button class="btn primary big-cta" data-action="start-today-workout" data-plan-id="${planRecord.id}">Start Today's Workout</button>`
        }
        ${
          isRestDay && !hasInProgress
            ? `<button class="btn primary big-cta" data-action="generate-stretching-session" ${state.grokBusy ? "disabled" : ""}>${
                state.grokBusy ? "Generating…" : "Generate Stretching Session"
              }</button>`
            : ""
        }
      </div>
      ${
        isRestDay && !hasInProgress
          ? `<p class="param-key">Optional: a short stretching and mobility session won't count as a training day. Want to train instead? Use Day Override to add an extra training day (up to 6 days a week).</p>`
          : ""
      }
      <div class="btn-row">
        <button class="btn small" data-action="open-fallback-menu">Fallback Menu</button>
        <button class="btn small" data-action="start-unplanned-workout">Log Unplanned</button>
        <button class="btn small" data-action="rollover-day" data-confirm="0">Start New Day</button>
        ${
          appMode === "live" && !hasInProgress && !isScheduledRest
            ? `<button class="btn small primary" data-action="generate-live-plan" ${state.grokBusy ? "disabled" : ""}>${
                state.grokBusy ? "Generating…" : needsLiveGeneration ? "Get Live Workout" : "Refresh Live Plan"
              }</button>`
            : ""
        }
        <button class="btn small" data-action="open-day-override">Day Override</button>
      </div>
    </section>

    ${fallbackDrawer}
    ${dayOverrideDrawer}
    ${proposalCardHtml}
    ${advisoryFlagsHtml}
    ${preWorkoutInjuryCard}

    ${trendsCard}
    ${missingDataBanners}

    <section class="card">
      <div class="row-between">
        <h3>Composite Strength Score</h3>
        <span class="badge">${strengthScore.scorePct === null ? "—" : `${strengthScore.scorePct >= 0 ? "+" : ""}${strengthScore.scorePct}%`}</span>
      </div>
      <p style="margin-top:4px">${escapeHtml(strengthText)}</p>
    </section>
  `;
}
