import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { FitnessDb } from "../db/client.ts";
import { DB_NAME } from "../db/schema.ts";
import { COVERAGE_GROUPS, type CoverageGroup } from "../db/enums.ts";
import { getEffectiveParameters, seedParametersAndProfile, updateParameter } from "../parameters/engine.ts";
import { loadEquipmentPreset } from "../equipment/homeGymPreset.ts";
import { addUserDayOverride } from "./planEngine.ts";
import { ensureOpeningWarmup, normalizeLiveResponseOrder } from "./normalize.ts";
import { renderPromptP2 } from "./prompt.ts";
import { buildGrokRequestPayload, type GrokRequestPayload } from "./requestBuilder.ts";
import { validateGrokResponse } from "./validators.ts";
import type { GrokResponsePayload } from "./config.ts";

const MON = "2026-12-14";
const WEEK = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
type Wd = (typeof WEEK)[number];
type Week = Partial<Record<Wd, CoverageGroup[]>>;
const PPL: Week = {
  mon: ["chest", "shoulders", "triceps"],
  wed: ["upper_back_lats", "biceps"],
  fri: ["quads", "hamstrings", "glutes", "calves"]
};
const ROWER = { equipment_name: "Rogue Echo Rower", minutes: 5 };

function exercise(over: Record<string, unknown> = {}, set: Record<string, unknown> = {}) {
  return {
    movement_name: "Push Up", movement_key: "push up", exercise_order: 1, category: "main",
    movement_pattern: "horizontal_push", equipment_used: ["bodyweight"], load_basis: "bodyweight",
    primary_groups: ["chest"], secondary_groups: [], unilateral: false, note: null,
    sets: [1, 2, 3].map((n) => ({
      set_number: n, set_type: "working", rep_min: 8, rep_max: 12, load: 0, load_basis: "bodyweight", rest_sec: 90, rpe_target: 7, ...set
    })),
    ...over
  };
}

function response(req: GrokRequestPayload, week: Week = PPL, claimExtra: Wd[] = []): GrokResponsePayload {
  const wd = req.generated_for.weekday as Wd;
  const hard = week[wd] ?? [];
  const training = wd in week;
  return {
    schema_version: "resp-2", request_id: req.request_id,
    rulebook_version: req.system.rulebook.rulebook_version, methodology_version: req.system.methodology.methodology_version,
    parameters_version: req.parameters.version, day: req.generated_for.day,
    session_type: training ? "hypertrophy" : "rest", day_label: "Day", day_kind: training ? "training" : "rest",
    today_groups: { hard_groups: hard, light_groups: [], leg_focused: false },
    weekly_plan: {
      week_start: req.weekly_plan_context.week_start, days_per_week: Object.keys(week).length, split: "ppl_3", reason: "Plan.",
      days: WEEK.map((d) => ({
        weekday: d, day_label: week[d] ? "Train" : "Rest", day_kind: week[d] ? "training" : "rest", hard_groups: week[d] ?? [],
        light_groups: [], leg_focused: false, core_addon: "none", core_movement: null, warmup: week[d] ? ROWER : null, cardio: null,
        user_extra_day: claimExtra.includes(d), user_removed_day: false
      }))
    },
    cardio_session: null, warmup: training ? ROWER : null,
    weekly_coverage: COVERAGE_GROUPS.map((g) => ({ muscle_group: g, stimulus: "primary", grok_assessment: "covered", note: null })),
    cardio_note: null, day_count_proposal: null, recovery_call: { level: "green", reason: "OK", deload: false },
    week_concern: null, recovery_override: null, flag_response: null, est_minutes: training ? 45 : 1,
    exercises: training ? [exercise()] : [], grok_summary: "Plan.", anomaly_note: null
  } as unknown as GrokResponsePayload;
}

