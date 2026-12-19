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
import { escapeHtml, type AppState } from "./state.ts";

export async function renderHomeView(state: AppState): Promise<string> {
  const dayStatus = await getDayBoundaryStatus(state.db);
  const { planRecord, payload } = await getOrCreateDailyFixturePlan(
    state.db,
    dayStatus.currentTrainingDay
  );
  const [flaggedInjuries, completedLogs, strengthScore, painSuggestions] = await Promise.all([
    getFlaggedInjuries(state.db),
    listCompletedWorkouts(state.db),
    computeCompositeStrengthScore(state.db),
    findPainToInjurySuggestions(state.db)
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

    <section class="card">
      <div class="row-between">
        <h3>Composite Strength Score</h3>
        <span class="badge">${strengthScore.scorePct === null ? "—" : `${strengthScore.scorePct >= 0 ? "+" : ""}${strengthScore.scorePct}%`}</span>
      </div>
      <p style="margin-top:4px">${escapeHtml(strengthText)}</p>
    </section>
  `;
}
