import { afterEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { FitnessDb } from "../db/client.ts";
import { DB_NAME } from "../db/schema.ts";
import { loadEquipmentPreset } from "../equipment/homeGymPreset.ts";
import { getEffectiveParameters, seedParametersAndProfile } from "../parameters/engine.ts";
import {
  getSessionWarmup,
  loadWorkoutSession,
  markSessionWarmupDone,
  startWorkoutSession
} from "../logging/logger.ts";
import { applyFallbackWarmupOpener, assembleFallbackMenu } from "../plans/fallback.ts";
import type { WorkoutPlanPayload } from "../plans/types.ts";
import { renderWorkoutView } from "../ui/workoutView.ts";
import { movementKey, showCard } from "../ui/workoutWheel.ts";
import type { AppState } from "../ui/state.ts";
import { renderPromptP2 } from "./prompt.ts";
import { buildGrokRequestPayload, type GrokRequestPayload } from "./requestBuilder.ts";
import { validateGrokResponse } from "./validators.ts";
import type { GrokResponsePayload } from "./config.ts";

function settings(cardio: string | null, maxWarmup = 10) {
  return {
    cardioEquipmentName: cardio,
    maxWarmupMinutes: maxWarmup,
    warmupMinSets: 1,
    warmupMaxPct: 50,
    warmupFromLoadLb: 30
  };
}

function liftingPlan(load: number, tier: WorkoutPlanPayload["fallback_tier"] = "safe_standard"): WorkoutPlanPayload {
  return {
    source: "fallback",
    fallback_tier: tier,
    day: "2026-12-19",
    goal_type: "hypertrophy",
    session_type: "hypertrophy",
    day_label: "Safe Standard — PUSH",
    day_kind: "training",
    today_target: null,
    fallback_slot: "push",
    hard_groups: ["chest"],
    est_minutes: 30,
    warmup: null,
    cardio_session: null,
    exercises: [
      {
        movement_name: "Dumbbell Bench Press",
        movement_key: "dumbbell bench press",
        exercise_order: 1,
        category: "main",
        movement_pattern: "horizontal_push",
        equipment_used: ["Adjustable Dumbbells"],
        load_basis: "per_hand",
        primary_groups: ["chest"],
        secondary_groups: [],
        unilateral: false,
        note: null,
        sets: [1, 2, 3].map((n) => ({
          set_number: n,
          set_type: "working" as const,
          rep_min: 8,
          rep_max: 12,
          load,
          load_basis: "per_hand" as const,
          rest_sec: 90,
          rpe_target: 7
        }))
      }
    ],
    grok_summary: "Push."
  };
}

function grokPush(req: GrokRequestPayload, warmup: { equipment_name: string; minutes: number } | null): GrokResponsePayload {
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
      days: (["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const).map((wd, i) => {
        const training = i % 2 === 0;
        return {
          weekday: wd,
          day_label: training ? "Training" : "Rest",
          day_kind: training ? "training" : "rest",
          hard_groups: [],
          light_groups: [],
          leg_focused: false,
          core_addon: "none",
          core_movement: null,
          warmup: training ? warmup : null,
          cardio: null,
          user_extra_day: false,
          user_removed_day: false
        };
      })
    },
    cardio_session: null,
    warmup,
    weekly_coverage: groups.map((g) => ({ muscle_group: g, stimulus: "primary", grok_assessment: "covered", note: null })),
    cardio_note: null,
    day_count_proposal: null,
    recovery_call: { level: "green", reason: "Recovered.", deload: false },
    week_concern: null,
    recovery_override: null,
    flag_response: null,
    est_minutes: 60,
    exercises: [
      {
        movement_name: "Push Up",
        movement_key: "push up",
        exercise_order: 1,
        category: "main",
        movement_pattern: "horizontal_push",
        equipment_used: ["bodyweight"],
        primary_groups: ["chest"],
        secondary_groups: [],
        unilateral: false,
        note: null,
        sets: [
          { set_number: 1, set_type: "warmup", rep_min: 8, rep_max: 10, load: 0, load_basis: "bodyweight", rest_sec: 45, rpe_target: 4 },
          { set_number: 2, set_type: "working", rep_min: 8, rep_max: 12, load: 0, load_basis: "bodyweight", rest_sec: 90, rpe_target: 7 }
        ]
      }
    ],
    grok_summary: "Push day.",
    anomaly_note: null
  } as unknown as GrokResponsePayload;
}

