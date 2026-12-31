import { readFileSync, readdirSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { pinClock, unpinClock } from "../test/pinClock.ts";
import { IDBFactory } from "fake-indexeddb";
import { FitnessDb } from "../db/client.ts";
import { DB_NAME } from "../db/schema.ts";
import { addDaysIso } from "../db/dates.ts";
import { saveHumeEntry } from "../data/hume.ts";
import { setAppSetting } from "../data/settingsStore.ts";
import { addInjury, updateInjuryStatus } from "../injuries/injuries.ts";
import { finishWorkoutSession, startWorkoutSession, updateLoggedMovement } from "../logging/logger.ts";
import { getEffectiveParameters, seedParametersAndProfile } from "../parameters/engine.ts";
import { buildCalibrationWorkout } from "../plans/fixtures.ts";
import { setSecret } from "../secrets/store.ts";
import { deltaPill, gaugeFill, sparkline, strengthDirection, trendDelta } from "./charts.ts";
import { renderHistoryView, renderPrsView } from "./historyView.ts";
import { renderHomeView } from "./homeView.ts";
import { renderInjuriesView } from "./injuriesView.ts";
import { renderOnboardingProgress, renderOnboardingView } from "./onboardingView.ts";
import { renderParametersView } from "./parametersView.ts";
import { createRestTimerState } from "./restTimer.ts";
import { renderSettingsView } from "./settingsView.ts";
import type { AppState } from "./state.ts";
import { createWheelState, movementKey, showCard } from "./workoutWheel.ts";
import { renderRestTimerBar, renderWorkoutView, restRingOffset } from "./workoutView.ts";
import { readStyles } from "../styles/readStyles.ts";

const MON = "2026-12-14";
const SAT = "2026-12-19";
const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const handlerFiles = () =>
  readdirSync(new URL("../ui/handlers/", import.meta.url))
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
    .map((f) => `../ui/handlers/${f}`);

let db: FitnessDb | null = null;
afterEach(() => {
  db?.close();
  db = null;
  unpinClock();
});

async function setup(day: string, patch: Partial<AppState> = {}): Promise<AppState> {
  db = await FitnessDb.open(DB_NAME, new IDBFactory());
  await seedParametersAndProfile(db);
  const profile = (await db.getAll("profile"))[0]!;
  pinClock(day);
  await db.put("profile", { ...profile, current_training_day: day });
  return {
    db,
    tab: "home",
    online: true,
    standalone: true,
    persistence: { persisted: true, status: "persisted" },
    onboardingCompleted: true,
    onboardingStep: 8,
    swStatus: { state: "active", message: "" },
    parametersVersion: 3,
    parameters: await getEffectiveParameters(db),
    selectedParamGroup: "ALL",
    paramMessages: {},
    activeSession: null,
    fallbackSlot: "full body",
    fallbackCandidates: [],
    expandedHistoryLogId: null,
    restTimer: createRestTimerState(),
    workoutWheel: createWheelState(),
    settingsSubmenu: "menu",
    ...patch
  } as unknown as AppState;
}

/** Actions inside one overflow menu, in order. */
function menuActions(html: string, id: string): string[] {
  const start = html.indexOf(`data-menu="${id}"`);
  expect(start).toBeGreaterThan(-1);
  const menu = html.slice(start, html.indexOf("</details>", start));
  return Array.from(menu.matchAll(/role="menuitem"[^>]*data-action="([a-z-]+)"/g)).map((m) => m[1]!);
}

describe("Phase 3.5 charts", () => {
  it("draws only recorded days and never bridges a gap", () => {
    const svg = sparkline([1, 2, null, 4, 5, null, 7], "Weight");
    expect(svg.match(/<polyline/g)).toHaveLength(2);
    expect(svg.match(/class="missing"/g)).toHaveLength(2);
    expect(svg).toContain("5 of 7 days recorded");
    expect(svg).not.toMatch(/NaN|Infinity/);
  });

  it("handles empty and flat series without invalid coordinates", () => {
    const empty = sparkline(Array<null>(7).fill(null), "HRV");
    expect(empty.match(/class="missing"/g)).toHaveLength(7);
    expect(empty).not.toContain("<polyline");
    for (const svg of [empty, sparkline(Array<number>(7).fill(60), "HRV")]) expect(svg).not.toMatch(/NaN|Infinity/);
  });

  it("compares with the baseline only when it holds readings older than the 7 days shown", () => {
    const daily = [180, null, null, null, null, null, 182];
    expect(trendDelta({ daily, mean_7d: 181, baseline: { mean: 181, sd: 1, n: 2 } })).toBeNull();
    expect(trendDelta({ daily, mean_7d: 181, baseline: { mean: 183, sd: 1, n: 5 } })).toBe(-2);
    expect(trendDelta(null)).toBeNull();
  });

  it("labels change direction and mutes a change that rounds to zero", () => {
    expect(deltaPill(-1.2, (d) => `${d} lb`, "x")).toContain('aria-label="Down 1.2 lb x"');
    expect(deltaPill(0.01, (d) => d.toFixed(1), "x")).toContain("delta flat");
  });

  it("fills the strength bar on a 0-20% scale", () => {
    expect([null, -5, 0, 10, 20, 35].map(gaugeFill)).toEqual([0, 0, 0, 0.5, 1, 1]);
    expect([6.4, 0.2, -4].map(strengthDirection)).toEqual(["Gaining", "Holding", "Down"]);
  });

  it("empties the rest ring as time runs out", () => {
    expect(restRingOffset(90, 90)).toBe(0);
    expect(restRingOffset(45, 90)).toBe(50);
    expect(restRingOffset(0, 90)).toBe(100);
    expect(restRingOffset(0, 0)).toBe(100);
  });
});

describe("Phase 3.5 Home", () => {
  it("keeps every rest-day action reachable from the open week", async () => {
    const html = await renderHomeView(await setup(SAT, { weekOpen: true }));
    expect(menuActions(html, "today")).toEqual(["open-fallback-menu"]);
    const foot = html.slice(html.indexOf('class="week-foot"'));
    expect(foot).toContain('data-action="open-day-override"');
    expect(foot).toContain('data-action="start-unplanned-workout"');
    expect(html).toContain(`data-action="generate-stretching-session" data-date="${SAT}"`);
    expect(html).toContain("Rest Day · Sat, Dec 19");
    expect(html).toContain("Stretching won't count as a training day.");
  });

  it("adds the live plan action on training days in live mode and shows progress outside the menu", async () => {
    const state = await setup(MON, { weekOpen: true });
    await setAppSetting(state.db, "app_mode", "live");
    expect(menuActions(await renderHomeView(state), "today")[0]).toBe("generate-live-plan");
    state.grokBusy = true;
    const busy = await renderHomeView(state);
    expect(busy).toContain("Building your live workout…");
    expect(busy).not.toContain("Live AI ·");
  });

  it("opens workout options and day override as dialogs with a scrim and close button", async () => {
    const state = await setup(MON, { fallbackMenuOpen: true });
    const fallback = await renderHomeView(state);
    expect(fallback).toContain('data-sheet="fallback"');
    expect(fallback).toContain('role="dialog" aria-modal="true"');
    expect(fallback).toContain('data-action="change-fallback-slot"');
    expect(fallback.match(/data-action="close-fallback-menu"/g)).toHaveLength(2);
    Object.assign(state, { fallbackMenuOpen: false, dayOverrideFormOpen: true });
    const override = await renderHomeView(state);
    expect(override).toContain('data-sheet="day-override"');
    expect(override).toContain('data-form="add-day-override"');
    expect(override).not.toContain('data-sheet="fallback"');
  });

  it("moves Home notices out of the page into the Notification Center sheet", async () => {
    const state = await setup(MON, { pendingWorkoutExport: true });
    const html = await renderHomeView(state);
    // Collapsed by default: no inline Notices card, and the calendar is the first thing on Home.
    expect(html).not.toContain("data-notices");
    expect(html).not.toContain('data-sheet="notifications"');
    expect(state.homeNoticeCount).toBeGreaterThan(3);
    expect(html).not.toContain('class="notice-row ');

    state.notificationsOpen = true;
    const open = await renderHomeView(state);
    expect(open).toContain('data-sheet="notifications"');
    const sheet = open.slice(open.indexOf('data-sheet="notifications"'));
    expect(sheet).toContain(`Notifications (${state.homeNoticeCount})`);
    expect(sheet).toContain('data-action="close-notifications"');
    expect(sheet.match(/class="notice-row /g)).toHaveLength(state.homeNoticeCount!);
    expect(sheet).not.toContain("notices-more");
    for (const a of ["export-pending-backup", "open-hume-editor", "open-integrations-from-home"])
      expect(sheet).toContain(`data-action="${a}"`);
    expect(sheet).not.toContain("rollover-day");
    expect(sheet).toContain('id="home-hae-file-input"');
    // The sheet is rendered after the widgets, so it never pushes them down.
    expect(open.indexOf("data-home-dash")).toBeLessThan(open.indexOf('data-sheet="notifications"'));
  });

  it("reports zero pending notices on a quiet Home and never opens an empty sheet", async () => {
    const state = await setup(MON, { notificationsOpen: true, humePromptDismissedThisOpen: true });
    // Fresh readings from every source, plus a recent Hume entry, so no data-quality notice is pending.
    const nowIso = new Date().toISOString();
    await state.db.add("oura_daily", {
      day: nowIso.slice(0, 10), readiness_score: 80, sleep_score: 82, hrv_avg: 55, resting_hr: 52, total_sleep_sec: 27000,
      stage_seconds: null, efficiency: 90, temp_deviation: 0, suspect: false, suspect_reasons: [], fetched_at: nowIso, oura_status: "ok", raw_json: null
    });
    await state.db.add("healthkit_metrics", {
      metric_name: "weight", value: 180, units: "lb", canonical_value: 180, source: "test", measured_at: nowIso, day: MON
    });
    await saveHumeEntry(state.db, { measured_at: nowIso, weight_lb: 180, body_fat_pct: 18, lean_mass: 140, skeletal_muscle_mass: 80, visceral_fat: 8, bmr: 1800 });
    const html = await renderHomeView(state);
    expect(state.homeNoticeCount).toBe(0);
    expect(state.notificationsOpen).toBe(false);
    expect(html).not.toContain('data-sheet="notifications"');
    const main = ["../main.ts", "./notificationCenter.ts", ...handlerFiles()].map(read).join("\n");
    expect(main).toContain('data-action="open-notifications"');
    expect(main).toContain("noticeCount > 0");
    expect(main).toContain('data-action="close-notifications"');
  });

  it("renders real trend values, a sparkline per metric and Log Hume inside the health widget", async () => {
    const state = await setup(MON);
    for (const [back, lb] of [[20, 190], [15, 188], [2, 182], [0, 180]] as const) {
      await state.db.add("body_metrics", {
        measured_at: `${addDaysIso(MON, -back)}T08:00:00-08:00`,
        weight_lb: lb,
        body_fat_pct: null,
        source: "manual"
      } as never);
    }
    const home = await renderHomeView(state);
    expect(home.match(/data-strength-score/g)).toHaveLength(1);
    const healthHtml = home.slice(home.indexOf('id="widget-health"'), home.indexOf('data-widget="body"'));
    expect(Array.from(healthHtml.matchAll(/data-trend="([a-z_]+)"/g)).map((m) => m[1])).toEqual([
      "readiness", "sleep", "hrv", "resting_hr"
    ]);
    expect(healthHtml.match(/data-sparkline/g)).toHaveLength(4);
    const bodyHtml = home.slice(home.indexOf('data-widget="body"'));
    expect(Array.from(bodyHtml.matchAll(/data-body-metric="([a-z_]+)"/g)).map((m) => m[1])).toEqual([
      "weight", "body_fat", "lean_mass"
    ]);
    expect(bodyHtml.match(/data-sparkline/g)).toHaveLength(3);
    expect(bodyHtml).toContain("180 lb");
    expect(bodyHtml).toContain('aria-label="Down 4 lb against your baseline"');
    // Beta: sample readings are disabled, so no metric is tagged as sample data.
    expect(home).not.toContain("data-sample-data");
    expect(home).not.toContain("Sample");
    expect(bodyHtml).toContain('data-action="open-hume-editor"');
  });
});

describe("Phase 3.5 Active Workout", () => {
  async function live(): Promise<AppState> {
    const state = await setup(MON, { tab: "workout" });
    state.activeSession = await startWorkoutSession(state.db, {
      plan_id: null,
      date: MON,
      kind: "calibration",
      plan: await buildCalibrationWorkout(state.db, MON)
    });
    return state;
  }

  it("moves exercise actions into a menu and opens the matching form", async () => {
    const state = await live();
    const id = state.activeSession!.movements[0]!.movement.id!;
    showCard(state.workoutWheel, state.activeSession!, movementKey(id));
    const html = await renderWorkoutView(state);
    expect(menuActions(html, `movement-${id}`)).toEqual([
      "toggle-too-easy",
      "toggle-skip",
      "open-movement-form",
      "open-movement-form"
    ]);
    expect(html).toMatch(new RegExp(`data-form="mov-pain" data-mov-id="${id}" class="mov-form" hidden`));
    state.movementForm = { movementId: id, kind: "pain" };
    expect(await renderWorkoutView(state)).not.toMatch(
      new RegExp(`data-form="mov-pain" data-mov-id="${id}" class="mov-form" hidden`)
    );
  });

  it("shows progress for the phase, one check button per set on stage, and Stop Early on every card", async () => {
    const state = await live();
    const [first] = state.activeSession!.movements;
    await updateLoggedMovement(state.db, first!.movement.id!, { skipped: true });
    first!.movement.skipped = true;
    const second = state.activeSession!.movements[1]!;
    showCard(state.workoutWheel, state.activeSession!, movementKey(second.movement.id));
    const html = await renderWorkoutView(state);
    const total = state.activeSession!.movements.length;
    expect(html).toContain(`<span class="phase-count">1/${total}</span>`);
    expect(html).toContain(`2 of ${total} ·`);
    expect(html).not.toContain("Live Workout Logging");
    expect(html.match(/data-action="save-set"/g)).toHaveLength(second.sets.length);
    expect(html.match(/<i class="/g)).toHaveLength(total);
    expect(menuActions(html, "workout")).toEqual(["wheel-go", "wheel-go", "open-stop-early"]);
    expect(html).not.toMatch(/optional\)/i);
  });

  it("keeps the four rest timer controls and adds a countdown ring", () => {
    const timer = { ...createRestTimerState(), remainingSec: 45 };
    const html = renderRestTimerBar({ restTimer: timer, activeSession: null } as unknown as AppState);
    expect(Array.from(html.matchAll(/data-action="(timer-[a-z]+)"/g)).map((m) => m[1])).toEqual([
      "timer-toggle",
      "timer-adjust",
      "timer-adjust",
      "timer-reset"
    ]);
    expect(html).toContain('stroke-dashoffset="50"');
  });
});

describe("Phase 3.5 History, PRs and Injuries", () => {
  it("expands a workout from its row and labels each editable set", async () => {
    const state = await setup(MON);
    const session = await startWorkoutSession(state.db, {
      plan_id: null,
      date: MON,
      kind: "calibration",
      plan: await buildCalibrationWorkout(state.db, MON)
    });
    await finishWorkoutSession(state.db, session.log.id!, { session_rpe: 7, stop_reason: null, notes: null });
    const closed = await renderHistoryView(state);
    expect(closed).toContain("December 2026");
    expect(closed).toContain(`data-action="toggle-history" data-id="${session.log.id}" aria-expanded="false"`);
    expect(closed).not.toContain("Inspect / Edit");
    state.expandedHistoryLogId = session.log.id!;
    const open = await renderHistoryView(state);
    expect(open).toContain('aria-label="Save set 1"');
    expect(open.match(/set-columns/g)).toHaveLength(session.movements.length);
  });

  it("shows five Hume tiles with the real change since the previous entry", async () => {
    const state = await setup(MON);
    const entry = { weight_lb: null, lean_mass: 150, skeletal_muscle_mass: 90, visceral_fat: 6, bmr: 1900, segments: null };
    await saveHumeEntry(state.db, { ...entry, body_fat_pct: 18 }, new Date("2026-12-01T12:00:00Z"));
    const single = await renderHistoryView(state);
    expect(single.match(/class="metric-tile"/g)).toHaveLength(5);
    expect(single).not.toContain("data-delta");
    await saveHumeEntry(state.db, { ...entry, body_fat_pct: 17.2 }, new Date("2026-12-08T12:00:00Z"));
    expect(await renderHistoryView(state)).toContain('aria-label="Down 0.8 since the previous entry"');
  });

  it("uses the logo in empty History and PRs, and still has no All tab", async () => {
    const state = await setup(MON);
    expect(await renderHistoryView(state)).toContain("data-brand-mark");
    const prs = await renderPrsView(state);
    expect(prs).toContain("data-brand-mark");
    expect(prs).toContain("segmented pr-tabs glass");
    expect(prs).not.toMatch(/>\s*All\s*</);
  });

  it("folds resolved injuries away and keeps the Add Injury form behind its button", async () => {
    const state = await setup(MON);
    const make = (body_area: "knee_l" | "lower_back") =>
      addInjury(state.db, { body_area, severity: "mild", source: "pain_flag", description: "" } as never);
    await make("knee_l");
    await make("lower_back");
    const all = await state.db.getAll("injuries");
    await updateInjuryStatus(state.db, all[0]!.id!, "resolved");
    const html = await renderInjuriesView(state);
    const split = html.indexOf("data-resolved");
    expect(html.indexOf(`data-injury="${all[1]!.id}"`)).toBeLessThan(split);
    expect(html.indexOf(`data-injury="${all[0]!.id}"`)).toBeGreaterThan(split);
    expect(html).not.toContain("source:");
    expect(html).not.toContain('data-form="add-manual-injury"');
    state.injuryFormOpen = true;
    expect(await renderInjuriesView(state)).toContain('data-form="add-manual-injury"');
  });
});

describe("Phase 3.5 Settings and Onboarding", () => {
  it("reports connections honestly and keeps every test action", async () => {
    const state = await setup(MON, { settingsSubmenu: "integrations" });
    const chip = (html: string, source: string) =>
      new RegExp(`data-connection="${source}">([^<]+)<`).exec(html)?.[1];
    let html = await renderSettingsView(state);
    for (const s of ["xai", "oura", "apple-health", "hume"]) expect(chip(html, s)).toBe("Not Connected");
    // No key saved yet, so there is no xAI menu; the dev key-security self-test is gone.
    expect(html).not.toContain('data-action="selftest-crypto"');
    expect(html).not.toContain("selftest-log");

    await setSecret(state.db, "xai_api_key", "xai-test-key-123456");
    expect(chip(await renderSettingsView(state), "xai")).toBe("Not Connected");
    await setAppSetting(state.db, "xai_last_test_at", "2026-12-14T08:00:00-08:00");
    expect(chip(await renderSettingsView(state), "xai")).toBe("Connected");
    await setAppSetting(state.db, "xai_last_error", "HTTP 401");
    expect(chip(await renderSettingsView(state), "xai")).toBe("Not Connected");

    await setSecret(state.db, "oura_access_token", "token");
    await setAppSetting(state.db, "oura_status", "connected");
    html = await renderSettingsView(state);
    expect(chip(html, "oura")).toBe("Connected");
    expect(menuActions(html, "oura")).toEqual(["disconnect-oura"]);
    expect(html).toContain('data-action="sync-oura"');
  });

  it("holds the three app status pills and keeps Reset last", async () => {
    const state = await setup(MON, { settingsSubmenu: "data", online: false });
    const html = await renderSettingsView(state);
    for (const text of [">Offline<", ">Home Screen<", ">Persisted<"]) expect(html).toContain(text);
    // Beta: diagnostics and reset are collapsed sections, with reset after diagnostics.
    expect(html.indexOf("data-beta-report")).toBeLessThan(html.indexOf("Backup &amp; Restore"));
    expect(html.indexOf("data-advanced-diagnostics")).toBeLessThan(html.indexOf("data-reset-section"));
    expect(html.indexOf('class="card reset-card"') === -1 || html.indexOf("data-reset-section") > -1).toBe(true);
    expect(html).toContain('href="./privacy.html"');
    expect(html).toContain('href="./terms.html"');
    expect(menuActions(html, "activity-log")).toEqual(["prune-logs"]);
    expect(await renderParametersView(state)).toContain('aria-label="Settings version 3">v3<');
  });

  it("shows a progress bar, the branded welcome, and corrected finish copy", async () => {
    const state = await setup(MON, { onboardingStep: 3 });
    expect(renderOnboardingProgress(state)).toContain('aria-valuenow="3"');
    expect(renderOnboardingProgress(state)).toContain("width:37.5%");
    state.onboardingStep = 1;
    expect(await renderOnboardingView(state)).toContain("data-brand-mark");
    state.onboardingStep = 8;
    const finish = await renderOnboardingView(state);
    expect(finish).toContain("data-finish-check");
    expect(finish).toContain("data-brand-mark");
    expect(finish).toContain("Settings → Training Parameters");
    expect(finish).not.toMatch(/Params\s+tab/);
  });
});

describe("Phase 3.5 shell rules", () => {
  const css = readStyles();
  const main = ["../main.ts", ...handlerFiles()].map(read).join("\n");

  it("limits glass to the functional layer with solid and reduced-motion fallbacks", () => {
    expect(css).toMatch(/prefers-reduced-transparency: reduce/);
    expect(css).toMatch(/prefers-reduced-motion: reduce/);
    expect(css).toMatch(/@supports not \(\(backdrop-filter/);
    expect(css.match(/^\s*backdrop-filter:/gm)).toHaveLength(1);
    expect(css).not.toContain(".brand-watermark");
    expect(css).toMatch(/\.brand h1\.brand-lockup \{[^}]*display: flex;/);
  });

  it("keeps monospace for log lists only", () => {
    expect(css.match(/font-family: var\(--mono\)/g)).toHaveLength(1);
    expect(css).toMatch(/\.mono-list \{\s*font-family: var\(--mono\)/);
  });

  it("wires every new control", () => {
    for (const action of ["open-app-status", "open-movement-form", "close-movement-form", "open-injury-form", "close-injury-form"])
      expect(main).toContain(`[data-action="${action}"]`);
    expect(main).toContain("installOverlayHandlers();");
    expect(main).toContain("syncOverlaysAfterRender(root);");
    expect(main).not.toContain('class="status-pills"');
  });
});
