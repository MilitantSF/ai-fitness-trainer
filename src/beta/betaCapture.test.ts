import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FitnessDb } from "../db/client.ts";
import { DB_NAME, DB_VERSION } from "../db/schema.ts";
import { COVERAGE_GROUPS } from "../db/enums.ts";
import { seedParametersAndProfile } from "../parameters/engine.ts";
import { loadEquipmentPreset } from "../equipment/homeGymPreset.ts";
import { setSecret } from "../secrets/store.ts";
import { appendDebugLog } from "../debug-log/logger.ts";
import { generateLiveDailyPlan } from "../grok/planEngine.ts";
import { buildGrokRequestPayload, type GrokRequestPayload } from "../grok/requestBuilder.ts";
import { METHODOLOGY_VERSION, RESPONSE_SCHEMA_VERSION, RULEBOOK_VERSION, type GrokResponsePayload } from "../grok/config.ts";
import { captureGrokWorkoutGeneration, GROK_CAPTURE_CAP, listGrokWorkoutCaptures } from "./grokCapture.ts";
import {
  BETA_SESSION_EVENT_CAP,
  flushBetaSessionEvents,
  listBetaSessionEvents,
  recordBetaSessionEvent,
  resetBetaSessionDedupeForTests
} from "./sessionEvents.ts";
import { betaReportFilename, buildBetaReport } from "./report.ts";
import {
  BETA_BUNDLE_RETENTION,
  listBetaBundles,
  runMidnightBetaSnapshot,
  runPostWorkoutBetaSnapshot,
  saveManualBetaBundle,
  setBetaAutoExportSetting
} from "./snapshots.ts";
import { exportBackupJson, restoreFromBackupJson } from "../backup/backup.ts";

