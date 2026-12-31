import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { FitnessDb } from "../db/client.ts";
import { addDaysIso } from "../db/dates.ts";
import { HUME_SEGMENTS } from "../db/enums.ts";
import { DB_NAME, DB_VERSION, type HumeEntryRecord, type ProfileRecord } from "../db/schema.ts";
import { upgradeStoredData } from "../db/upgrade.ts";
import { deleteHumeEntry, deriveTotalLeanMass, getLatestHumeEntry, saveHumeEntry } from "../data/hume.ts";
import { buildGrokRequestPayload } from "../grok/requestBuilder.ts";
import { getEffectiveParameters, seedParametersAndProfile } from "../parameters/engine.ts";
import { exportBackupJson, restoreFromBackupJson } from "../backup/backup.ts";
import { redactBetaValue } from "../beta/redact.ts";
import { saveTargetWeight } from "../services/bodyComposition.ts";
import { readStyles } from "../styles/readStyles.ts";
import { pinClock, unpinClock } from "../test/pinClock.ts";
import { renderHomeView } from "./homeView.ts";
import { renderHistoryView } from "./historyView.ts";
import { renderSettingsView } from "./settingsView.ts";
import {
  bodyCompFlowToInput,
  createBodyCompFlowState,
  flowDerivedLeanMass,
  renderBodyCompFlow,
  renderHumeSummaryMetrics,
  validateBodyCompFlowStep
} from "./humeView.ts";
import { createRestTimerState } from "./restTimer.ts";
import type { AppState } from "./state.ts";
import { createWheelState } from "./workoutWheel.ts";

const DAY = "2026-12-31";
const NOW = new Date("2026-12-31T12:00:00-08:00");

