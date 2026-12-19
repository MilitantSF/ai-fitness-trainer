import { afterEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { FitnessDb } from "../db/client.ts";
import { DB_NAME } from "../db/schema.ts";
import { loadEquipmentPreset } from "../equipment/homeGymPreset.ts";
import { getEffectiveParameters, seedParametersAndProfile } from "../parameters/engine.ts";
import { setSecret } from "../secrets/store.ts";
import { generateLiveDailyPlan } from "./planEngine.ts";
import { normalizeLiveResponseOrder } from "./normalize.ts";
import { renderPromptP2 } from "./prompt.ts";
import { buildGrokRequestPayload, type GrokRequestPayload } from "./requestBuilder.ts";
import { validateGrokResponse } from "./validators.ts";
import type { GrokResponseExercise, GrokResponsePayload } from "./config.ts";

function ok(resp: unknown): Response {
  return new Response(
    JSON.stringify({ output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify(resp) }] }] }),
    { status: 200, headers: { "x-zero-data-retention": "true" } }
  );
}

function ex(
  name: string,
  order: number,
  category: "main" | "accessory",
  pattern: string,
  primary: GrokResponseExercise["primary_groups"]
): GrokResponseExercise {
  return {
    movement_name: name,
    movement_key: name.toLowerCase(),
    exercise_order: order,
    category,
    movement_pattern: pattern,
    equipment_used: ["bodyweight"],
    primary_groups: primary,
    secondary_groups: [],
    unilateral: false,
    note: null,
    sets: [{ set_number: 1, set_type: "working", rep_min: 8, rep_max: 12, load: 0, load_basis: "bodyweight", rest_sec: 90, rpe_target: 7 }]
  };
}

function pushResponse(req: GrokRequestPayload): GrokResponsePayload {
  const groups = ["chest", "upper_back_lats", "shoulders", "biceps", "triceps", "quads", "hamstrings", "glutes", "calves", "core"] as const;
  return {
    schema_version: "resp-2",
    request_id: req.request_id,
    rulebook_version: req.system.rulebook.rulebook_version,
    methodology_version: req.system.methodology.methodology_version,
    parameters_version: req.parameters.version,
    day: req.generated_for.day,
    session_type: "hypertrophy",
    day_label: "Push",
    day_kind: "training",
    today_groups: { hard_groups: ["chest", "shoulders", "triceps"], light_groups: [], leg_focused: false },
    weekly_plan: {
      week_start: req.weekly_plan_context.week_start,
      days_per_week: 4,
      split: "4_day",
      reason: "Four days.",
      days: (["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const).map((wd, i) => ({
        weekday: wd,
        day_label: i % 2 === 0 ? "Training" : "Rest",
        day_kind: i % 2 === 0 ? "training" : "rest",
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
    est_minutes: 60,
    // Interleaved muscle-by-muscle Push: main, accessory, main, accessory, core (accessory)
    exercises: [
      ex("Push Up", 1, "main", "horizontal_push", ["chest"]),
      ex("Chest Fly", 2, "accessory", "horizontal_push", ["chest"]),
      ex("Pike Push Up", 3, "main", "vertical_push", ["shoulders"]),
      ex("Lateral Raise", 4, "accessory", "lateral_raise", ["shoulders"]),
      ex("Dead Bug", 5, "accessory", "anti_extension", ["core"])
    ],
    grok_summary: "Push day.",
    anomaly_note: null
  } as unknown as GrokResponsePayload;
}

describe("CL-57 order main movements before accessory movements", () => {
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

  it("prompt requires all main movements before any accessory, even with 2 per muscle", async () => {
    const d = await openSeeded();
    const prompt = renderPromptP2(await getEffectiveParameters(d));
    expect(prompt).toContain("CL-57 ORDERING");
    expect(prompt).toContain('ALL exercises with category "main" MUST appear before ANY exercise with category "accessory"');
    expect(prompt).toContain("NEVER interleave muscle-by-muscle");
    expect(prompt).toContain(
      "Bench Press (main), Incline Dumbbell Press (main), Dumbbell Overhead Press (main), THEN Lateral Raise (accessory), Triceps Pushdown (accessory), Overhead Triceps Extension (accessory), then core"
    );
  });

  it("normalizer stable-sorts an interleaved Push workout and V23 passes with zero notes", async () => {
    const d = await openSeeded();
    const { payload } = await buildGrokRequestPayload(d, "2026-12-14", 1);
    const raw = pushResponse(payload);

    // V23 itself is unchanged: the raw interleaved payload still raises the advisory.
    const rawV = validateGrokResponse(raw, payload);
    expect(rawV.advisoryFlags.some((f) => f.rule === "V23")).toBe(true);

    const { value, normalizations } = normalizeLiveResponseOrder(raw);
    expect(normalizations).toHaveLength(1);
    const sorted = (value as GrokResponsePayload).exercises;
    expect(sorted.map((e) => e.movement_name)).toEqual(["Push Up", "Pike Push Up", "Chest Fly", "Lateral Raise", "Dead Bug"]);
    expect(sorted.map((e) => e.category)).toEqual(["main", "main", "accessory", "accessory", "accessory"]);
    expect(sorted.map((e) => e.exercise_order)).toEqual([1, 2, 3, 4, 5]);
    expect(raw.exercises.map((e) => e.movement_name)[1]).toBe("Chest Fly"); // input not mutated

    const v = validateGrokResponse(value, payload);
    expect(v.blockingErrors).toEqual([]);
    expect(v.advisoryFlags.filter((f) => f.rule === "V23")).toEqual([]);
  });

  it("normalizer leaves an already-ordered session untouched", async () => {
    const d = await openSeeded();
    const { payload } = await buildGrokRequestPayload(d, "2026-12-14", 1);
    const ordered = normalizeLiveResponseOrder(pushResponse(payload)).value;
    const again = normalizeLiveResponseOrder(ordered);
    expect(again.normalizations).toEqual([]);
    expect(again.value).toBe(ordered);
  });

  it("live plan engine reorders an interleaved Grok Push response before validation", async () => {
    const d = await openSeeded();
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { input: string };
      const req = JSON.parse(body.input) as GrokRequestPayload;
      return ok(pushResponse(req));
    };
    const res = await generateLiveDailyPlan(d, "2026-12-14", { fetchImpl });
    expect(res.usedFallback).toBe(false);
    expect(res.planRecord.state).toBe("validated");
    const flags = await d.getAll("validator_flags");
    expect(flags.filter((f) => (f as { rule?: string }).rule === "V23")).toEqual([]);
    const stored = JSON.stringify(res.planRecord);
    expect(stored.indexOf("Pike Push Up")).toBeGreaterThan(-1);
    expect(stored.indexOf("Pike Push Up")).toBeLessThan(stored.indexOf("Chest Fly"));
  });
});