function makeValidResponse(req: GrokRequestPayload): GrokResponsePayload {
  return {
    schema_version: RESPONSE_SCHEMA_VERSION,
    request_id: req.request_id,
    rulebook_version: RULEBOOK_VERSION,
    methodology_version: METHODOLOGY_VERSION,
    parameters_version: req.parameters.version,
    day: req.generated_for.day,
    session_type: "hypertrophy",
    day_label: "Upper Push & Pull",
    day_kind: "training",
    today_groups: {
      hard_groups: ["chest", "upper_back_lats"],
      light_groups: ["shoulders", "biceps", "triceps"],
      leg_focused: false
    },
    weekly_plan: {
      week_start: req.weekly_plan_context.week_start,
      days_per_week: 3,
      split: "3_day_full",
      reason: "Balanced 3-day schedule matching stated availability.",
      days: [
        {
          weekday: "mon",
          day_label: "Upper Push & Pull",
          day_kind: "training",
          hard_groups: ["chest", "upper_back_lats"],
          light_groups: ["shoulders", "biceps", "triceps"],
          leg_focused: false,
          core_addon: "light",
          core_movement: "anti_extension",
          warmup: { equipment_name: "Rogue Echo Rower", minutes: 5 },
          cardio: null,
          user_extra_day: false,
          user_removed_day: false
        },
        {
          weekday: "tue",
          day_label: "Rest",
          day_kind: "rest",
          hard_groups: [],
          light_groups: [],
          leg_focused: false,
          core_addon: "none",
          core_movement: null,
          warmup: null,
          cardio: null,
          user_extra_day: false,
          user_removed_day: false
        },
        {
          weekday: "wed",
          day_label: "Lower Body",
          day_kind: "training",
          hard_groups: ["quads", "hamstrings", "glutes", "calves"],
          light_groups: ["core"],
          leg_focused: true,
          core_addon: "none",
          core_movement: null,
          warmup: { equipment_name: "Rogue Echo Rower", minutes: 5 },
          cardio: null,
          user_extra_day: false,
          user_removed_day: false
        },
        {
          weekday: "thu",
          day_label: "Rest",
          day_kind: "rest",
          hard_groups: [],
          light_groups: [],
          leg_focused: false,
          core_addon: "none",
          core_movement: null,
          warmup: null,
          cardio: null,
          user_extra_day: false,
          user_removed_day: false
        },
        {
          weekday: "fri",
          day_label: "Full Upper & Conditioning",
          day_kind: "training",
          hard_groups: ["chest", "shoulders", "biceps", "triceps"],
          light_groups: ["upper_back_lats", "core"],
          leg_focused: false,
          core_addon: "light",
          core_movement: "anti_rotation",
          warmup: { equipment_name: "Rogue Echo Rower", minutes: 5 },
          cardio: { equipment_name: "Rogue Echo Rower", minutes: 20, effort: "easy", timing: "after_resistance" },
          user_extra_day: false,
          user_removed_day: false
        },
        {
          weekday: "sat",
          day_label: "Rest",
          day_kind: "rest",
          hard_groups: [],
          light_groups: [],
          leg_focused: false,
          core_addon: "none",
          core_movement: null,
          warmup: null,
          cardio: null,
          user_extra_day: false,
          user_removed_day: false
        },
        {
          weekday: "sun",
          day_label: "Rest",
          day_kind: "rest",
          hard_groups: [],
          light_groups: [],
          leg_focused: false,
          core_addon: "none",
          core_movement: null,
          warmup: null,
          cardio: null,
          user_extra_day: false,
          user_removed_day: false
        }
      ]
    },
    cardio_session:
      req.generated_for.weekday === "fri"
        ? { equipment_name: "Rogue Echo Rower", minutes: 20, effort: "easy", timing: "after_resistance" }
        : null,
    warmup: { equipment_name: "Rogue Echo Rower", minutes: 5 },
    weekly_coverage: COVERAGE_GROUPS.map((g) => ({
      muscle_group: g,
      stimulus: "primary" as const,
      grok_assessment: "covered" as const,
      note: null
    })),
    cardio_note: null,
    day_count_proposal: null,
    recovery_call: { level: "green", reason: "Good readiness and sleep.", deload: false },
    week_concern: null,
    recovery_override: null,
    flag_response: null,
    est_minutes: 45,
    exercises: [
      {
        movement_name: "Cable Chest Press",
        movement_key: "cable chest press",
        exercise_order: 1,
        category: "main",
        movement_pattern: "horizontal_push",
        equipment_used: ["Rogue FM-6 Twin Stack Functional Trainer"],
        primary_groups: ["chest"],
        secondary_groups: ["shoulders", "triceps"],
        unilateral: false,
        note: null,
        sets: [
          {
            set_number: 1,
            set_type: "working",
            rep_min: 8,
            rep_max: 10,
            load: 52, // FM-6 2:1 pulley -> V14 rounds down to 50 lb!
            load_basis: "per_hand",
            rest_sec: 150,
            rpe_target: 8
          }
        ]
      },
      {
        movement_name: "Lat Pulldown",
        movement_key: "lat pulldown",
        exercise_order: 2,
        category: "main",
        movement_pattern: "vertical_pull",
        equipment_used: ["Rogue FM-6 Twin Stack Functional Trainer"],
        primary_groups: ["upper_back_lats"],
        secondary_groups: ["biceps"],
        unilateral: false,
        note: null,
        sets: [
          {
            set_number: 1,
            set_type: "working",
            rep_min: 8,
            rep_max: 10,
            load: 120,
            load_basis: "total",
            rest_sec: 150,
            rpe_target: 8
          }
        ]
      }
    ],
    grok_summary: "Focused hypertrophy upper session using your functional trainer.",
    anomaly_note: null
  };
}

let db: FitnessDb | null = null;
afterEach(() => {
  db?.close();
  db = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetBetaSessionDedupeForTests();
});

async function openSeeded(): Promise<FitnessDb> {
  db = await FitnessDb.open(DB_NAME, new IDBFactory());
  await seedParametersAndProfile(db);
  await loadEquipmentPreset(db, "home-gym-1");
  await setSecret(db, "xai_api_key", "xai-test-key-123456");
  return db;
}

function respond(mutate?: (resp: GrokResponsePayload) => void): typeof fetch {
  return async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { input: string };
    const req = JSON.parse(body.input) as GrokRequestPayload;
    const resp = makeValidResponse(req);
    mutate?.(resp);
    return new Response(
      JSON.stringify({ output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify(resp) }] }] }),
      { status: 200, headers: { "x-zero-data-retention": "true" } }
    );
  };
}

