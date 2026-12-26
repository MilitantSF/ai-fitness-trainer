/** The Workout tab while no workout is running: today's session and every way to start one. */
import { getTodayPlanForHome } from "../grok/planEngine.ts";
import { getDayBoundaryStatus } from "../logging/dayBoundary.ts";
import { loadWeekSchedule } from "../plans/schedule.ts";
import { isRestDayPayload, isStretchingSessionPayload } from "../plans/stretching.ts";
import { loadWeekSummaries } from "../services/weekSummary.ts";
import { icon } from "./icons.ts";
import { escapeHtml, formatFriendlyDate, type AppState } from "./state.ts";
import { exerciseSummaryRows, renderFallbackSheet, resolveTodayAction } from "./todayWorkout.ts";
import { sessionLook } from "./weekView.ts";

export async function renderWorkoutLauncher(state: AppState): Promise<string> {
  const today = (await getDayBoundaryStatus(state.db)).currentTrainingDay;
  const { planRecord, payload, needsLiveGeneration } = await getTodayPlanForHome(state.db, today);
  const [schedule, summaries] = await Promise.all([
    loadWeekSchedule(state.db, today),
    loadWeekSummaries(state.db, [today])
  ]);
  const day = schedule.days.find((d) => d.date === today);
  const restDay = isRestDayPayload(payload);
  const stretching = !restDay && isStretchingSessionPayload(payload);
  const busy = Boolean(state.grokBusy);
  const action = resolveTodayAction({
    inProgress: false,
    restDay,
    completed: summaries.has(today),
    scheduledRest: day?.day_kind === "rest",
    needsLiveGeneration,
    planRecord,
    busy
  });

  const lifts = payload.exercises.length;
  const size = `${lifts > 0 ? `${lifts} ${stretching ? "stretch" : "lift"}${lifts === 1 ? "" : stretching ? "es" : "s"} · ` : ""}${payload.est_minutes} min`;
  // Local plans mark their label "(Fixture)", which says nothing to the user.
  let title = payload.day_label.replace(/\s*\(fixture\)/i, "");
  let note = size;
  let main = "";
  if (action.kind === "start") {
    main = `
      ${lifts > 0 ? `<ul class="summary-list">${exerciseSummaryRows(payload)}</ul>` : ""}
      <button type="button" class="btn primary big-cta" data-action="start-today-workout" data-plan-id="${action.planId}">${
        stretching ? "Start Today's Stretching" : "Start Today's Workout"
      }</button>`;
  } else if (action.kind === "generate") {
    title = day ? sessionLook(day).label : title;
    note = "Grok builds this session from your latest readiness and history.";
    main = `<button type="button" class="btn primary big-cta" data-action="generate-live-plan"${busy ? " disabled" : ""}>${
      busy ? "Building Your Workout…" : "Generate Today's Workout"
    }</button>`;
  } else if (restDay && !summaries.has(today)) {
    title = "Rest Day";
    note = "Nothing is scheduled. Stretching is optional and won't count as a training day.";
    main = `<button type="button" class="btn big-cta" data-action="generate-stretching-session" data-date="${today}"${busy ? " disabled" : ""}>${
      busy ? "Building Your Session…" : "Add a Stretching Session"
    }</button>`;
  } else {
    title = "Today's Workout Is Done";
    note = "Your sets are saved. You can still log extra work below.";
    main = '<button type="button" class="btn big-cta" data-nav="history">View in History</button>';
  }

  return `
    <section class="card launcher" data-workout-launcher="${action.kind}">
      <div class="launcher-head">
        <span class="launcher-icon">${icon(restDay ? "hammock" : stretching ? "stretch" : day && day.day_kind !== "rest" ? sessionLook(day).icon : "dumbbell")}</span>
        <div>
          <span class="launcher-day">Today · ${escapeHtml(formatFriendlyDate(today))}</span>
          <h2>${escapeHtml(title)}</h2>
          <p>${escapeHtml(note)}</p>
        </div>
      </div>
      ${main}
    </section>
    <section class="card launcher-other">
      <h3>Something Else</h3>
      <div class="launcher-options">
        <button type="button" class="btn" data-action="start-unplanned-workout">Start Unplanned Workout</button>
        <button type="button" class="btn" data-action="open-fallback-menu">Pick Fallback</button>
      </div>
    </section>
    ${renderFallbackSheet(state)}
  `;
}
