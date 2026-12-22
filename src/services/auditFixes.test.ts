import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { FitnessDb } from "../db/client.ts";
import { DB_NAME } from "../db/schema.ts";
import { seedParametersAndProfile } from "../parameters/engine.ts";
import { loadEquipmentPreset } from "../equipment/homeGymPreset.ts";
import { availableLoads, barbellTotals, nextLoad, type LoadEquipment } from "../equipment/loads.ts";
import { buildInjuryPolicy, injuryActionForMovement, painAction } from "../injuries/policy.ts";
import { firstWorkingSet } from "../plans/sets.ts";
import { isStretchOnlyPlan } from "../plans/movementMeta.ts";
import { isRestDayPayload, isStretchingSessionPayload } from "../plans/stretching.ts";
import { hardAndLightGroups, loadTrainingHistory } from "../plans/trainingHistory.ts";
import { assembleFallbackMenu } from "../plans/fallback.ts";
import { getOrCreateDailyFixturePlan } from "../plans/fixtures.ts";
import { loadWeekSchedule } from "../plans/schedule.ts";
import { finishWorkoutSession, getSessionCardio, startWorkoutSession, upsertLoggedSet } from "../logging/logger.ts";
import { loadPersonalRecords } from "./personalRecords.ts";
import { addUserDayOverride } from "../grok/planEngine.ts";
import type { PlannedExercise, WorkoutPlanPayload } from "../plans/types.ts";

const MON = "2026-12-14";
const bar = { name: "Barbell 45 lb", load_basis: "total", load_options_lb: null, bar_weight_lb: 45 } as LoadEquipment;
const plates = {
  name: "Bumper Plates", load_basis: "total", load_options_lb: [10, 25, 45],
  plate_pairs: { "10": 1, "25": 1, "45": 2 }
} as unknown as LoadEquipment;
const bells = { name: "Dumbbells", load_basis: "per_hand", load_options_lb: [10, 15, 20, 25, 30] } as LoadEquipment;

const set = (n: number, type: string, load: number, rpe = 7) => ({
  set_number: n, set_type: type, rep_min: 8, rep_max: 10, load, load_basis: "per_hand", rest_sec: type === "warmup" ? 45 : 120, rpe_target: rpe
});
const lift = (name: string, sets: unknown[], over: Partial<PlannedExercise> = {}) =>
  ({
    movement_name: name, movement_key: name.toLowerCase(), exercise_order: 1, category: "main", movement_pattern: "horizontal_push",
    equipment_used: ["Dumbbells"], load_basis: "per_hand", primary_groups: ["chest"], secondary_groups: [], unilateral: false, note: null, sets, ...over
  }) as unknown as PlannedExercise;

describe("loads", () => {
  it("builds barbell totals from the bar and plate pairs", () => {
    const t = barbellTotals(bar, [plates])!;
    expect(t.totals).toEqual(expect.arrayContaining([45, 65, 95, 115, 135, 155, 185, 225]));
    expect(t.totals).not.toContain(100);
    expect(availableLoads([bar], "total", [bar, plates])!.options).toContain(135);
  });

  it("moves up to the next weight that exists, even past the step percent", () => {
    // 5% over 20 lb is 21 lb, which nobody owns.
    expect(nextLoad(20, 5, [bells], "per_hand", [bells])).toBe(25);
    expect(nextLoad(135, 5, [bar], "total", [bar, plates])).toBe(155);
  });

  it("gives one dumbbell used as a total its own weights", () => {
    expect(availableLoads([bells], "total", [bells])!.options).toEqual(expect.arrayContaining([10, 20]));
  });
});

describe("injury policy", () => {
  it("avoids at 1-6, modifies at 7-8, clears at 9-10", () => {
    expect([1, 6, 7, 8, 9, 10].map(painAction)).toEqual(["avoid", "avoid", "modify", "modify", "clear", "clear"]);
  });
  it("holds back movements that load a hurt knee and leaves others alone", () => {
    const policy = buildInjuryPolicy([
      { body_area: "knee_l", severity: "severe", status: "active", rating_history: [] } as never
    ]);
    expect(injuryActionForMovement(policy, "squat", "Back Squat")).toBe("avoid");
    expect(injuryActionForMovement(policy, "horizontal_push", "Bench Press")).toBe("clear");
  });
});

describe("what counts as hard", () => {
  it("needs a main lift with 2 or more working sets at RPE 7", () => {
    const m = (category: string, rpes: number[]) => [{ category, primary: ["chest"], secondary: ["triceps"], working_rpes: rpes }] as never;
    expect(hardAndLightGroups(m("main", [7, 7]), []).hard).toEqual(["chest"]);
    expect(hardAndLightGroups(m("main", [6, 6]), []).hard).toEqual([]);
    expect(hardAndLightGroups(m("main", [8]), []).hard).toEqual([]);
  });
});

describe("rest, stretching and Core & Mobility days", () => {
  const plan = (o: Partial<WorkoutPlanPayload>) => ({ exercises: [lift("Dead Bug", [])], hard_groups: [], ...o }) as WorkoutPlanPayload;
  it("treats Core & Mobility as training and stretching as optional", () => {
    const core = plan({ session_type: "mobility", day_kind: "training", today_target: "core", hard_groups: ["core"] });
    expect(isStretchingSessionPayload(core)).toBe(false);
    expect(isStretchOnlyPlan(core)).toBe(false);
    expect(isStretchingSessionPayload(plan({ session_type: "mobility", day_kind: "rest" }))).toBe(true);
  });
  it("does not call a cardio-only day a rest day", () => {
    const cardio = { equipment_name: "Rower", minutes: 20, effort: "easy", timing: "own_session" } as never;
    expect(isRestDayPayload(plan({ day_kind: "cardio_only", session_type: "cardio", exercises: [], cardio_session: cardio }))).toBe(false);
    expect(isRestDayPayload(plan({ day_kind: "rest", session_type: "rest", exercises: [] }))).toBe(true);
  });
});