describe("beta capture: schema upgrade", () => {
  it("adds the beta stores at v2 and keeps existing v1 data", async () => {
    const factory = new IDBFactory();
    await new Promise<void>((resolve, reject) => {
      const req = factory.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const raw = req.result;
        for (const spec of [
          { name: "profile", keyPath: "id" },
          { name: "onboarding_responses", keyPath: "question_key" }
        ]) {
          raw.createObjectStore(spec.name, { keyPath: spec.keyPath, autoIncrement: spec.name === "profile" });
        }
      };
      req.onsuccess = () => {
        const raw = req.result;
        const tx = raw.transaction("profile", "readwrite");
        tx.objectStore("profile").put({ id: 1, name: "Tester", current_training_day: "2026-12-20" });
        tx.oncomplete = () => {
          raw.close();
          resolve();
        };
      };
      req.onerror = () => reject(req.error);
    });
    db = await FitnessDb.open(DB_NAME, factory);
    expect(DB_VERSION).toBe(2);
    expect(db.raw.name).toBe("fitness-trainer");
    for (const store of ["grok_workout_captures", "beta_session_events", "beta_export_bundles"]) {
      expect(db.raw.objectStoreNames.contains(store)).toBe(true);
      expect(Array.from(db.raw.transaction(store).objectStore(store).indexNames)).toContain("created_at");
    }
    const profile = await db.get("profile", 1);
    expect(profile?.name).toBe("Tester");
  });
});

describe("beta capture: Grok workout generations", () => {
  it("captures a validated generation through the plan engine with context, raw output and parsed workout", async () => {
    const d = await openSeeded();
    const res = await generateLiveDailyPlan(d, "2026-12-14", { fetchImpl: respond(), now: new Date(2026, 11, 14, 9, 0, 0) });
    expect(res.planRecord.state).toBe("validated");
    const caps = await listGrokWorkoutCaptures(d);
    expect(caps.length).toBeGreaterThanOrEqual(1);
    const c = caps.find((x) => x.validation_summary.outcome === "validated")!;
    expect(c).toBeTruthy();
    expect(c.id).toMatch(/\S/);
    expect(c.created_at).toMatch(/^2026-12-14T09:00:00\.\d{3}[+-]\d{2}:\d{2}$/);
    expect(c.http_status).toBe(200);
    expect(typeof c.latency_ms).toBe("number");
    expect(c.model.length).toBeGreaterThan(0);
    const ctx = c.context_snapshot as Record<string, unknown>;
    expect(ctx).toHaveProperty("readings");
    expect(ctx).toHaveProperty("recent_logs");
    expect(ctx).toHaveProperty("constraints");
    expect(ctx).toHaveProperty("today_target");
    expect((ctx.user as Record<string, unknown>)).toHaveProperty("preferred_split");
    expect((ctx.user as Record<string, unknown>)).not.toHaveProperty("name");
    expect(c.raw_output).toContain("schema_version");
    expect(c.parsed_workout).not.toBeNull();
    expect(c.validation_summary.passed).toBe(true);
  });

  it("captures rejected guardrail results and failed parses", async () => {
    const d = await openSeeded();
    await generateLiveDailyPlan(d, "2026-12-14", {
      fetchImpl: respond((resp) => {
        resp.weekly_plan.days[2]!.day_kind = "rest";
        resp.weekly_plan.days_per_week = 2;
      })
    });
    let caps = await listGrokWorkoutCaptures(d);
    const rejected = caps.filter((c) => c.validation_summary.outcome === "rejected");
    expect(rejected.length).toBeGreaterThanOrEqual(1);
    expect(rejected[0]!.parsed_workout).not.toBeNull();
    expect(rejected[0]!.validation_summary.blocking_errors.length).toBeGreaterThan(0);

    const badJson: typeof fetch = async () =>
      new Response(JSON.stringify({ output: [{ type: "message", content: [{ type: "output_text", text: "{not json" }] }] }), {
        status: 200,
        headers: { "x-zero-data-retention": "true" }
      });
    await generateLiveDailyPlan(d, "2026-12-14", { fetchImpl: badJson, forceRetry: true });
    caps = await listGrokWorkoutCaptures(d);
    const failed = caps.filter((c) => c.validation_summary.outcome === "parse_failed" || c.validation_summary.outcome === "error");
    expect(failed.length).toBeGreaterThanOrEqual(1);
    expect(failed.some((c) => c.parsed_workout === null)).toBe(true);
  });

  it("redacts secrets on capture and keeps only the newest captures", async () => {
    const d = await openSeeded();
    await setSecret(d, "oura_access_token", "oura-secret-value-abcdef");
    const { payload } = await buildGrokRequestPayload(d, "2026-12-14", 1);
    for (let i = 0; i < GROK_CAPTURE_CAP + 5; i++) {
      await captureGrokWorkoutGeneration(d, {
        request: payload,
        call: {
          model: "grok-test",
          httpStatus: 200,
          latencyMs: 12,
          rawText: 'Authorization: Bearer abcdefgh12345678 and xai-test-key-123456 and oura-secret-value-abcdef {"access_token":"zzzzzzzzzz"}',
          parsed: { note: "xai-test-key-123456" },
          ok: true,
          errorClass: null,
          errorMessage: null
        },
        validation: null,
        attemptNo: i + 1,
        kind: "initial",
        now: new Date(2026, 11, 14, 9, 0, i)
      });
    }
    const caps = await listGrokWorkoutCaptures(d);
    expect(caps).toHaveLength(GROK_CAPTURE_CAP);
    expect(caps[0]!.attempt_no).toBe(6);
    const text = JSON.stringify(caps);
    expect(text).not.toContain("xai-test-key-123456");
    expect(text).not.toContain("oura-secret-value-abcdef");
    expect(text).not.toContain("abcdefgh12345678");
    expect(text).not.toContain("zzzzzzzzzz");
  });
});

