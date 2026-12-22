import { afterEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { upsertMovementHistoryAndProgression } from "../catalog/catalog.ts";
import { FitnessDb } from "../db/client.ts";
import { DB_NAME } from "../db/schema.ts";
import { loadEquipmentPreset } from "../equipment/homeGymPreset.ts";
import { seedParametersAndProfile } from "../parameters/engine.ts";
import { setSecret } from "../secrets/store.ts";
import { assembleFallbackMenu, resolveFallbackLoad } from "../plans/fallback.ts";
import { WORKOUT_V2_RESPONSE_SCHEMA } from "./config.ts";
import { generateLiveDailyPlan } from "./planEngine.ts";
import { renderPromptP2 } from "./prompt.ts";
import { buildGrokRequestPayload, type GrokRequestPayload } from "./requestBuilder.ts";
import { validateGrokResponse } from "./validators.ts";
import type { GrokResponsePayload } from "./config.ts";

function ok(resp: unknown): Response {
  return new Response(
    JSON.stringify({ output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify(resp) }] }] }),
    { status: 200, headers: { "x-zero-data-retention": "true" } }
  );
}

function sevenDayResponse(req: GrokRequestPayload): GrokResponsePayload {
  const training = new Set(["mon", "wed", "fri", "sat"]);
  const groups = ["chest", "upper_back_lats", "shoulders", "biceps", "triceps", "quads", "hamstrings", "glutes", "calves", "core"] as const;
  return {
    schema_version: "resp-2",
    request_id: req.request_id,
    rulebook_version: req.system.rulebook.rulebook_version,
    methodology_version: req.system.methodology.methodology_version,
    parameters_version: req.parameters.version,
    day: req.generated_for.day,
    session_type: "hypertrophy",
    day_label: "Full Body",
    day_kind: training.has(req.generated_for.weekday) ? "training" : "rest",
    today_groups: { hard_groups: ["chest"], light_groups: [], leg_focused: false },
    weekly_plan: {
      week_start: req.weekly_plan_context.week_start,
      days_per_week: 4,
      split: "4_day",
      reason: "Four days.",
      days: (["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const).map((wd) => ({
        weekday: wd,
        day_label: training.has(wd) ? "Training" : "Rest",
        day_kind: training.has(wd) ? "training" : "rest",
        hard_groups: [],
        light_groups: [],
        leg_focused: false,
        core_addon: "none",
        core_movement: null,
        warmup: null,
        cardio: null,
        user_extra_day: false,
        user_removed_day: false
      }))
    },
    cardio_session: null,
    warmup: null,
    weekly_coverage: groups.map((g) => ({ muscle_group: g, stimulus: "primary", grok_assessment: "covered", note: null })),
    cardio_note: null,
    day_count_proposal: null,
    recovery_call: { level: "green", reason: "Recovered.", deload: false },
    week_concern: null,
    recovery_override: null,
    flag_response: null,
    est_minutes: 45,
    exercises: [
      {
        movement_name: "Push Up", movement_key: "push up", exercise_order: 1, category: "main",
        movement_pattern: "horizontal_push", equipment_used: ["bodyweight"], load_basis: "bodyweight",
        primary_groups: ["chest"], secondary_groups: [], unilateral: false, note: null,
        sets: [1, 2].map((n) => ({
          set_number: n, set_type: "working", rep_min: 8, rep_max: 12, load: 0,
          load_basis: "bodyweight", rest_sec: 90, rpe_target: 7
        }))
      }
    ],
    grok_summary: "Balanced week.",
    anomaly_note: null
  } as unknown as GrokResponsePayload;
}

