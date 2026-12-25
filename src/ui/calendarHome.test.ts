import { afterEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { computeSevenDayTrendsAndReadings, type SevenDayTrends } from "../data/trends.ts";
import { FitnessDb } from "../db/client.ts";
import { addDaysIso } from "../db/dates.ts";
import { DB_NAME } from "../db/schema.ts";
import { loadEquipmentPreset } from "../equipment/homeGymPreset.ts";
import { buildGrokRequestPayload } from "../grok/requestBuilder.ts";
import { getTodayPlanForHome } from "../grok/planEngine.ts";
import { finishWorkoutSession, startWorkoutSession, upsertLoggedSet } from "../logging/logger.ts";
import { getEffectiveParameters, seedParametersAndProfile } from "../parameters/engine.ts";
import { getOrCreateDailyFixturePlan } from "../plans/fixtures.ts";
import { applyFixtureStretchingSession, isRestDayPayload } from "../plans/stretching.ts";
import { moveWorkoutDay } from "../plans/weekMoves.ts";
import { HEALTH_METRICS, healthWidgetTrends } from "../services/healthWidgetStub.ts";
import { loadStrengthSummary } from "../services/strengthSummary.ts";
import { loadPlannedStretchDates, loadWeekSummaries } from "../services/weekSummary.ts";
import { readStyles } from "../styles/readStyles.ts";
import { readinessStatus, renderHomeView } from "./homeView.ts";
import { icon } from "./icons.ts";
import { homeFits } from "./pinnedChrome.ts";
import { createRestTimerState } from "./restTimer.ts";
import type { AppState } from "./state.ts";
import { weekRange } from "./weekView.ts";

const [MON, TUE, WED, THU, FRI, SAT, SUN] = [14, 15, 16, 17, 18, 19, 20].map((n) => "2026-12-" + n) as [
  string, string, string, string, string, string, string
];
const WEEK = [MON, TUE, WED, THU, FRI, SAT, SUN];

let db: FitnessDb;
afterEach(() => db?.close());

async function setup(today: string, patch: Partial<AppState> = {}): Promise<AppState> {
  db = await FitnessDb.open(DB_NAME, new IDBFactory());
  await seedParametersAndProfile(db);
  await loadEquipmentPreset(db, "home-gym-1");
  await setDay(today);
  return {
    db, tab: "home", online: true, persistence: { persisted: true, status: "persisted" }, onboardingCompleted: true,
    parameters: await getEffectiveParameters(db), activeSession: null, fallbackSlot: "full body", fallbackCandidates: [],
    restTimer: createRestTimerState(), settingsSubmenu: "menu", ...patch
  } as unknown as AppState;
}

async function setDay(day: string): Promise<void> {
  const p = (await db.getAll("profile"))[0]!;
  await db.put("profile", { ...p, available_days_per_week: 3, preferred_split: "ppl_3", current_training_day: day });
}

/** Logs the day's plan with every set done at the given extra load. */
async function train(day: string, extra = 0): Promise<void> {
  await setDay(day);
  const { planRecord, payload } = await getOrCreateDailyFixturePlan(db, day);
  const s = await startWorkoutSession(db, { plan_id: planRecord.id!, date: day, kind: "prescribed", plan: payload });
  for (const m of s.movements) {
    for (const set of m.sets) {
      await upsertLoggedSet(db, {
        client_uuid: set.client_uuid, logged_movement_id: m.movement.id!, set_number: set.set_number, set_type: set.set_type,
        load: set.load_basis === "bodyweight" ? 0 : 50 + extra, load_basis: set.load_basis, reps: 10, target_reps: null, rpe: 8,
        completed: true, pain_flag: false, pain_rating: null
      });
    }
  }
  await finishWorkoutSession(db, s.log.id!, { session_rpe: 8 });
  const log = (await db.get("workout_logs", s.log.id!))!;
  await db.put("workout_logs", { ...log, started_at: `${day}T10:00:00-08:00`, ended_at: `${day}T10:50:00-08:00` });
}

/** The strip tile or open-week row for one weekday. */
function tile(html: string, index: number): string {
  return html.split('<button type="button" class="cal-day')[index + 1]!.split("</button>")[0]!;
}

describe("calendar icons", () => {
  it("draws the seven approved pictograms as filled currentColor shapes", () => {
    for (const name of ["push", "pull", "legs", "stretch", "plyo", "calisthenics", "hammock"] as const) {
      expect(icon(name)).toMatch(/viewBox="0 0 24 24" fill="currentColor"/);
      expect(icon(name)).not.toContain("stroke=");
    }
    expect(icon("home")).toContain('fill="none"');
  });
});

describe("compact strip", () => {
  it("shows icons without names, a hammock with Zs on rest days, and starts today's workout from its tile", async () => {
    const html = await renderHomeView(await setup(MON));
    const strip = html.slice(html.indexOf('class="calendar-strip"'), html.indexOf('class="strip-grabber"'));
    expect(strip.match(/class="cal-day/g)).toHaveLength(7);
    expect(strip.replace(/<svg.*?<\/svg>/gs, "").match(/>[^<]*(Push|Pull|Legs|Rest)[^<]*</g)).toBeNull();
    expect(tile(html, 0)).toContain('data-action="start-today-workout"');
    expect(tile(html, 0)).toContain("is-live");
    expect(tile(html, 1)).toContain('data-session-icon="hammock"');
    expect(tile(html, 1)).toContain('class="zs"');
    expect(tile(html, 2)).toContain('data-action="open-week"');
    expect(html).not.toContain("Start Today's Workout");
  });

  it("resumes an active workout and never offers a second start", async () => {
    const state = await setup(MON);
    const { planRecord, payload } = await getOrCreateDailyFixturePlan(db, MON);
    state.activeSession = await startWorkoutSession(db, { plan_id: planRecord.id!, date: MON, kind: "prescribed", plan: payload });
    const html = await renderHomeView(state);
    expect(tile(html, 0)).toContain('data-nav="workout"');
    expect(html).toContain("Resume Workout");
    expect(html).not.toContain('data-action="start-today-workout"');
  });

  it("marks a finished day with a green check, and gold only when a real PR was logged", async () => {
    const state = await setup(WED);
    await train("2026-12-07");
    await train(MON);
    await setDay(WED);
    let html = await renderHomeView(state);
    expect(tile(html, 0)).toMatch(/tone-done/);
    expect(tile(html, 0)).toContain('class="center-check"');
    expect(tile(html, 0)).not.toContain('class="zs"');
    expect(await loadWeekSummaries(db, WEEK)).toEqual(
      new Map([[MON, expect.objectContaining({ kind: "training", minutes: 50, prs: [] })]])
    );

    await train(WED);
    await train(FRI);
    await train("2026-12-21", 10);
    await setDay("2026-12-23");
    html = await renderHomeView(state);
    expect(tile(html, 0)).toMatch(/tone-pr/);
    const next = (await loadWeekSummaries(db, ["2026-12-21"])).get("2026-12-21")!;
    expect(next.prs.length).toBeGreaterThan(0);
    expect(next.prs[0]!.gainLb).toBe(10);
  });

  it("pops a check in once, only for a day finished since Home was last drawn", async () => {
    const state = await setup(MON);
    expect(await renderHomeView(state)).not.toContain("is-fresh");
    await train(MON);
    expect(tile(await renderHomeView(state), 0)).toContain("is-fresh");
    expect(await renderHomeView(state)).not.toContain("is-fresh");
  });
});

describe("open week", () => {
  it("counts sessions and PRs, names every day and keeps each action", async () => {
    const state = await setup(MON, { weekOpen: true });
    await train(MON);
    await setDay(WED);
    const html = await renderHomeView(state);
    const sheet = html.slice(html.indexOf('data-sheet="week"'));
    expect(sheet).toContain("· Dec 14–20");
    expect(sheet).toContain("<b>1 of 3</b> sessions");
    expect(sheet).toContain('aria-valuenow="1"');
    expect(sheet).toContain("Push · Chest &amp; Shoulders");
    expect(sheet).toMatch(/\d+ sets · [\d,]+ lb · 50 min/);
    expect(sheet).toContain("Recovery completed");
    expect(sheet).toContain("Open recovery slot");
    expect(sheet).toContain("Start →");
    // Only rest days that are still ahead can take a stretching session.
    expect(Array.from(sheet.matchAll(/generate-stretching-session" data-date="([\d-]+)"/g)).map((m) => m[1])).toEqual([THU, SAT, SUN]);
    for (const a of ["open-day-override", "start-unplanned-workout", "open-fallback-menu", "rollover-day"])
      expect(sheet).toContain(`data-action="${a}"`);
  });

  it("holds Start and Stretch back while moves are staged", async () => {
    const state = await setup(WED, { weekOpen: true, weekDraft: [{ from: WED, to: THU }] });
    const html = await renderHomeView(state);
    const sheet = html.slice(html.indexOf('data-sheet="week"'));
    expect(sheet).toContain('data-action="save-week"');
    expect(sheet).not.toMatch(/row-pill|week-foot/);
  });

  it("plans stretching on a later rest day without touching today, and a moved workout replaces it", async () => {
    const state = await setup(MON, { weekOpen: true });
    const today = await getOrCreateDailyFixturePlan(db, MON);
    await applyFixtureStretchingSession(db, TUE);
    expect(await loadPlannedStretchDates(db, WEEK)).toEqual(new Set([TUE]));
    expect((await getOrCreateDailyFixturePlan(db, MON)).planRecord.id).toBe(today.planRecord.id);
    const html = await renderHomeView(state);
    expect(html).toContain("Optional stretching");
    expect(tile(html, 1)).toContain('data-session-icon="stretch"');

    await moveWorkoutDay(db, { from: WED, to: TUE, approved: true });
    await setDay(TUE);
    const plan = (await getTodayPlanForHome(db, TUE)).payload;
    expect(plan.day_label).toContain("Pull");
    expect(isRestDayPayload(plan)).toBe(false);
  });

  it("formats a week that crosses a month", () => {
    expect(weekRange("2026-12-21", "2026-12-27")).toBe("Dec 21–27");
    expect(weekRange("2026-12-28", "2027-01-03")).toBe("Dec 28 – Jan 3");
  });
});

describe("Home fits one screen", () => {
  it("holds only the calendar and two widgets, with everything else in sheets", async () => {
    const html = await renderHomeView(await setup(MON));
    const dash = html.slice(html.indexOf("data-home-dash"));
    expect(dash.match(/home-widget/g)).toHaveLength(2);
    expect(dash).not.toMatch(/data-sheet=|summary-list|trend-row|class="card" data-injury-check/);
    expect(html).not.toContain("data-today-card");
  });

  it("locks scrolling only when the widgets end above the navigation bar", () => {
    expect(homeFits(733, 751)).toBe(true);
    expect(homeFits(760, 751)).toBe(false);
    expect(readStyles()).toMatch(/html\.home-fits \{\s*overflow: hidden;/);
  });

  it("animates with transform and opacity only", () => {
    const css = readStyles();
    for (const name of ["today-glow", "z-drift", "check-pop"]) {
      const start = css.indexOf(`@keyframes ${name}`);
      const body = css.slice(start, css.indexOf("\n}\n", start));
      const props = Array.from(body.matchAll(/^\s{4}([a-z-]+):/gm)).map((m) => m[1]);
      expect(props.length).toBeGreaterThan(0);
      expect(props.every((p) => p === "transform" || p === "opacity")).toBe(true);
    }
    // Without motion the Zs are never drawn, so nothing static takes their place.
    expect(css).toMatch(/\.zs i \{[^}]*opacity: 0;/);
  });
});

describe("health widget", () => {
  const none = Object.fromEntries(HEALTH_METRICS.map((m) => [m, null])) as unknown as SevenDayTrends;

  it("prefers real readings and fills gaps with samples only while the flag is on", () => {
    const real = { daily: [null, null, null, null, null, null, 71], mean_7d: 71, baseline: { mean: null, sd: null, n: 1 } };
    const on = healthWidgetTrends({ ...none, readiness: real }, true);
    expect(on.readiness).toEqual({ series: real, sample: false });
    expect(on.sleep.sample).toBe(true);
    expect(on.sleep.series!.daily).toHaveLength(7);
    const off = healthWidgetTrends(none, false);
    expect(HEALTH_METRICS.every((m) => off[m].series === null && !off[m].sample)).toBe(true);
  });

  it("never stores samples or sends them to Grok", async () => {
    const state = await setup(MON);
    await renderHomeView(state);
    expect(await db.getAll("oura_daily")).toHaveLength(0);
    expect((await computeSevenDayTrendsAndReadings(db, MON)).trends_7d.readiness?.mean_7d ?? null).toBeNull();
    const { payload } = await buildGrokRequestPayload(db, MON, 1);
    expect(payload.trends_7d.readiness?.mean_7d ?? null).toBeNull();
  });

  it("names the readiness bands", () => {
    expect([92, 85, 84, 70, 60, 59].map((n) => readinessStatus(n).text)).toEqual([
      "Optimal", "Optimal", "Good", "Good", "Fair", "Pay attention"
    ]);
  });
});

describe("strength widget", () => {
  it("scores each area and the 30-day change from logged movements", async () => {
    await setup(MON);
    const row = (movement: string, date: string, load: number) =>
      db.add("movement_history", {
        movement_key: movement.toLowerCase(), movement_name: movement, date, top_load: load, skipped: false, log_kind: "prescribed", load_basis: "total", pain_rating: null,
        sets: [{ load, reps: 8, completed: true }]
      } as never);
    await row("Barbell Bench Press", addDaysIso(MON, -60), 100);
    await row("Barbell Bench Press", addDaysIso(MON, -40), 105);
    await row("Barbell Bench Press", addDaysIso(MON, -2), 110);
    await row("Barbell Back Squat", addDaysIso(MON, -20), 200);
    await row("Barbell Back Squat", addDaysIso(MON, -3), 240);
    const s = await loadStrengthSummary(db, MON);
    expect(s).toMatchObject({ scorePct: 15, qualifyingMovements: 2, monthDelta: 10 });
    expect(s.areas).toEqual({ push: 10, pull: null, legs: 20 });
  });
});