describe("beta capture: session replay", () => {
  it("records events without blocking, redacts secrets, dedupes repeats and prunes the ring buffer", async () => {
    const d = await openSeeded();
    await setSecret(d, "hae_relay_token", "relay-token-secret-999");
    const ret = recordBetaSessionEvent({ category: "navigation", name: "home", detail: { tab: "home" } }, d);
    expect(ret).toBeUndefined();
    recordBetaSessionEvent({ category: "interaction", name: "sync", detail: { token: "anything", note: "relay-token-secret-999", header: "Bearer abcdefgh12345678" } }, d);
    recordBetaSessionEvent({ category: "widget", name: "Readiness", detail: { text: "Readiness 80" }, dedupeKey: "w" }, d);
    recordBetaSessionEvent({ category: "widget", name: "Readiness", detail: { text: "Readiness 80" }, dedupeKey: "w" }, d);
    recordBetaSessionEvent({ category: "widget", name: "Readiness", detail: { text: "Readiness 72" }, dedupeKey: "w" }, d);
    recordBetaSessionEvent({ category: "error", name: "uncaught_error", detail: { message: "boom" } }, d);
    await flushBetaSessionEvents();
    let events = await listBetaSessionEvents(d);
    expect(events.filter((e) => e.name === "Readiness")).toHaveLength(2);
    const text = JSON.stringify(events);
    expect(text).not.toContain("relay-token-secret-999");
    expect(text).not.toContain("abcdefgh12345678");
    expect(text).not.toContain("anything");
    expect(events.find((e) => e.category === "error")).toBeTruthy();
    expect(events[0]!.created_at).toMatch(/[+-]\d{2}:\d{2}$/);

    for (let i = 0; i < BETA_SESSION_EVENT_CAP + 40; i++) {
      recordBetaSessionEvent({ category: "interaction", name: "tap", detail: { i }, now: new Date(2026, 11, 15, 0, 0, 0, i) }, d);
    }
    await flushBetaSessionEvents();
    events = await listBetaSessionEvents(d);
    expect(events.length).toBeLessThanOrEqual(BETA_SESSION_EVENT_CAP);
    expect(events.length).toBeGreaterThan(BETA_SESSION_EVENT_CAP - 30);
  });
});

