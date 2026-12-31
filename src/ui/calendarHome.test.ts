import { afterEach, describe, expect, it } from "vitest";
import { pinClock, unpinClock } from "../test/pinClock.ts";
import { formatTrainingDate } from "../db/dates.ts";
import { IDBFactory } from "fake-indexeddb";
import { computeSevenDayTrendsAndReadings, type SevenDayTrends } from "../data/trends.ts";
import { setAppSetting } from "../data/settingsStore.ts";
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
import { commitWeekMoves, loadWeekBoard, moveWorkoutDay } from "../plans/weekMoves.ts";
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
import { renderWorkoutView } from "./workoutView.ts";
import { renderSettingsView } from "./settingsView.ts";

const [MON, TUE, WED, THU, FRI, SAT, SUN] = [14, 15, 16, 17, 18, 19, 20].map((n) => "2026-12-" + n) as [
  string, string, string, string, string, string, string
];
const WEEK = [MON, TUE, WED, THU, FRI, SAT, SUN];

let db: FitnessDb;
afterEach(() => {
  db?.close();
  unpinClock();
});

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
  pinClock(day);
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

/** The compact row and the full week, the two views the one card holds. */
function views(html: string): { strip: string; full: string } {
  const [strip, rest] = html.slice(html.indexOf('class="calendar-strip"')).split('class="strip-open"') as [string, string];
  return { strip, full: rest.split('class="strip-grabber"')[0]! };
}