describe("Home Body Composition card, body-map flow, target weight, and weekly pulse", () => {
  let factory: IDBFactory;
  let db: FitnessDb;

  beforeEach(async () => {
    factory = new IDBFactory();
    db = await FitnessDb.open(DB_NAME, factory);
    await seedParametersAndProfile(db);
    const profile = (await db.getAll("profile"))[0]!;
    pinClock(DAY);
    await db.put("profile", { ...profile, current_training_day: DAY });
  });

  afterEach(() => {
    db.close();
    unpinClock();
  });

  async function makeState(patch: Partial<AppState> = {}): Promise<AppState> {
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
      settingsSubmenu: "profile",
      ...patch
    } as unknown as AppState;
  }

  it("orders Home cards top-to-bottom as Strength, Readiness & Recovery, Body Composition", async () => {
    const html = await renderHomeView(await makeState());
    const dash = html.slice(html.indexOf("data-home-dash"));
    const order = Array.from(dash.matchAll(/data-widget="([a-z]+)"/g)).map((m) => m[1]);
    expect(order).toEqual(["strength", "health", "body"]);

    // Readiness & Recovery no longer contains weight or body_fat tiles.
    const healthSection = dash.slice(dash.indexOf('data-widget="health"'), dash.indexOf('data-widget="body"'));
    expect(healthSection).not.toContain('data-trend="weight"');
    expect(healthSection).not.toContain('data-trend="body_fat"');
    expect(healthSection).not.toContain("Log Hume");
  });

  it("shows Weight, Body Fat, and Lean Mass with neutral direction arrows and expanded sparklines", async () => {
    // Seed 28-day baseline + recent Health Auto Export weight & body fat
    for (const [daysAgo, weight, bf] of [
      [20, 185, 19.0],
      [15, 184, 18.8],
      [2, 180.5, 18.1],
      [0, 180.0, 18.0]
    ] as const) {
      await db.add("body_metrics", {
        measured_at: `${addDaysIso(DAY, -daysAgo)}T08:00:00-08:00`,
        weight_lb: weight,
        body_fat_pct: bf,
        lean_mass_lb: null,
        source: "apple_health"
      });
    }
    // Seed two Hume entries showing lean mass INCREASE (142.0 -> 143.2 lb)
    await saveHumeEntry(
      db,
      { lean_mass: 142.0, measured_at: `${addDaysIso(DAY, -10)}T08:00:00-08:00` },
      new Date(`${addDaysIso(DAY, -10)}T08:00:00-08:00`)
    );
    await saveHumeEntry(
      db,
      { lean_mass: 143.2, measured_at: `${addDaysIso(DAY, -2)}T08:00:00-08:00` },
      new Date(`${addDaysIso(DAY, -2)}T08:00:00-08:00`)
    );

    const html = await renderHomeView(await makeState({ homeExpandedWidget: "body" }));
    const body = html.slice(html.indexOf('data-widget="body"'));
    expect(body).toContain("180 lb");
    expect(body).toContain("18%");
    expect(body).toContain("143.2 lb");
    // Lean mass increase points UP
    expect(body).toContain('aria-label="Up 1.2 lb since your previous entry"');
    // Weight decrease points DOWN
    expect(body).toContain('aria-label="Down 2.1 lb against your baseline"');
    // Expanded view has 3 sparklines (weight, body_fat, lean_mass) and Log Body Composition button
    expect(body.match(/data-sparkline/g)).toHaveLength(3);
    expect(body).toContain("Log Body Composition");
  });

  it("wires optional target weight across schema validation, Body card, Settings, and Grok goal payload", async () => {
    await expect(saveTargetWeight(db, 30)).rejects.toThrow(/50 and 600/);
    await expect(saveTargetWeight(db, 700)).rejects.toThrow(/50 and 600/);
    await expect(saveTargetWeight(db, Number.NaN)).rejects.toThrow(/50 and 600/);

    // Initially null in Grok payload
    const before = await buildGrokRequestPayload(db, DAY, 1, { now: NOW });
    expect(before.payload.goal.target_weight_lb).toBeNull();

    // Save target weight 175 lb and current weight 180 lb
    await saveTargetWeight(db, 175);
    await db.add("body_metrics", {
      measured_at: `${DAY}T08:00:00-08:00`,
      weight_lb: 180,
      body_fat_pct: null,
      lean_mass_lb: null,
      source: "apple_health"
    });

    const homeHtml = await renderHomeView(await makeState({ homeExpandedWidget: "body" }));
    expect(homeHtml).toContain("Target <b>175 lb</b> · 5 lb above");

    const settingsHtml = await renderSettingsView(await makeState({ settingsSubmenu: "profile" }));
    expect(settingsHtml).toContain("175 lb");

    const after = await buildGrokRequestPayload(db, DAY, 1, { now: NOW });
    expect(after.payload.goal.target_weight_lb).toBe(175);

    // Clearing target weight resets it to null
    await saveTargetWeight(db, null);
    const cleared = await buildGrokRequestPayload(db, DAY, 1, { now: NOW });
    expect(cleared.payload.goal.target_weight_lb).toBeNull();
  });

  it("walks the 5-lean -> 5-fat -> Complete flow, derives total lean mass, marks is_partial=false, and refreshes Body card", async () => {
    const flow = createBodyCompFlowState(null);
    expect(flow.step).toBe(0);
    expect(renderBodyCompFlow(flow)).toContain('data-flow-phase="lean"');
    expect(renderBodyCompFlow(flow)).toContain('data-flow-segment="Right Arm"');

    // Validation catches missing lean value
    expect(validateBodyCompFlowStep(flow)).toMatch(/Right Arm/);

    const leanVals = [8.5, 8.5, 73.8, 25.8, 26.5]; // sum = 143.1 lb
    const fatVals = [15.0, 15.2, 20.5, 16.0, 16.1];

    for (let i = 0; i < 5; i++) {
      flow.step = i;
      flow.lean[HUME_SEGMENTS[i]!] = String(leanVals[i]);
      expect(validateBodyCompFlowStep(flow)).toBeNull();
    }
    flow.step = 5;
    expect(renderBodyCompFlow(flow)).toContain('data-flow-phase="fat"');
    expect(renderBodyCompFlow(flow)).toContain('data-flow-segment="Right Arm"');

    for (let i = 0; i < 5; i++) {
      flow.step = 5 + i;
      flow.fat[HUME_SEGMENTS[i]!] = String(fatVals[i]);
      expect(validateBodyCompFlowStep(flow)).toBeNull();
    }

    flow.step = 10;
    expect(flowDerivedLeanMass(flow)).toBe(143.1);
    const completeHtml = renderBodyCompFlow(flow);
    expect(completeHtml).toContain('data-flow-phase="complete"');
    expect(completeHtml).toContain("143.1 lb");

    // Submit with all optional totals left blank
    const input = bodyCompFlowToInput(flow);
    expect(input.lean_mass).toBe(143.1);
    expect(input.body_fat_pct).toBeNull();
    expect(input.skeletal_muscle_mass).toBeNull();
    expect(input.visceral_fat).toBeNull();
    expect(input.bmr).toBeNull();

    const saved = await saveHumeEntry(db, input, NOW);
    expect(saved.entry.lean_mass).toBe(143.1);
    expect(saved.entry.is_partial).toBe(false);
    expect(saved.segments).toHaveLength(5);
    expect(deriveTotalLeanMass(saved.segments)).toBe(143.1);

    // Body Composition card immediately reflects the new lean mass
    const homeAfter = await renderHomeView(await makeState());
    expect(homeAfter.slice(homeAfter.indexOf('data-widget="body"'))).toContain("143.1 lb");
    // Summary metrics display "—" for optional missing totals
    const summaryHtml = renderHumeSummaryMetrics(saved);
    expect(summaryHtml).toContain("<dt>Body Fat</dt><dd>—</dd>");
    expect(summaryHtml).toContain("<dt>Skeletal Muscle</dt><dd>—</dd>");
    expect(summaryHtml).toContain("<dt>Visceral Fat</dt><dd>—</dd>");
    expect(summaryHtml).toContain("<dt>BMR</dt><dd>—</dd>");
    expect(summaryHtml).toContain("<dt>Lean Mass</dt><dd>143.1 <small>lb</small></dd>");
  });

  it("pulses the Body Composition card when the weekly Hume entry is due (>=7 days) and respects reduced motion", async () => {
    // No entry yet -> no pulse
    const emptyHtml = await renderHomeView(await makeState());
    expect(emptyHtml).not.toContain("is-pulse-due");

    // Recent entry (2 days ago) -> no pulse
    await saveHumeEntry(
      db,
      { lean_mass: 143.1, measured_at: `${addDaysIso(DAY, -2)}T08:00:00-08:00` },
      new Date(`${addDaysIso(DAY, -2)}T08:00:00-08:00`)
    );
    const recentHtml = await renderHomeView(await makeState());
    expect(recentHtml).not.toContain("is-pulse-due");

    // Replace with an entry from 9 days ago -> weekly due pulse activates
    const latest = (await getLatestHumeEntry(db))!;
    await deleteHumeEntry(db, latest.entry.id!);
    await saveHumeEntry(
      db,
      { lean_mass: 143.1, measured_at: `${addDaysIso(DAY, -9)}T08:00:00-08:00` },
      new Date(`${addDaysIso(DAY, -9)}T08:00:00-08:00`)
    );
    const dueHtml = await renderHomeView(await makeState());
    expect(dueHtml).toContain('data-weekly-due="true"');
    expect(dueHtml).toContain("is-pulse-due");

    // CSS pulse uses only opacity & transform and disables under prefers-reduced-motion
    const css = readStyles();
    const start = css.indexOf("@keyframes body-card-pulse");
    const block = css.slice(start, css.indexOf("\n}\n", start));
    const props = Array.from(block.matchAll(/^\s{4}([a-z-]+):/gm)).map((m) => m[1]);
    expect(props.length).toBeGreaterThan(0);
    expect(props.every((p) => p === "opacity" || p === "transform")).toBe(true);
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\.body-widget\.is-pulse-due::after/);
  });

  it("preserves legacy Hume & Profile records without DB version bump and supports delete, backup, restore, and redaction", async () => {
    const legacy: HumeEntryRecord = {
      measured_at: "2026-12-10T08:00:00-08:00",
      weight_lb: 185,
      body_fat_pct: 17.5,
      lean_mass: 152.6,
      skeletal_muscle_mass: 90.1,
      visceral_fat: 7,
      bmr: 1890,
      is_partial: true
    };
    await db.add("hume_entries", legacy);

    // Strip target_weight_lb from profile to simulate a pre-change record
    const prof = (await db.getAll("profile"))[0]!;
    const legacyProfile = { ...prof } as ProfileRecord;
    delete legacyProfile.target_weight_lb;
    await db.put("profile", legacyProfile);

    db.close();
    db = await FitnessDb.open(DB_NAME, factory);
    await upgradeStoredData(db);
    expect(DB_VERSION).toBe(2);

    const loaded = (await getLatestHumeEntry(db))!;
    expect(loaded.entry.lean_mass).toBe(152.6);
    expect(loaded.entry.bmr).toBe(1890);

    // History shows Edit and Delete controls
    const histHtml = await renderHistoryView(await makeState());
    expect(histHtml).toContain('data-action="edit-hume-entry"');
    expect(histHtml).toContain('data-action="delete-hume-entry"');

    // Backup/restore round-trip with both legacy and flow-entered nullable records
    const flow = createBodyCompFlowState(null);
    HUME_SEGMENTS.forEach((seg, i) => {
      flow.lean[seg] = String([8.5, 8.5, 73.8, 25.8, 26.5][i]);
      flow.fat[seg] = String([15, 15, 20, 16, 16][i]);
    });
    const nullableSaved = await saveHumeEntry(db, bodyCompFlowToInput(flow), NOW);
    const { json } = await exportBackupJson(db);
    await deleteHumeEntry(db, nullableSaved.entry.id!);
    expect(await db.count("hume_entries")).toBe(1);

    await restoreFromBackupJson(db, json, NOW);
    expect(await db.count("hume_entries")).toBe(2);

    // Redaction handles null fields cleanly
    const entries = await db.getAll("hume_entries");
    const redacted = redactBetaValue({ hume_entries: entries }, []) as { hume_entries: HumeEntryRecord[] };
    expect(redacted.hume_entries.some((e) => e.body_fat_pct === null && e.bmr === null)).toBe(true);
  });
});