describe("beta capture: export bundle and snapshots", () => {
  it("builds a redacted report with captures, session events, logs, errors and feedback, without network calls", async () => {
    const d = await openSeeded();
    await setSecret(d, "oura_refresh_token", "refresh-secret-xyz-123");
    await generateLiveDailyPlan(d, "2026-12-14", { fetchImpl: respond() });
    recordBetaSessionEvent({ category: "calendar", name: "workout_moved", detail: { from: "2026-12-14", to: "2026-12-15" } }, d);
    recordBetaSessionEvent({ category: "error", name: "uncaught_error", detail: { message: "refresh-secret-xyz-123" } }, d);
    await appendDebugLog(d, { service: "relay", endpoint: "/sync", http_status: 500, latency_ms: 5, zdr_header: null, raw_response: "server error" });
    await d.add("workout_logs", {
      client_uuid: "log-1",
      plan_id: null,
      date: "2026-12-14",
      kind: "prescribed",
      state: "completed",
      started_at: "2026-12-14T09:00:00.000-08:00",
      ended_at: "2026-12-14T10:00:00.000-08:00",
      session_rpe: 8,
      stop_reason: null,
      notes: "Felt strong. refresh-secret-xyz-123"
    });

    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const report = await buildBetaReport(d, new Date(2026, 11, 14, 12));
    expect(fetchSpy).not.toHaveBeenCalled();
    const parsed = JSON.parse(report.json) as Record<string, unknown[]>;
    expect(report.filename).toBe("fitness-ai-beta-report-2026-12-14.json");
    expect(betaReportFilename(new Date(2026, 11, 14))).toBe(report.filename);
    expect(parsed.grok_workout_captures!.length).toBeGreaterThan(0);
    expect(parsed.beta_session_events!.length).toBeGreaterThan(0);
    expect(parsed.debug_log!.length).toBeGreaterThan(0);
    expect(parsed.errors!.length).toBeGreaterThan(0);
    expect(parsed.feedback!.length).toBeGreaterThan(0);
    expect(report.json).not.toContain("refresh-secret-xyz-123");
    expect(report.json).not.toContain("xai-test-key-123456");
  });

  it("catches up the previous day's midnight snapshot once and respects the toggle", async () => {
    const d = await openSeeded();
    const morning = new Date(2026, 11, 16, 7, 30);
    const first = await runMidnightBetaSnapshot(d, morning);
    expect(first).toMatchObject({ created: true, date: "2026-12-15" });
    const again = await runMidnightBetaSnapshot(d, new Date(2026, 11, 16, 18));
    expect(again.created).toBe(false);
    const [a, b] = await Promise.all([runMidnightBetaSnapshot(d, morning), runMidnightBetaSnapshot(d, morning)]);
    expect(a.created || b.created).toBe(false);
    let bundles = await listBetaBundles(d);
    expect(bundles.filter((x) => x.trigger === "midnight" && x.date === "2026-12-15")).toHaveLength(1);

    await setBetaAutoExportSetting(d, "midnight", false);
    const off = await runMidnightBetaSnapshot(d, new Date(2026, 11, 17, 8));
    expect(off).toMatchObject({ created: false, reason: "disabled" });
    bundles = await listBetaBundles(d);
    expect(bundles.some((x) => x.date === "2026-12-16")).toBe(false);
  });

  it("saves a post-workout snapshot unless turned off, and lists saved bundles newest first", async () => {
    const d = await openSeeded();
    const saved = await runPostWorkoutBetaSnapshot(d, new Date(2026, 11, 16, 18));
    expect(saved?.trigger).toBe("post_workout");
    expect(saved?.date).toBe("2026-12-16");
    expect(saved?.filename).toBe("fitness-ai-beta-report-2026-12-16.json");
    expect(JSON.parse(saved!.bundle_json)).toHaveProperty("grok_workout_captures");

    await setBetaAutoExportSetting(d, "post_workout", false);
    expect(await runPostWorkoutBetaSnapshot(d, new Date(2026, 11, 16, 19))).toBeNull();

    await saveManualBetaBundle(d, new Date(2026, 11, 16, 20));
    for (let i = 0; i < BETA_BUNDLE_RETENTION + 3; i++) {
      await saveManualBetaBundle(d, new Date(2026, 11, 17, 0, i));
    }
    const bundles = await listBetaBundles(d);
    expect(bundles).toHaveLength(BETA_BUNDLE_RETENTION);
    expect(bundles[0]!.created_at >= bundles[bundles.length - 1]!.created_at).toBe(true);
  });

  it("keeps beta diagnostics out of backups and across restores, and shows one Export Beta Report button", async () => {
    const d = await openSeeded();
    await saveManualBetaBundle(d, new Date(2026, 11, 16, 20));
    const backup = await exportBackupJson(d);
    const stores = (JSON.parse(backup.json) as { stores: Record<string, unknown> }).stores;
    expect(stores).not.toHaveProperty("grok_workout_captures");
    expect(stores).not.toHaveProperty("beta_export_bundles");
    await restoreFromBackupJson(d, backup.json);
    expect(await listBetaBundles(d)).toHaveLength(1);

    const view = readFileSync(new URL("../ui/settingsView.ts", import.meta.url), "utf8");
    expect(view.split('data-action="export-beta-report"')).toHaveLength(2);
    expect(view).toContain("Daily midnight auto-export");
    expect(view).toContain("Post-workout auto-export");
  });
});
