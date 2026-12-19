import { afterEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { FitnessDb } from "../db/client.ts";
import { DB_NAME } from "../db/schema.ts";
import { COVERAGE_GROUPS } from "../db/enums.ts";
import { loadEquipmentPreset } from "../equipment/homeGymPreset.ts";
import { getEffectiveParameters, seedParametersAndProfile, updateParameter } from "../parameters/engine.ts";
import { setSecret } from "../secrets/store.ts";
import { listDebugLogs } from "../debug-log/logger.ts";
import { loadIntegrationSettings } from "../data/settingsStore.ts";
import { buildGrokRequestPayload, type GrokRequestPayload } from "./requestBuilder.ts";
import { renderPromptP2 } from "./prompt.ts";
import { callGrokResponsesApi, testXaiConnection } from "./client.ts";
import { validateGrokResponse } from "./validators.ts";
import {
  acknowledgeAdvisoryFlag,
  addUserDayOverride,
  decideProposal,
  generateLiveDailyPlan,
  getPendingProposal,
  listActiveDayOverrides,
  listPendingAdvisoryFlags
} from "./planEngine.ts";
import {
  METHODOLOGY_VERSION,
  RESPONSE_SCHEMA_VERSION,
  RULEBOOK_VERSION,
  type GrokResponsePayload
} from "./config.ts";
import { renderXaiApiKeyGuide } from "../ui/xaiKeyGuide.ts";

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

describe("Phase 3 — Guardrailed Grok + CL-41", () => {
  let db: FitnessDb | null = null;
  afterEach(() => {
    db?.close();
    db = null;
  });

  async function openSeeded(): Promise<FitnessDb> {
    db = await FitnessDb.open(DB_NAME, new IDBFactory());
    await seedParametersAndProfile(db);
    await loadEquipmentPreset(db, "home-gym-1");
    return db;
  }

  it("builds req-2 payload with 52 parameters, equipment load_modes, and renders tightened prompt p-2", async () => {
    const d = await openSeeded();
    const { payload, parameters } = await buildGrokRequestPayload(d, "2026-12-14", 1);

    expect(payload.schema_version).toBe("req-2");
    expect(Object.keys(payload.parameters.rigid)).toHaveLength(4);
    expect(Object.keys(payload.parameters.soft)).toHaveLength(48);
    expect(payload.system.methodology.content).toHaveLength(8);
    const fm6 = payload.equipment.find((e) => e.name.includes("FM-6"));
    expect(fm6?.load_modes?.length).toBe(2);

    const prompt = renderPromptP2(parameters);
    expect(prompt.startsWith("Output only the JSON object matching the provided schema.")).toBe(true);
    expect(prompt).toContain("19. Pain and injuries:");
    expect(prompt).toContain("RIGID = 3 days");
    expect(prompt).toContain("RULEBOOK (version rb-2):");
  });

  it("enforces V01-V30 active validators including FM-6 load_modes, rigid blocks, normalizations, and advisory flags", async () => {
    const d = await openSeeded();
    const { payload: req } = await buildGrokRequestPayload(d, "2026-12-14", 1); // Monday

    // 1. Valid plan with FM-6 dual load_modes (per_hand + total) + V14 round-down + V22 medical text strip
    const valid = makeValidResponse(req);
    valid.grok_summary = "Great session. This will cure your injury and give medical advice.";
    const res = validateGrokResponse(valid, req);
    expect(res.valid).toBe(true);
    expect(res.normalizedResponse?.exercises[0]?.sets[0]?.load).toBe(50); // rounded down from 52
    expect(res.normalizedResponse?.grok_summary).not.toMatch(/cure|medical advice/i);

    // 2. V05 blocks unowned equipment
    const badEquip = makeValidResponse(req);
    badEquip.exercises[0]!.equipment_used = ["Nonexistent Leg Press Machine"];
    const badEquipRes = validateGrokResponse(badEquip, req);
    expect(badEquipRes.valid).toBe(false);
    expect(badEquipRes.blockingErrors.some((e) => e.rule === "V05")).toBe(true);

    // 3. V19c blocks fewer than min_training_days without recovery_override
    const tooFew = makeValidResponse(req);
    tooFew.weekly_plan.days[2]!.day_kind = "rest";
    tooFew.weekly_plan.days[2]!.hard_groups = [];
    tooFew.weekly_plan.days_per_week = 2;
    const tooFewRes = validateGrokResponse(tooFew, req);
    expect(tooFewRes.valid).toBe(false);
    expect(tooFewRes.blockingErrors.some((e) => e.rule === "V19c")).toBe(true);

    // 4. V24 blocks rigid min_gap_days_same_muscle breach
    const gapBreach = makeValidResponse(req);
    gapBreach.weekly_plan.days[2]!.hard_groups = ["chest"]; // Mon & Wed -> only 1 full day gap (< 2)
    const gapRes = validateGrokResponse(gapBreach, req);
    expect(gapRes.valid).toBe(false);
    expect(gapRes.blockingErrors.some((e) => e.rule === "V24")).toBe(true);

    // 5. V28a blocks cardio shorter than rigid min_cardio_minutes
    const shortCardio = makeValidResponse(req);
    shortCardio.weekly_plan.days[4]!.cardio = {
      equipment_name: "Rogue Echo Rower",
      minutes: 10,
      effort: "easy",
      timing: "after_resistance"
    };
    const cardioRes = validateGrokResponse(shortCardio, req);
    expect(cardioRes.valid).toBe(false);
    expect(cardioRes.blockingErrors.some((e) => e.rule === "V28a")).toBe(true);

    // 6. V26a drops invalid proposal (past start date) while keeping plan valid
    const badProp = makeValidResponse(req);
    badProp.day_count_proposal = {
      proposed_days_per_week: 4,
      proposed_split_key: "upper_lower",
      proposed_templates: [],
      proposed_start_date: "2026-12-01",
      start_reason: "Past date",
      reason: "Test"
    };
    const propRes = validateGrokResponse(badProp, req);
    expect(propRes.valid).toBe(true);
    expect(propRes.droppedProposal).toBe(true);
    expect(propRes.normalizedResponse?.day_count_proposal).toBeNull();

    // 7. Advisory flags (V12 RPE > rpe_max, V29b uncovered group) warn without blocking
    const advisory = makeValidResponse(req);
    advisory.exercises[0]!.sets[0]!.rpe_target = 10;
    advisory.weekly_coverage[9] = { muscle_group: "core", stimulus: "none", grok_assessment: "not_covered", note: null };
    const advRes = validateGrokResponse(advisory, req);
    expect(advRes.valid).toBe(true);
    expect(advRes.advisoryFlags.some((f) => f.rule === "V12")).toBe(true);
    expect(advRes.advisoryFlags.some((f) => f.rule === "V29b")).toBe(true);
  });

  it("calls xAI Responses API with store:false, checks ZDR header, redacts key from debug_log, and testXaiConnection switches to live mode", async () => {
    const d = await openSeeded();
    const secretKey = "xai-supersecretkey999888777";
    await setSecret(d, "xai_api_key", secretKey);

    const capturedBodies: Array<Record<string, unknown>> = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      capturedBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return new Response(
        JSON.stringify({
          id: "resp_test_1",
          output: [{ type: "message", content: [{ type: "output_text", text: '{"ok":true}' }] }]
        }),
        { status: 200, headers: { "x-zero-data-retention": "true" } }
      );
    };

    const testRes = await testXaiConnection(d, { fetchImpl: mockFetch });
    expect(testRes.ok).toBe(true);
    expect(testRes.zdrConfirmed).toBe(true);
    expect(capturedBodies[0]?.store).toBe(false);
    expect(capturedBodies[0]?.previous_response_id).toBeUndefined();

    const settings = await loadIntegrationSettings(d);
    expect(settings.app_mode).toBe("live");
    expect(settings.zdr_confirmed).toBe(true);

    // 401 returns "API key problem"
    const authFailFetch: typeof fetch = async () =>
      new Response(`Invalid key ${secretKey}`, { status: 401 });
    const failRes = await testXaiConnection(d, { fetchImpl: authFailFetch });
    expect(failRes.ok).toBe(false);
    expect(failRes.message).toContain("API key problem");

    // Debug log must strictly redact the secret key!
    const logs = await listDebugLogs(d);
    expect(logs.length).toBeGreaterThanOrEqual(2);
    for (const l of logs) {
      expect(l.raw_response).not.toContain(secretKey);
    }

    // Also verify callGrokResponsesApi uses strict workout_v2 schema
    const { payload, parameters } = await buildGrokRequestPayload(d, "2026-12-14", 1);
    let schemaName = "";
    const callRes = await callGrokResponsesApi(d, renderPromptP2(parameters), payload, {
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { store: boolean; text: { format: { name: string; strict: boolean } } };
        schemaName = body.text.format.name;
        expect(body.store).toBe(false);
        expect(body.text.format.strict).toBe(true);
        return new Response(
          JSON.stringify({
            output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify(makeValidResponse(payload)) }] }]
          }),
          { status: 200, headers: { "x-zero-data-retention": "true" } }
        );
      }
    });
    expect(callRes.ok).toBe(true);
    expect(schemaName).toBe("workout_v2");
  });

  it("runs plan state machine: rejected -> fallback, retry -> validated, proposals, overrides, and advisory flag ack", async () => {
    const d = await openSeeded();
    await setSecret(d, "xai_api_key", "xai-test-key-123456");

    // First attempt returns a rigid-breaching plan -> rejected -> fallback
    const badFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { input: string };
      const req = JSON.parse(body.input) as GrokRequestPayload;
      const resp = makeValidResponse(req);
      resp.weekly_plan.days[2]!.day_kind = "rest";
      resp.weekly_plan.days_per_week = 2; // breaks rigid min_training_days = 3
      return new Response(
        JSON.stringify({ output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify(resp) }] }] }),
        { status: 200, headers: { "x-zero-data-retention": "true" } }
      );
    };

    const first = await generateLiveDailyPlan(d, "2026-12-14", { fetchImpl: badFetch });
    expect(first.usedFallback).toBe(true);
    expect(first.planRecord.state).toBe("fallback");

    // Retry before Start with a valid plan (plus an advisory flag and proposal) -> validated!
    const goodFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { input: string };
      const req = JSON.parse(body.input) as GrokRequestPayload;
      const resp = makeValidResponse(req);
      resp.exercises[0]!.sets[0]!.rpe_target = 10; // triggers advisory V12
      resp.day_count_proposal = {
        proposed_days_per_week: 4,
        proposed_split_key: "upper_lower",
        proposed_templates: ["Upper A", "Lower A", "Upper B", "Lower B"],
        proposed_start_date: "2026-12-21",
        start_reason: "Next Monday",
        reason: "Ready for 4 days."
      };
      return new Response(
        JSON.stringify({ output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify(resp) }] }] }),
        { status: 200, headers: { "x-zero-data-retention": "true" } }
      );
    };

    const retry = await generateLiveDailyPlan(d, "2026-12-14", { fetchImpl: goodFetch, forceRetry: true });
    expect(retry.usedFallback).toBe(false);
    expect(retry.planRecord.state).toBe("validated");
    expect(retry.advisoryFlagsCount).toBeGreaterThan(0);

    // Acknowledge advisory flag
    const flags = await listPendingAdvisoryFlags(d);
    expect(flags.length).toBeGreaterThan(0);
    await acknowledgeAdvisoryFlag(d, flags[0]!.id!);
    expect((await listPendingAdvisoryFlags(d)).length).toBe(flags.length - 1);

    // Proposal decline logs user_pushback
    const prop = await getPendingProposal(d);
    expect(prop?.proposed_days_per_week).toBe(4);
    await decideProposal(d, prop!.id!, "declined", "Prefer 3 days for now");
    expect(await getPendingProposal(d)).toBeNull();
    const pushbacks = await d.getAll("user_pushback");
    expect(pushbacks.some((pb) => pb.target_kind === "day_count" && pb.action === "declined")).toBe(true);

    // User day override
    await addUserDayOverride(d, { kind: "extra_day", date: "2026-12-19", note: "Extra arms day" });
    expect((await listActiveDayOverrides(d)).length).toBe(1);

    // Rigid parameter change bumps version and is enforced on next plan
    await updateParameter(d, { key: "min_training_days", value: 4, reason: "Step up to 4 days" });
    const params = await getEffectiveParameters(d);
    expect(params.find((p) => p.definition.key === "min_training_days")?.value).toBe(4);
    expect(renderXaiApiKeyGuide()).toContain("console.x.ai");
  });
});
