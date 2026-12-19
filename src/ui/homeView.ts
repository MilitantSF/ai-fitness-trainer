import { computeCompositeStrengthScore } from "../catalog/catalog.ts";
import { FALLBACK_SLOTS } from "../db/enums.ts";
import {
  BODY_AREA_LABELS,
  findPainToInjurySuggestions,
  getFlaggedInjuries
} from "../injuries/injuries.ts";
import { getDayBoundaryStatus } from "../logging/dayBoundary.ts";
import { listCompletedWorkouts } from "../logging/logger.ts";
import { buildWeeklyFixtureSkeleton, getOrCreateDailyFixturePlan } from "../plans/fixtures.ts";
import { getLatestHumeEntry, shouldShowWeeklyHumePrompt } from "../data/hume.ts";
import { computeSevenDayTrendsAndReadings } from "../data/trends.ts";
import { renderHumeEntryForm, renderHumeSummaryMetrics } from "./humeView.ts";
import { escapeHtml, type AppState } from "./state.ts";

export async function renderHomeView(state: AppState): Promise<string> {
  const dayStatus = await getDayBoundaryStatus(state.db);
  const { planRecord, payload } = await getOrCreateDailyFixturePlan(
    state.db,
    dayStatus.currentTrainingDay
  );
  const [flaggedInjuries, completedLogs, strengthScore, painSuggestions, trendsBundle, humePrompt, latestHume] = await Promise.all([
    getFlaggedInjuries(state.db),
    listCompletedWorkouts(state.db),
    computeCompositeStrengthScore(state.db),
    findPainToInjurySuggestions(state.db),
    computeSevenDayTrendsAndReadings(state.db, dayStatus.currentTrainingDay),
    shouldShowWeeklyHumePrompt(state.db, Boolean(state.humePromptDismissedThisOpen)),
    getLatestHumeEntry(state.db)
  ]);

  const completedDates = new Set(completedLogs.map((l) => l.date));
  // CL-47: the strip always reflects the profile's current available training days
  // (getOrCreateDailyFixturePlan also re-syncs any cached fixture skeleton).
  const profile = (await state.db.getAll("profile"))[0];
  const skeleton =
    payload.source === "fixture" || !payload.weekly_skeleton
      ? buildWeeklyFixtureSkeleton(dayStatus.currentTrainingDay, profile?.available_days_per_week)
      : payload.weekly_skeleton;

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
  const exerciseSummary = payload.exercises
    .map(
      (ex) => `
      <li class="summary-ex">
        <span><strong>${escapeHtml(ex.movement_name)}</strong></span>
        <span class="param-key">${ex.sets.length}×${ex.sets[0]?.rep_min ?? 8}–${ex.sets[0]?.rep_max ?? 10} · ${
          ex.load_basis === "bodyweight" ? "BW" : `${ex.sets[0]?.load ?? 0} lb`
        }</span>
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
    ${suspectNightBanner}
    ${weeklyHumeBanner}
    ${humeEditorHtml}
    ${calendarStrip}

    <section class="card hero-card">
      <div class="row-between">
        <span class="badge soft">Training Day · ${escapeHtml(dayStatus.currentTrainingDay)}</span>
        <span class="param-key">~${payload.est_minutes} min</span>
      </div>
      <h2 style="margin-top:8px;font-size:1.3rem">${escapeHtml(payload.day_label)}</h2>
      <p>${escapeHtml(payload.grok_summary)}</p>
      ${
        payload.warmup
          ? `<div class="param-key" style="margin-bottom:8px">Warm-up: ${escapeHtml(
              payload.warmup.equipment_name
            )} · ${payload.warmup.minutes} min</div>`
          : ""
      }
      <ul class="summary-list">${exerciseSummary}</ul>
      <div class="btn-row" style="margin-top:14px">
        ${
          hasInProgress
            ? '<button class="btn primary big-cta" data-nav="workout">Resume Active Workout</button>'
            : `<button class="btn primary big-cta" data-action="start-today-workout" data-plan-id="${planRecord.id}">Start Today's Workout</button>`
        }
      </div>
      <div class="btn-row">
        <button class="btn small" data-action="open-fallback-menu">Fallback Menu</button>
        <button class="btn small" data-action="start-unplanned-workout">Log Unplanned</button>
        <button class="btn small" data-action="rollover-day" data-confirm="0">Start New Day</button>
      </div>
    </section>

    ${fallbackDrawer}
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