describe("CL-58 required initial warm-up opener on major workout days", () => {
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

  it("prompt requires an initial warm-up opener on every major resistance day with both options and weekly consistency", async () => {
    const d = await openSeeded();
    const prompt = renderPromptP2(await getEffectiveParameters(d));
    expect(prompt).toContain("REQUIRED INITIAL WARM-UP (CL-58)");
    expect(prompt).toContain("MUST open with an initial warm-up");
    expect(prompt).toContain("NOT rest days, cardio-only days, stretching/mobility-only/recovery days, or a dedicated Core & Mobility day");
    expect(prompt).toContain("(A) PREFERRED when the user owns cardio equipment (e.g. Rogue Echo Rower)");
    expect(prompt).toContain('{equipment_name: "Rogue Echo Rower", minutes: 5}');
    expect(prompt).toContain("minutes strictly > 0 and <= parameters.rigid.max_warmup_minutes");
    expect(prompt).toContain("at least parameters.soft.warmup_min_sets");
    expect(prompt).toContain('set_type "warmup"');
    expect(prompt).toContain("parameters.soft.warmup_max_pct_of_working_load");
    expect(prompt).toContain("parameters.soft.warmup_from_load_lb");
    expect(prompt).toContain("(B) When no cardio equipment is owned");
    expect(prompt).toContain("set warmup: null and include lighter muscle-specific warm-up sets");
    expect(prompt).toContain("WEEKLY CONSISTENCY: today's entry in weekly_plan.days must carry the SAME warmup value as today's top-level warmup");
    expect(prompt).not.toContain("(b) optional warm-up");
  });

  it("fallback opener: cardio equipment gives a 5 min warm-up (clamped) plus a lighter warm-up set on the opening main lift", () => {
    const out = applyFallbackWarmupOpener(liftingPlan(40), settings("Rogue Echo Rower"));
    expect(out.warmup).toEqual({ equipment_name: "Rogue Echo Rower", minutes: 5 });
    const sets = out.exercises[0]!.sets;
    expect(sets.map((s) => s.set_type)).toEqual(["warmup", "working", "working", "working"]);
    expect(sets.map((s) => s.set_number)).toEqual([1, 2, 3, 4]);
    expect(sets[0]!.load).toBeLessThanOrEqual(20);
    expect(sets[0]!.load).toBeGreaterThan(0);

    const clamped = applyFallbackWarmupOpener(liftingPlan(40), settings("Rogue Echo Rower", 3));
    expect(clamped.warmup?.minutes).toBe(3);

    const light = applyFallbackWarmupOpener(liftingPlan(20), settings("Rogue Echo Rower"));
    expect(light.warmup?.minutes).toBe(5);
    expect(light.exercises[0]!.sets.every((s) => s.set_type === "working")).toBe(true);

    const noCardio = applyFallbackWarmupOpener(liftingPlan(40), settings(null));
    expect(noCardio.warmup).toBeNull();
    expect(noCardio.exercises[0]!.sets[0]!.set_type).toBe("warmup");
  });

  it("fallback opener leaves mobility and rest fallbacks alone", () => {
    const mob = { ...liftingPlan(40, "mobility_recovery"), session_type: "mobility" as const };
    expect(applyFallbackWarmupOpener(mob, settings("Rogue Echo Rower")).warmup).toBeNull();
    const rest = { ...liftingPlan(40, "rest_day"), day_kind: "rest" as const, session_type: "rest" as const };
    const r = applyFallbackWarmupOpener(rest, settings("Rogue Echo Rower"));
    expect(r.warmup).toBeNull();
    expect(r.exercises[0]!.sets[0]!.set_type).toBe("working");
  });

  it("assembled fallback menu for the home gym opens major resistance days with a cardio warm-up", async () => {
    const d = await openSeeded();
    const equip = await d.getAll("equipment");
    const cardio = equip.find((e) => e.is_cardio);
    expect(cardio).toBeDefined();
    const menu = await assembleFallbackMenu(d, { day: "2026-12-19", slot: "push" });
    const major = menu.filter((c) => c.plan.day_kind === "training" && c.tier !== "mobility_recovery" && c.plan.exercises.length > 0);
    expect(major.length).toBeGreaterThan(0);
    for (const c of major) {
      expect(c.plan.warmup).not.toBeNull();
      expect(c.plan.warmup!.minutes).toBeGreaterThan(0);
      expect(c.plan.warmup!.minutes).toBeLessThanOrEqual(10);
      expect(c.plan.warmup!.equipment_name).toBe(cardio!.name);
    }
  });

  it("V28a passes cleanly for a major day with a 5 min rower warm-up consistent across today and weekly_plan", async () => {
    const d = await openSeeded();
    const { payload } = await buildGrokRequestPayload(d, "2026-12-14", 1);
    const resp = grokPush(payload, { equipment_name: "Rogue Echo Rower", minutes: 5 });
    const v = validateGrokResponse(resp, payload);
    expect(v.blockingErrors).toEqual([]);
    expect([...v.blockingErrors, ...v.advisoryFlags].filter((f) => f.rule === "V28a")).toEqual([]);

    const tooLong = validateGrokResponse(grokPush(payload, { equipment_name: "Rogue Echo Rower", minutes: 25 }), payload);
    expect(tooLong.blockingErrors.some((e) => e.rule === "V28a")).toBe(true);
  });

  it("active workout shows the warm-up opener as the first card, logs it as kind warmup, and labels warm-up sets", async () => {
    const d = await openSeeded();
    const plan = applyFallbackWarmupOpener(liftingPlan(40), settings("Rogue Echo Rower"));
    const session = await startWorkoutSession(d, { plan_id: null, date: "2026-12-19", kind: "fallback", plan });
    const before = await getSessionWarmup(d, session.log.id!);
    expect(before.warmup).toEqual({ equipment_name: "Rogue Echo Rower", minutes: 5 });
    expect(before.done).toBe(false);

    const state = {
      db: d,
      activeSession: session,
      workoutWheel: { logId: null, key: null, selectorOpen: false }
    } as unknown as AppState;
    const opener = await renderWorkoutView(state);
    expect(opener).toContain("data-workout-warmup");
    expect(opener).toContain("Rogue Echo Rower");
    expect(opener).toContain("5 min");
    expect(opener).toContain("Mark Warm-up Done");
    expect(state.workoutWheel.key).toBe("w:0");
    showCard(state.workoutWheel, session, movementKey(session.movements[0]!.movement.id));
    const html = await renderWorkoutView(state);
    expect(html).toContain('data-set-type="warmup">Warm-up<');
    expect(html).toContain('data-set-type="working">Working<');
    expect(html).not.toContain(">warmup ·");

    await markSessionWarmupDone(d, session.log.id!);
    await markSessionWarmupDone(d, session.log.id!);
    const rows = await d.getAll("logged_cardio");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ log_id: session.log.id, kind: "warmup", equipment_name: "Rogue Echo Rower", minutes: 5 });
    state.activeSession = await loadWorkoutSession(d, session.log.id!);
    showCard(state.workoutWheel, state.activeSession, "w:0");
    const after = await renderWorkoutView(state);
    expect(after).toContain("✓ Done");
    expect(after).toContain("Undo Warm-up Done");
    expect(after).not.toContain("Mark Warm-up Done");
  });
});