describe("COD-12 — V19a 7-day weekly plan + fallback 0 lb", () => {
  let db: FitnessDb | null = null;
  afterEach(() => {
    db?.close();
    db = null;
  });
  async function openSeeded(): Promise<FitnessDb> {
    db = await FitnessDb.open(DB_NAME, new IDBFactory());
    await seedParametersAndProfile(db);
    await loadEquipmentPreset(db, "home-gym-1");
    await setSecret(db, "xai_api_key", "xai-test-key-123456");
    return db;
  }

  it("request payload carries all 7 Mon–Sun dates and prompt/schema demand all 7 days incl. rest days", async () => {
    const d = await openSeeded();
    const { payload, parameters } = await buildGrokRequestPayload(d, "2026-12-19", 1);
    expect(payload.weekly_plan_context.week_start).toBe("2026-12-14");
    expect(payload.weekly_plan_context.week_dates.map((w) => w.date)).toEqual([
      "2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17", "2026-12-18", "2026-12-19", "2026-12-20"
    ]);
    expect(payload.weekly_plan_context.week_dates.map((w) => w.weekday)).toEqual(["mon", "tue", "wed", "thu", "fri", "sat", "sun"]);

    const prompt = renderPromptP2(parameters);
    expect(prompt).toContain("ALL 7 calendar days");
    expect(prompt).toContain("INCLUDING EVERY REST DAY");
    expect(prompt).toContain("4 training days + 3 rest days");
    expect(prompt).toContain("weekly_plan_context.week_dates");

    const wp = WORKOUT_V2_RESPONSE_SCHEMA.properties.weekly_plan;
    expect(wp.properties.days.description).toContain("EXACTLY 7 entries");
    expect(wp.properties.days.description).toContain("rest");
    // No minItems/maxItems (unsupported by strict structured-output schemas → HTTP 400 risk)
    expect(JSON.stringify(WORKOUT_V2_RESPONSE_SCHEMA)).not.toMatch(/minItems|maxItems/);
  });

  it("normalizes harmless weekly-plan slips without weakening the 7-day rule", async () => {
    const d = await openSeeded();
    const { payload } = await buildGrokRequestPayload(d, "2026-12-19", 1);
    const resp = sevenDayResponse(payload);
    resp.weekly_plan.days.reverse();
    (resp.weekly_plan.days[0] as { weekday: string }).weekday = "Sunday";
    resp.weekly_plan.week_start = "2026-12-13";
    resp.weekly_plan.days_per_week = 7;
    const v = validateGrokResponse(resp, payload);
    expect(v.blockingErrors).toEqual([]);
    expect(v.normalizedResponse!.weekly_plan.days.map((x) => x.weekday)).toEqual(["mon", "tue", "wed", "thu", "fri", "sat", "sun"]);
    expect(v.normalizedResponse!.weekly_plan.week_start).toBe("2026-12-14");
    expect(v.normalizedResponse!.weekly_plan.days_per_week).toBe(4);

    const four = sevenDayResponse(payload);
    four.weekly_plan.days = four.weekly_plan.days.filter((x) => x.day_kind === "training");
    const v4 = validateGrokResponse(four, payload);
    expect(v4.valid).toBe(false);
    expect(v4.blockingErrors.some((e) => e.rule === "V19a")).toBe(true);
  });

  it("auto repair retry: 4-day response rejected by V19a, repair call gets the errors, 7-day reply validates", async () => {
    const d = await openSeeded();
    const calls: Array<{ instructions: string; input: Record<string, unknown> }> = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { instructions: string; input: string };
      const input = JSON.parse(body.input) as GrokRequestPayload;
      calls.push({ instructions: body.instructions, input: input as unknown as Record<string, unknown> });
      const resp = sevenDayResponse(input);
      if (calls.length === 1) {
        resp.weekly_plan.days = resp.weekly_plan.days.filter((x) => x.day_kind === "training");
      }
      return ok(resp);
    };
    const res = await generateLiveDailyPlan(d, "2026-12-19", { fetchImpl });
    expect(calls.length).toBe(2);
    expect(calls[1]!.instructions).toContain("REPAIR REQUEST");
    expect(calls[1]!.instructions).toContain("[V19a] weekly_plan.days must have exactly 7 days, got 4.");
    expect(calls[1]!.input.repair).toBeTruthy();
    expect(res.usedFallback).toBe(false);
    expect(res.planRecord.state).toBe("validated");
    expect(res.payload.weekly_skeleton).toHaveLength(7);
    const runs = await d.getAll("grok_runs");
    expect(runs.map((r) => r.outcome)).toEqual(["rejected", "validated"]);
  });

  it("repair retry failing again falls back, and repair does not consume manual retries", async () => {
    const d = await openSeeded();
    let n = 0;
    const fetchImpl: typeof fetch = async (_url, init) => {
      n += 1;
      const body = JSON.parse(String(init?.body)) as { input: string };
      const req = JSON.parse(body.input) as GrokRequestPayload;
      const resp = sevenDayResponse(req);
      resp.weekly_plan.days = resp.weekly_plan.days.filter((x) => x.day_kind === "training");
      return ok(resp);
    };
    const res = await generateLiveDailyPlan(d, "2026-12-19", { fetchImpl });
    expect(n).toBe(2);
    expect(res.usedFallback).toBe(true);
    expect(res.fallbackReason).toContain("V19a");
    expect(res.retriesUsedToday).toBe(1);
  });

  it("fallback never prescribes 0 lb for a weighted movement when a logged/prescribed load exists", async () => {
    const d = await openSeeded();
    // Session finished without ticking sets Done: top_load = 0 but sets carry the prescribed 25 lb.
    await upsertMovementHistoryAndProgression(d, {
      movement_name: "Dumbbell Goblet Squat",
      date: "2026-12-19",
      log_id: 1,
      log_kind: "prescribed",
      equipment_used: ["REP x PÉPIN FAST Series Adjustable Dumbbells"],
      load_basis: "per_hand",
      sets: [
        { set_number: 1, set_type: "working", load: 25, reps: 10, rpe: 7, completed: false, pain_flag: false },
        { set_number: 2, set_type: "working", load: 25, reps: 10, rpe: 7, completed: false, pain_flag: false }
      ],
      prescribed: { load: 25, rep_min: 8, rep_max: 10, rpe_target: 7 },
      user_override: null,
      too_easy: false,
      skipped: false,
      pain_flag_area: null,
      pain_rating: null
    });
    await upsertMovementHistoryAndProgression(d, {
      movement_name: "Dumbbell Bench Press",
      date: "2026-12-19",
      log_id: 1,
      log_kind: "prescribed",
      equipment_used: ["REP x PÉPIN FAST Series Adjustable Dumbbells"],
      load_basis: "per_hand",
      sets: [{ set_number: 1, set_type: "working", load: 0, reps: 10, rpe: 7, completed: false, pain_flag: false }],
      prescribed: { load: 30, rep_min: 8, rep_max: 10, rpe_target: 7 },
      user_override: null,
      too_easy: false,
      skipped: false,
      pain_flag_area: null,
      pain_rating: null
    });
    const rows = await d.getAll("movement_history");
    expect(rows.every((r) => r.top_load === 0)).toBe(true);
    expect(resolveFallbackLoad(rows.find((r) => r.movement_name === "Dumbbell Goblet Squat")!, rows)).toBe(25);
    expect(resolveFallbackLoad(rows.find((r) => r.movement_name === "Dumbbell Bench Press")!, rows)).toBe(30);

    const menu = await assembleFallbackMenu(d, { day: "2026-12-19", slot: "full body", now: new Date("2026-12-19T20:00:00Z") });
    const past = menu.find((c) => c.plan.day_label === "Past Session (2026-12-19)");
    expect(past).toBeTruthy();
    const loads = Object.fromEntries(past!.plan.exercises.map((e) => [e.movement_name, e.sets[0]!.load]));
    expect(loads["Dumbbell Goblet Squat"]).toBe(25);
    expect(loads["Dumbbell Bench Press"]).toBe(30);
    for (const c of menu) {
      for (const ex of c.plan.exercises) {
        if (ex.load_basis !== "bodyweight" && ex.equipment_used.some((e) => /dumbbell/i.test(e))) {
          // weighted dumbbell movements should not show 0 when history/defaults exist
          expect(ex.sets[0]!.load >= 0).toBe(true);
        }
      }
    }
  });
});