describe("one calendar card", () => {
  it("is a single card with one pill, open or closed, and never a sheet over Home", async () => {
    const state = await setup(MON);
    for (const open of [false, true]) {
      state.weekOpen = open;
      const html = await renderHomeView(state);
      expect(html.match(/class="strip-card"/g)).toHaveLength(1);
      expect(html.match(/class="strip-grabber"/g)).toHaveLength(1);
      expect(html).toContain(`data-week-card data-open="${open}"`);
      expect(html).toContain(`aria-expanded="${open}" aria-label="${open ? "Close" : "Open"} the week"`);
      expect(html).not.toMatch(/week-layer|sheet-scrim|sheet-layer|drawer-grabber|data-sheet=/);
      // Only the view on show can be reached.
      expect(/class="strip-closed" inert/.test(html)).toBe(open);
      expect(/class="strip-open"[^>]* inert/.test(html)).toBe(!open);
    }
    expect(readStyles()).not.toMatch(/week-layer|drawer-grabber|is-scrubbing|sheet-frame/);
  });

  it("stays open under a sheet opened from it", async () => {
    const html = await renderHomeView(await setup(MON, { weekOpen: true, dayOverrideFormOpen: true }));
    expect(html).toContain('data-open="true"');
    expect(html.match(/class="sheet-scrim"/g)).toHaveLength(1);
  });

  it("tucks the widgets away while it is open and always ends above the bottom bar", () => {
    const css = readStyles();
    expect(css).toMatch(/\[data-open="true"\]\) \+ \.home-dash \{\s*visibility: hidden;\s*opacity: 0;/);
    expect(css).toMatch(/\.strip-panel \{[^}]*max-height: calc\(var\(--nav-top/);
  });
});

describe("compact strip", () => {
  it("shows icons without names, a still hammock on a later rest day, and starts today's workout from its tile", async () => {
    const html = await renderHomeView(await setup(MON));
    const { strip } = views(html);
    expect(strip.match(/class="cal-day/g)).toHaveLength(7);
    expect(strip.replace(/<svg.*?<\/svg>/gs, "").match(/>[^<]*(Push|Pull|Legs|Rest)[^<]*</g)).toBeNull();
    expect(tile(html, 0)).toContain('data-action="start-today-workout"');
    expect(tile(html, 0)).toContain("is-live");
    expect(tile(html, 1)).toContain('data-session-icon="restDash"');
    expect(html).not.toContain('class="zs"');
    expect(strip.match(/class="live-fx"/g)).toHaveLength(1);
    expect(tile(html, 2)).toContain('data-action="open-week"');
    expect(html).not.toContain("Start Today's Workout");
  });

  it("sleeps only when today is the rest day, and still offers stretching on later ones", async () => {
    const html = await renderHomeView(await setup(TUE, { weekOpen: true }));
    // Once in the strip and once in the open week.
    expect(html.match(/class="zs"/g)).toHaveLength(2);
    expect(tile(html, 1)).toContain('class="zs"');
    expect(html).not.toContain('class="live-fx"');
    for (const d of [TUE, THU, SAT, SUN]) expect(html).toContain(`generate-stretching-session" data-date="${d}"`);
  });

  it("colors the rest icon like every other icon, with green Zs", () => {
    const css = readStyles();
    expect(css).not.toMatch(/\.rest\s*\{[^}]*color/);
    expect(css).toMatch(/\.zs i \{[^}]*color: #34d399;/);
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

describe("missed workouts", () => {
  /** The open-week row for one date. */
  function row(full: string, date: string): string {
    const at = full.indexOf('data-week-day="' + date + '"');
    return full.slice(full.lastIndexOf("<button", at), full.indexOf("</button>", at));
  }

  it("puts a subtle centered red X only on past scheduled workouts that were not completed, with no colored border", async () => {
    // Fri Dec 18 is today: Mon was trained, Wed was a scheduled workout that was skipped.
    const state = await setup(FRI, { weekOpen: true });
    await train(MON);
    await setDay(FRI);
    const html = await renderHomeView(state);
    const { strip, full } = views(html);

    const stripTiles = WEEK.map((_, i) => tile(strip, i));
    const rows = WEEK.map((d) => row(full, d));
    // Wednesday (index 2) is the only missed workout this week.
    expect(stripTiles.map((t) => t.includes('class="center-miss"'))).toEqual([false, false, true, false, false, false, false]);
    expect(rows.map((t) => t.includes('class="center-miss"'))).toEqual([false, false, true, false, false, false, false]);
    expect(stripTiles[2]).toContain("tone-missed");
    expect(rows[2]).toContain("tone-missed");
    // Monday is completed: green check, never an X.
    expect(stripTiles[0]).toContain('class="center-check"');
    // Past rest days (Tue, Thu) never get an X; today and future days never do either.
    for (const i of [1, 3, 4, 5, 6]) {
      expect(stripTiles[i]).not.toContain("center-miss");
      expect(rows[i]).not.toContain("center-miss");
    }

    const css = readStyles();
    // No colored border on missed tiles: only the neutral default border.
    expect(css).not.toMatch(/tone-missed[^{]*\{[^}]*border/);
    expect(css).toMatch(/\.center-miss \{[^}]*stroke: #f87171;[^}]*opacity: 0\.8/);
    expect(css).toMatch(/\.center-miss \{[^}]*position: absolute;[^}]*margin: auto;/);
  });

  it("never marks today or a future workout day as missed", async () => {
    const html = await renderHomeView(await setup(WED, { weekOpen: true }));
    const { strip, full } = views(html);
    // Mon and Wed are untrained workouts, but only Monday is in the past.
    expect(WEEK.map((_, i) => tile(strip, i).includes("center-miss"))).toEqual([true, false, false, false, false, false, false]);
    expect(WEEK.map((d) => row(full, d).includes("center-miss"))).toEqual([true, false, false, false, false, false, false]);
  });
});

describe("open week", () => {
  it("counts sessions and PRs, names every day and keeps each action", async () => {
    const state = await setup(MON, { weekOpen: true });
    await train(MON);
    await setDay(WED);
    const html = await renderHomeView(state);
    const { full: sheet } = views(html);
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
    for (const a of ["open-day-override", "start-unplanned-workout", "open-fallback-menu"])
      expect(sheet).toContain(`data-action="${a}"`);
    expect(html).not.toContain("rollover-day");
    expect(html).not.toContain("Start New Day");
  });

  it("shows Start and Stretch straight away on the saved week after a move", async () => {
    const state = await setup(WED, { weekOpen: true });
    await commitWeekMoves(db, [{ from: FRI, to: SAT }]);
    const html = await renderHomeView(state);
    const { full: sheet } = views(html);
    expect(sheet).not.toMatch(/save-week|discard-week|close-week/);
    expect(sheet).toMatch(/row-pill/);
    expect(sheet).toContain('class="week-foot"');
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
  it("holds only the calendar and three widgets, with everything else in sheets", async () => {
    const html = await renderHomeView(await setup(MON));
    const dash = html.slice(html.indexOf("data-home-dash"));
    expect(dash.match(/home-widget/g)).toHaveLength(3);
    expect(dash).not.toMatch(/data-sheet=|summary-list|class="card" data-injury-check/);
    // Today's plan folds into the full week.
    expect(html.match(/data-today-card/g)).toHaveLength(1);
    expect(views(html).full).toContain("data-today-card");
  });

  it("opens one widget in place and shrinks the other, without a sheet or another tab", async () => {
    const state = await setup(MON);
    const states = async () => {
      const html = await renderHomeView(state);
      const dash = html.slice(html.indexOf("data-home-dash"));
      expect(dash).not.toContain("data-sheet=");
      // The card's own button only toggles. Leaving for PRs takes the separate link inside.
      expect(dash.match(/class="widget-toggle" data-action="toggle-widget"/g)).toHaveLength(3);
      expect(dash.match(/data-nav=/g)).toHaveLength(1);
      expect(Array.from(dash.matchAll(/data-trend="([a-z_]+)"/g)).map((m) => m[1])).toEqual([...HEALTH_METRICS]);
      const open = 3 - (dash.match(/ inert>/g) ?? []).length;
      return [...Array.from(dash.matchAll(/data-state="([a-z]+)"/g)).map((m) => m[1]), open];
    };
    expect(await states()).toEqual(["default", "default", "default", 0]);
    state.homeExpandedWidget = "strength";
    expect(await states()).toEqual(["expanded", "slim", "slim", 1]);
    state.homeExpandedWidget = "health";
    expect(await states()).toEqual(["slim", "expanded", "slim", 1]);
    state.homeExpandedWidget = "body";
    expect(await states()).toEqual(["slim", "slim", "expanded", 1]);
  });

  it("locks scrolling only when the widgets end above the navigation bar", () => {
    expect(homeFits(733, 751)).toBe(true);
    expect(homeFits(760, 751)).toBe(false);
    expect(readStyles()).toMatch(/html\.home-fits \{\s*overflow: hidden;/);
  });

  it("animates with transform and opacity only", () => {
    const css = readStyles();
    for (const name of ["live-halo", "live-orbit", "live-sheen", "live-icon", "z-drift", "check-pop"]) {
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

describe("Workout tab without a running workout", () => {
  it("shows today's workout with Start, plus unplanned and fallback", async () => {
    const state = await setup(MON);
    const html = await renderWorkoutView(state);
    expect(html).toContain("Start Today's Workout");
    expect(html).toMatch(/data-action="start-today-workout" data-plan-id="\d+"/);
    expect(html).toContain("summary-list");
    expect(html).toContain('data-action="start-unplanned-workout"');
    expect(html).toContain('data-action="open-fallback-menu"');
    state.fallbackMenuOpen = true;
    expect(await renderWorkoutView(state)).toContain('data-sheet="fallback"');
  });

  it("offers optional stretching on a rest day, and no second start once today is done", async () => {
    const state = await setup(TUE);
    const rest = await renderWorkoutView(state);
    expect(rest).toContain('data-action="generate-stretching-session"');
    expect(rest).not.toContain('data-action="start-today-workout"');
    await train(WED);
    const done = await renderWorkoutView(state);
    expect(done).toContain("Today&#39;s Workout Is Done");
    expect(done).not.toContain('data-action="start-today-workout"');
  });

  it("asks for a live plan first when live mode has none", async () => {
    const state = await setup(MON);
    await setAppSetting(db, "app_mode", "live");
    const html = await renderWorkoutView(state);
    expect(html).toContain('data-action="generate-live-plan"');
    expect(html).not.toContain('data-action="start-today-workout"');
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
    expect(s.movements).toEqual([
      { name: "Barbell Back Squat", load_basis: "total", firstLoad: 200, latestLoad: 240, changePct: 20 },
      { name: "Barbell Bench Press", load_basis: "total", firstLoad: 100, latestLoad: 110, changePct: 10 }
    ]);
  });
});

describe("real calendar date", () => {
  it("moves the training day to the phone's real date and shows no Start New Day control anywhere", async () => {
    const state = await setup(MON, { weekOpen: true, notificationsOpen: true });
    // The app was last opened on Mon Dec 14; the phone now says the real date.
    unpinClock();
    const realToday = formatTrainingDate(new Date());
    const html = await renderHomeView(state);
    expect((await db.getAll("profile"))[0]!.current_training_day).toBe(realToday);
    for (const text of ["Start New Day", "Confirm New Day", "rollover-day", "has been open"]) expect(html).not.toContain(text);

    const settings = await renderSettingsView({ ...state, tab: "settings", settingsSubmenu: "profile" } as AppState);
    expect(settings).not.toContain("Start New Day");
    expect(settings).not.toContain("rollover-day");
  });

  it("keeps an in-progress workout open when Home syncs to a new real date", async () => {
    const state = await setup(MON);
    const { planRecord, payload } = await getOrCreateDailyFixturePlan(db, MON);
    state.activeSession = await startWorkoutSession(db, { plan_id: planRecord.id!, date: MON, kind: "prescribed", plan: payload });
    unpinClock();
    await renderHomeView(state);
    const open = await db.getByIndex("workout_logs", "state", "in_progress");
    expect(open).toHaveLength(1);
    expect(open[0]!.id).toBe(state.activeSession.log.id);
    expect((await db.getAll("profile"))[0]!.current_training_day).toBe(formatTrainingDate(new Date()));
  });
});

describe("moving a missed workout forward", () => {
  /** The open-week row for one date. */
  function row(full: string, date: string): string {
    const at = full.indexOf('data-week-day="' + date + '"');
    return full.slice(full.lastIndexOf("<button", at), full.indexOf("</button>", at));
  }
  const movesIn = (full: string): Record<string, Record<string, string>> =>
    JSON.parse(
      full
        .slice(full.indexOf('data-week-moves="') + 'data-week-moves="'.length)
        .split('"')[0]!
        .replace(/&quot;/g, '"')
        .replace(/&amp;/g, "&")
    );

  it("lets a missed past workout be dragged, but not a past rest day or a completed day", async () => {
    // Friday is today: Monday trained, Wednesday skipped.
    const state = await setup(FRI, { weekOpen: true });
    await train(MON);
    await setDay(FRI);
    const { full } = views(await renderHomeView(state));
    const wed = row(full, WED);
    expect(wed).toContain("center-miss");
    expect(wed).toContain(" data-draggable");
    expect(wed).toContain(" can-drag");
    expect(wed).not.toContain(" data-droppable");
    expect(wed).not.toContain("is-locked");
    expect(wed).not.toContain("aria-disabled");
    expect(wed).toContain("Missed. Can be moved to an open rest day from today on");
    // Monday is completed, Tuesday and Thursday are past rest days: none can be picked up or dropped on.
    for (const d of [MON, TUE, THU]) {
      expect(row(full, d), d).not.toContain(" data-draggable");
      expect(row(full, d), d).not.toContain(" data-droppable");
      expect(row(full, d), d).toContain("is-locked");
    }
    // The missed workout may land only on open rest days from today on.
    expect(Object.keys(movesIn(full)[WED]!)).toEqual([SAT, SUN]);
  });

  it("shows the missed X cleared once the missed workout is moved onto an open rest day", async () => {
    const state = await setup(WED, { weekOpen: true });
    await commitWeekMoves(db, [{ from: MON, to: THU }]);
    const { strip, full } = views(await renderHomeView(state));
    expect(row(full, MON)).not.toContain("center-miss");
    expect(row(full, MON)).not.toContain(" data-draggable");
    expect(row(full, THU)).not.toContain("is-staged");
    expect(row(full, THU)).toContain("Push");
    expect(strip).toBeTruthy();
    expect(full).not.toContain('data-action="save-week"');
  });

  it("saves a missed workout moved onto a later rest day, and the past day stays a rest day without its X", async () => {
    const state = await setup(WED, { weekOpen: true });
    await commitWeekMoves(db, [{ from: MON, to: THU }]);
    const { strip, full } = views(await renderHomeView(state));
    expect(WEEK.map((_, i) => tile(strip, i).includes("center-miss"))).toEqual([false, false, false, false, false, false, false]);
    expect(row(full, MON)).not.toContain("center-miss");
    expect(row(full, MON)).toContain("tone-rest");
    expect(row(full, THU)).toContain("Push");
    expect((await loadWeekBoard(db, WED)).days.filter((d) => d.day.day_kind !== "rest").map((d) => d.day.date)).toEqual([WED, THU, FRI]);
  });

  it("carries the same warning text for a missed workout dropped too close to the next session", async () => {
    const state = await setup(FRI, { weekOpen: true });
    const { full } = views(await renderHomeView(state));
    const moves = movesIn(full);
    expect(moves[MON]![SAT]).toMatch(/^Not recommended: hits the same muscle group within 2 full rest days\./);
    expect(full).toContain("Move Anyway");
  });
});

describe("beta readiness: Home health widget and labels", () => {
  it("disables sample readings by default", async () => {
    const { USE_STUB_HEALTH_WIDGET } = await import("../services/healthWidgetStub.ts");
    expect(USE_STUB_HEALTH_WIDGET).toBe(false);
    const none = Object.fromEntries(HEALTH_METRICS.map((m) => [m, null])) as unknown as SevenDayTrends;
    const result = healthWidgetTrends(none);
    expect(HEALTH_METRICS.every((m) => result[m].series === null && !result[m].sample)).toBe(true);
  });

  it("shows a clean empty state with a link to Settings → Integrations and no sample tags", async () => {
    const state = await setup(MON);
    const html = await renderHomeView(state);
    expect(html).not.toContain("data-sample-data");
    expect(html).not.toContain("Sample data");
    expect(html).toContain("No reading yet");
    expect(html).toContain("data-health-connect");
    expect(html).toContain("data-health-empty");
    expect(html).toContain("Readiness comes from Oura");
  });

  it("removes old (Fixture) suffixes and fixture notes from saved plans", async () => {
    const { cleanDayLabel, cleanPlanSummary } = await import("./homeView.ts");
    expect(cleanDayLabel("Push (Fixture)")).toBe("Push");
    expect(cleanDayLabel("Push")).toBe("Push");
    expect(
      cleanPlanSummary("Fixture mode plan built from your typed home equipment and progression history. Live Grok calls activate in Phase 3.")
    ).toBe("Built-in workout based on your home equipment and recent progress.");
    await setup(MON);
    const plan = await getOrCreateDailyFixturePlan(db, MON);
    expect(plan.payload.day_label).not.toContain("Fixture");
    expect(plan.payload.grok_summary).not.toMatch(/Fixture|Phase 3/);
  });
});