describe("guardrails", () => {
  let db: FitnessDb;
  beforeEach(async () => {
    db = await FitnessDb.open(DB_NAME, new IDBFactory());
    await seedParametersAndProfile(db);
    await loadEquipmentPreset(db, "home-gym-1");
    const p = (await db.getAll("profile"))[0]!;
    await db.put("profile", { ...p, available_days_per_week: 3, preferred_split: "ppl_3", current_training_day: MON });
  });
  afterEach(() => db.close());
  const request = async (day = MON) => (await buildGrokRequestPayload(db, day, 1)).payload;
  const blocks = (r: GrokResponsePayload, req: GrokRequestPayload) => validateGrokResponse(r, req).blockingErrors.map((e) => e.rule);

  describe("Grok cannot waive V24 or V31", () => {
    const tooClose: Week = { ...PPL, tue: ["chest"] };
    const threeTimes: Week = { mon: ["core"], wed: ["upper_back_lats"], thu: ["core"], sun: ["core"] };

    it("rejects both breaches when Grok marks the day as a user extra day by itself", async () => {
      const req = await request();
      for (const claim of [[], ["tue"]] as Wd[][]) expect(blocks(response(req, tooClose, claim), req)).toContain("V24");
      for (const claim of [[], ["thu", "sun"], ["mon", "thu", "sun"]] as Wd[][]) {
        expect(blocks(response(req, threeTimes, claim), req)).toContain("V31");
      }
      // The claim itself is rejected too.
      expect(blocks(response(req, tooClose, ["tue"]), req)).toContain("V30a");
    });

    it("rejects them when Grok also gives a recovery reason", async () => {
      const req = await request();
      const r = response(req, tooClose, ["tue"]);
      (r as unknown as { recovery_override: unknown }).recovery_override = { reason: "Feeling great." };
      expect(blocks(r, req)).toContain("V24");
    });

    it("turns them into V30b notes only for a day the user added and the app stored", async () => {
      await addUserDayOverride(db, { kind: "extra_day", date: "2026-12-15", target_muscle_groups: ["chest"] });
      const req = await request();
      const v = validateGrokResponse(response(req, tooClose, ["tue"]), req);
      expect(v.blockingErrors).toEqual([]);
      expect(v.advisoryFlags.some((f) => f.rule === "V30b" && f.detail.includes("chest"))).toBe(true);
      // Works from the stored record even when Grok leaves its own flag off.
      expect(blocks(response(req, tooClose), req)).toEqual([]);
    });

    it("does not let a user's extra day excuse a breach between two other days", async () => {
      await addUserDayOverride(db, { kind: "extra_day", date: "2026-12-20", target_muscle_groups: ["core"] });
      const req = await request();
      expect(blocks(response(req, { ...PPL, tue: ["chest"], sun: ["core"] }, ["sun"]), req)).toContain("V24");
    });

    it("says so in the prompt", async () => {
      const prompt = renderPromptP2(await getEffectiveParameters(db));
      expect(prompt).toContain("you can never bypass, override, or relax the minimum full-day gap (V24) or the 2 hard sessions per week cap (V31) on your own");
      expect(prompt).toContain("ACTIVE-WEEK LOCK");
      expect(prompt).not.toMatch(/adaptive/i);
    });
  });

  it("counts what today's exercises really train, not only what Grok declared", async () => {
    const req = await request();
    const r = response(req, { mon: ["shoulders"], wed: ["chest"], fri: ["quads"] });
    // Monday trains chest hard without saying so, two days before Wednesday's chest work.
    expect(blocks(r, req)).toContain("V24");
  });

  it("holds a generated week to its day order (V33) and allows the same change before it exists", async () => {
    const swapped: Week = { mon: PPL.fri!, wed: PPL.wed!, fri: PPL.mon! };
    const req = await request();
    const r = response(req, swapped);
    r.exercises = [exercise({ movement_name: "Bodyweight Squat", movement_key: "bodyweight squat", movement_pattern: "squat", primary_groups: ["quads"] })] as never;
    expect(blocks(r, req)).not.toContain("V33");
    req.weekly_plan_context.week_locked = true;
    expect(blocks(r, req)).toContain("V33");
    // Resting a planned day needs a recovery reason; moving it is never allowed.
    const moved = response(req, { mon: PPL.mon!, thu: PPL.wed!, sat: PPL.fri! });
    (moved as unknown as { recovery_override: unknown }).recovery_override = { reason: "Tired." };
    expect(blocks(moved, req)).toContain("V33");
    const rested = response(req, { mon: PPL.mon!, wed: PPL.wed! });
    expect(blocks(rested, req)).toContain("V33");
    (rested as unknown as { recovery_override: unknown }).recovery_override = { reason: "Tired." };
    expect(blocks(rested, req)).toEqual([]);
  });

  it("accepts a real barbell total and rejects one the plates cannot make (V14)", async () => {
    const req = await request();
    const bar = req.equipment.find((e) => (e.loadable_totals_lb?.length ?? 0) > 0)!;
    expect(bar).toBeTruthy();
    const at = (load: number) => {
      const r = response(req);
      r.exercises = [exercise(
        { movement_name: "Barbell Bench Press", movement_key: "barbell bench press", equipment_used: [bar.name], load_basis: "total" },
        { load, load_basis: "total" }
      )] as never;
      return validateGrokResponse(r, req);
    };
    const good = bar.loadable_totals_lb!.find((n) => n > 100)!;
    expect(at(good).blockingErrors).toEqual([]);
    // The app rounds down to a weight that exists rather than showing one that does not.
    const odd = at(good + 0.7);
    const used = odd.normalizedResponse?.exercises[0]?.sets[0]?.load;
    expect(odd.blockingErrors.some((e) => e.rule === "V14") || used === good).toBe(true);
  });

  it("never lets a weight the home gym cannot make through V14, for working or warm-up sets", async () => {
    const req = await request();
    // Worked out by hand from the owned plates: one pair each of 25, 35, 45 and 55 lb.
    const plateSums = [0, 50, 70, 90, 110, 120, 140, 160, 180, 200, 210, 230, 250, 270, 320].concat([160, 190, 230]);
    const steps = (from: number, to: number, by: number) => Array.from({ length: (to - from) / by + 1 }, (_, i) => from + i * by);
    const gear: Array<[string, string, number[]]> = [
      ["Rogue Ohio Bar, 45 lb", "total", plateSums.map((n) => n + 45)],
      ["Kabuki Transformer Bar", "total", plateSums.map((n) => n + 55)],
      ["REP x PÉPIN FAST Series Adjustable Dumbbells", "per_hand", steps(10, 85, 5)],
      ["Rogue FM-6 Twin Stack Functional Trainer", "per_hand", steps(5, 150, 5)],
      ["Rogue FM-6 Twin Stack Functional Trainer", "total", steps(10, 300, 10)],
      // Weight on a belt is one plate or one dumbbell.
      ["Rogue XM-43M Monster Multi-Grip Crossmember", "total", steps(10, 85, 5)]
    ];
    for (const [name, basis, real] of gear) {
      for (let load = 1; load <= 420; load += 3.5) {
        const r = response(req);
        r.exercises = [exercise(
          { movement_name: "Test Lift", movement_key: "test lift", equipment_used: [name], load_basis: basis },
          { load, load_basis: basis }
        )] as never;
        r.exercises[0]!.sets[0]!.set_type = "warmup";
        const res = validateGrokResponse(r, req);
        expect(res.blockingErrors.filter((e) => e.rule !== "V05")).toEqual([]);
        for (const s of res.normalizedResponse!.exercises[0]!.sets) {
          expect(real, `${name} ${basis} ${load} -> ${s.load}`).toContain(s.load);
          // Rounded down, unless the lightest setting is already heavier.
          expect(s.load <= load || s.load === Math.min(...real)).toBe(true);
        }
      }
    }
  });

  it("builds missing warm-ups from the weight that will really be loaded", async () => {
    const req = await request();
    const r = response(req);
    r.exercises = [exercise(
      { movement_name: "Barbell Bench Press", movement_key: "barbell bench press", equipment_used: ["Rogue Ohio Bar, 45 lb"], load_basis: "total" },
      { load: 137.5, load_basis: "total" }
    )] as never;
    const res = validateGrokResponse(ensureOpeningWarmup(r, req).value as GrokResponsePayload, req);
    const sets = res.normalizedResponse!.exercises[0]!.sets;
    expect(sets.filter((s) => s.set_type === "warmup").map((s) => s.load)).toEqual([45, 95]);
    expect(sets.filter((s) => s.set_type === "working").map((s) => s.load)).toEqual([135, 135, 135]);
  });

  it("asks for a lower weekly minimum when the user has fewer days, and caps the gap setting at 2", async () => {
    await expect(updateParameter(db, { key: "min_training_days", value: 5 })).rejects.toThrow(/more than the 3 days/);
    await expect(updateParameter(db, { key: "min_gap_days_same_muscle", value: 3 })).rejects.toThrow();
    expect((await request()).constraints.weekly_days.min).toBeLessThanOrEqual(3);
  });

  it("keeps a warm-up-only opener first and puts mains before accessories", () => {
    const opener = exercise({ movement_name: "Band Opener", category: "accessory" }, { set_type: "warmup" });
    const list = [opener, exercise({ movement_name: "Fly", category: "accessory" }), exercise({ movement_name: "Bench" })];
    const out = normalizeLiveResponseOrder({ exercises: list }).value as { exercises: Array<{ movement_name: string }> };
    expect(out.exercises.map((e) => e.movement_name)).toEqual(["Band Opener", "Bench", "Fly"]);
  });

  it("adds a warm-up set to a heavy opening lift that has none", async () => {
    const req = await request();
    const bar = req.equipment.find((e) => (e.loadable_totals_lb?.length ?? 0) > 0)!;
    const r = response(req);
    r.warmup = null;
    r.exercises = [exercise(
      { movement_name: "Barbell Bench Press", movement_key: "barbell bench press", equipment_used: [bar.name], load_basis: "total" },
      { load: 185, load_basis: "total" }
    )] as never;
    const out = ensureOpeningWarmup(r, req).value as GrokResponsePayload;
    expect(out.exercises[0]!.sets[0]!.set_type).toBe("warmup");
    expect(out.exercises[0]!.sets[0]!.load).toBeLessThan(185);
  });

  describe("advisory notes", () => {
    const flags = (r: GrokResponsePayload, req: GrokRequestPayload) => validateGrokResponse(r, req).advisoryFlags;
    const many = (n: number, over: Record<string, unknown> = {}, set: Record<string, unknown> = {}) =>
      Array.from({ length: n }, (_, i) =>
        exercise({ movement_name: "Push Up " + "abcdefghijkl"[i], movement_key: "push up " + "abcdefghijkl"[i], exercise_order: i + 1, ...over }, set)
      );

    it("leaves core add-ons out of the exercise count (V08b)", async () => {
      const req = await request();
      req.parameters.soft.max_exercises_per_session = 2;
      const r = response(req);
      const core = exercise({ movement_name: "Dead Bug", movement_key: "dead bug", exercise_order: 3, category: "accessory", movement_pattern: "core", primary_groups: ["core"] });
      r.exercises = [...many(2), core] as never;
      expect(flags(r, req).some((f) => f.rule === "V08b")).toBe(false);
      r.exercises = many(3) as never;
      expect(flags(r, req).some((f) => f.rule === "V08b")).toBe(true);
    });

    it("leaves warm-up sets out of the set total and the rest check (V17b, V16)", async () => {
      const req = await request();
      req.parameters.soft.session_total_sets_max = 3;
      const r = response(req);
      const base = exercise();
      const warm = { ...base.sets[0]!, set_type: "warmup", rest_sec: 1 };
      r.exercises = [{ ...base, sets: [warm, ...base.sets].map((s, i) => ({ ...s, set_number: i + 1 })) }] as never;
      const clean = flags(r, req).filter((f) => f.rule === "V17b" || f.rule === "V16");
      req.parameters.soft.session_total_sets_max = 2;
      expect(clean.filter((f) => f.rule === "V17b")).toEqual([]);
      expect(clean.filter((f) => /set #1\b/.test(f.detail))).toEqual([]);
      expect(flags(r, req).some((f) => f.rule === "V17b")).toBe(true);
    });

    it("notes too many hard sets for one muscle in a session (V10)", async () => {
      const req = await request();
      req.parameters.soft.sets_per_muscle_per_session_max = 5;
      const r = response(req);
      r.exercises = many(2) as never;
      expect(flags(r, req).filter((f) => f.rule === "V10" && f.detail.includes("chest"))).toHaveLength(1);
    });

    it("gives one pain note per movement and no coverage note for a muscle resting from injury (V06, V29b)", async () => {
      await db.add("injuries", {
        body_area: "knee_l", severity: "severe", status: "active", rating_history: [{ rated_at: MON, pain_rating: 4, context: "pre_workout" }],
        source: "manual", created_at: MON, resolved_at: null, note: null
      } as never);
      const req = await request();
      expect(req.constraints.banned_body_areas).toContain("knee_l");
      const r = response(req);
      r.exercises = [exercise({ movement_name: "Bodyweight Squat", movement_key: "bodyweight squat", movement_pattern: "squat", primary_groups: ["quads"], secondary_groups: ["glutes"] })] as never;
      r.weekly_coverage = r.weekly_coverage.map((c) => (["quads", "biceps"].includes(c.muscle_group) ? { ...c, stimulus: "none", grok_assessment: "not_covered" } : c)) as never;
      const found = flags(r, req);
      expect(found.filter((f) => f.rule === "V06" || f.rule === "V07")).toHaveLength(1);
      expect(found.filter((f) => f.rule === "V29b").map((f) => f.detail).join()).toMatch(/biceps/);
      expect(found.filter((f) => f.rule === "V29b").map((f) => f.detail).join()).not.toMatch(/quads/);
    });

    it("lowers the weekly minimum for a first week that starts late", async () => {
      const p = (await db.getAll("profile"))[0]!;
      await db.put("profile", { ...p, current_training_day: "2026-12-16", onboarding_completed_at: "2026-12-16T08:00:00-08:00" });
      expect((await request("2026-12-16")).constraints.weekly_days.min).toBe(2);
    });
  });

  it("rejects a training day with nothing to do (V32)", async () => {
    const req = await request();
    const r = response(req);
    r.exercises = [];
    expect(blocks(r, req)).toContain("V32");
  });
});