describe("logged sessions", () => {
  let db: FitnessDb;
  beforeEach(async () => {
    db = await FitnessDb.open(DB_NAME, new IDBFactory());
    await seedParametersAndProfile(db);
    await loadEquipmentPreset(db, "home-gym-1");
  });
  afterEach(() => db.close());
  const plan = (o: Partial<WorkoutPlanPayload>) =>
    ({
      source: "fixture", day: MON, session_type: "hypertrophy", day_label: "Push", day_kind: "training", today_target: "push",
      hard_groups: ["chest"], goal_type: "strength", est_minutes: 40, fallback_slot: "push", warmup: null, cardio_session: null, exercises: [], grok_summary: "", ...o
    }) as unknown as WorkoutPlanPayload;
  const run = async (p: WorkoutPlanPayload, tick: boolean) => {
    const s = await startWorkoutSession(db, { plan_id: null, date: MON, kind: "unplanned", plan: p } as never);
    if (tick) for (const m of s.movements) for (const x of m.sets) await upsertLoggedSet(db, { ...x, completed: true });
    await finishWorkoutSession(db, s.log.id!, { session_rpe: 7 });
    return s;
  };

  it("takes the prescription and rest time from the first working set, not the warm-up", async () => {
    const sets = [set(1, "warmup", 20), set(2, "working", 50), set(3, "working", 50)];
    expect(firstWorkingSet(sets as never)).toMatchObject({ load: 50 });
    const s = await run(plan({ exercises: [lift("Dumbbell Bench Press", sets)] }), true);
    expect(s.movements[0]!.movement.prescribed_rest_sec).toBe(120);
    const row = (await db.getAll("movement_history"))[0]!;
    expect(row.prescribed).toMatchObject({ load: 50 });
    expect(row.user_override).toMatchObject({ load_changed: false, reps_changed: false });
  });

  it("counts a finished session as trained even when no set was ticked", async () => {
    await run(plan({ exercises: [lift("Dumbbell Bench Press", [set(1, "working", 50), set(2, "working", 50)])] }), false);
    expect((await loadTrainingHistory(db)).days[0]).toMatchObject({ day: MON, hard_groups: ["chest"] });
  });

  it("keeps stretching and mobility moves out of personal records", async () => {
    await run(plan({
      exercises: [
        lift("Dumbbell Bench Press", [set(1, "working", 50), set(2, "working", 50)]),
        lift("Hip Flexor Stretch", [set(1, "working", 0)], { movement_pattern: "mobility", load_basis: "bodyweight", exercise_order: 2 })
      ]
    }), true);
    expect((await loadPersonalRecords(db)).map((r) => r.exercise)).toEqual(["Dumbbell Bench Press"]);
  });

  it("logs the cardio when a cardio-only session is finished", async () => {
    const s = await run(plan({
      day_kind: "cardio_only", session_type: "cardio", hard_groups: [],
      cardio_session: { equipment_name: "Rogue Echo Rower", minutes: 20, effort: "easy", timing: "own_session" } as never
    }), false);
    expect((await getSessionCardio(db, s.log.id!)).done).toBe(true);
    expect(await db.getAll("logged_cardio")).toMatchObject([{ kind: "dedicated", minutes: 20 }]);
  });

  it("falls back to today's own session and leaves rest days alone", async () => {
    const week = (await loadWeekSchedule(db, MON)).days;
    const push = await assembleFallbackMenu(db, { day: MON, slot: "push", scheduled: week[0]! });
    const groups = push[0]!.plan.exercises.flatMap((e) => e.primary_groups);
    expect(groups).toContain("chest");
    expect(groups).not.toContain("quads");
    const rest = await assembleFallbackMenu(db, { day: "2026-12-15", slot: "full body", scheduled: week[1]! });
    expect(rest[0]!.plan.day_kind).toBe("rest");
    expect(isStretchOnlyPlan(rest[0]!.plan)).toBe(true);
    const tired = await assembleFallbackMenu(db, { day: MON, slot: "push", scheduled: week[0]!, recovering: ["chest"] });
    for (const c of tired) expect(c.plan.exercises.flatMap((e) => e.primary_groups)).not.toContain("chest");
  });

  it("replans an unstarted day when the user removes it", async () => {
    await getOrCreateDailyFixturePlan(db, MON);
    await addUserDayOverride(db, { kind: "remove_day", date: MON });
    expect((await getOrCreateDailyFixturePlan(db, MON)).payload.day_kind).toBe("rest");
  });

  it("brings saved settings back inside the current limits", async () => {
    const def = (await db.get("parameter_definitions", "min_gap_days_same_muscle"))!;
    await db.put("parameter_definitions", { ...def, max_value: 4 });
    await db.put("user_parameters", { key: def.key, value: 4, enabled: true, reason: null, updated_at: MON });
    await seedParametersAndProfile(db);
    expect((await db.get("parameter_definitions", def.key))!.max_value).toBe(2);
    expect((await db.get("user_parameters", def.key))!.value).toBe(2);
  });
});
