import { afterEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { FitnessDb } from "../db/client.ts";
import { DB_NAME } from "../db/schema.ts";
import { seedParametersAndProfile, updateParameter } from "../parameters/engine.ts";
import {
  computeCompositeStrengthScore,
  getLastMovementRecord,
  normalizeMovementKey,
  roundDownToAvailableLoad,
  upsertMovementHistoryAndProgression
} from "./catalog.ts";

describe("Movement History Catalog, Progression & Composite Strength Score (§2.5, §2.6, §4.2)", () => {
  let db: FitnessDb | null = null;

  async function openFresh(): Promise<FitnessDb> {
    const factory = new IDBFactory();
    db = await FitnessDb.open(DB_NAME, factory);
    await seedParametersAndProfile(db);
    return db;
  }

  afterEach(() => {
    db?.close();
    db = null;
  });

  it("normalizes movement keys consistently (§2.5)", () => {
    expect(normalizeMovementKey("Dumbbell Romanian Deadlift")).toBe("dumbbell romanian deadlift");
    expect(normalizeMovementKey("  Pull-Up (Wide-Grip)! ")).toBe("pull up wide grip");
    expect(normalizeMovementKey("Bench   Press")).toBe("bench press");
  });

  it("rounds down to available equipment loads when specified", () => {
    expect(roundDownToAvailableLoad(42, [10, 15, 20, 25, 30, 35, 40, 45])).toBe(40);
    expect(roundDownToAvailableLoad(45, [10, 15, 20, 25, 30, 35, 40, 45])).toBe(45);
    expect(roundDownToAvailableLoad(42.3, null)).toBe(42.5);
  });

  it("seeds progression from calibration and triggers 2-for-2 increase using live parameters", async () => {
    const conn = await openFresh();

    // Calibration seeds starting load (40 lb) without counting as consecutive_successes
    const cal = await upsertMovementHistoryAndProgression(conn, {
      movement_name: "Dumbbell Romanian Deadlift",
      date: "2026-12-10",
      log_id: 1,
      log_kind: "calibration",
      equipment_used: ["Dumbbells"],
      load_basis: "per_hand",
      sets: [{ set_number: 1, set_type: "working", load: 40, reps: 10, rpe: 6, completed: true, pain_flag: false }],
      prescribed: { load: 40, rep_min: 8, rep_max: 10, rpe_target: 6 },
      user_override: null,
      too_easy: false,
      skipped: false,
      pain_flag_area: null,
      pain_rating: null
    });
    expect(cal.progression?.last_load).toBe(40);
    expect(cal.progression?.consecutive_successes).toBe(0);
    expect(cal.progression?.next_suggested_load).toBe(40);

    // Session 1 hitting top of rep range (10 >= 10) -> consecutive_successes = 1 (not yet 2)
    const s1 = await upsertMovementHistoryAndProgression(conn, {
      movement_name: "Dumbbell Romanian Deadlift",
      date: "2026-12-13",
      log_id: 2,
      log_kind: "prescribed",
      equipment_used: ["Dumbbells"],
      load_basis: "per_hand",
      sets: [
        { set_number: 1, set_type: "working", load: 40, reps: 10, rpe: 7, completed: true, pain_flag: false },
        { set_number: 2, set_type: "working", load: 40, reps: 10, rpe: 7.5, completed: true, pain_flag: false }
      ],
      prescribed: { load: 40, rep_min: 8, rep_max: 10, rpe_target: 7 },
      user_override: null,
      too_easy: false,
      skipped: false,
      pain_flag_area: null,
      pain_rating: null
    });
    expect(s1.progression?.consecutive_successes).toBe(1);
    expect(s1.progression?.next_suggested_load).toBe(40);

    // Change live load_step_pct to 10% and log session 2 hitting top -> 40 * 1.10 = 44
    await updateParameter(conn, { key: "load_step_pct", value: 10 });
    const s2 = await upsertMovementHistoryAndProgression(conn, {
      movement_name: "Dumbbell Romanian Deadlift",
      date: "2026-12-16",
      log_id: 3,
      log_kind: "prescribed",
      equipment_used: ["Dumbbells"],
      load_basis: "per_hand",
      sets: [
        { set_number: 1, set_type: "working", load: 40, reps: 10, rpe: 7, completed: true, pain_flag: false },
        { set_number: 2, set_type: "working", load: 40, reps: 10, rpe: 7, completed: true, pain_flag: false }
      ],
      prescribed: { load: 40, rep_min: 8, rep_max: 10, rpe_target: 7 },
      user_override: null,
      too_easy: false,
      skipped: false,
      pain_flag_area: null,
      pain_rating: null
    });
    expect(s2.progression?.consecutive_successes).toBe(2);
    expect(s2.progression?.next_suggested_load).toBe(44);

    const last = await getLastMovementRecord(conn, "dumbbell romanian deadlift");
    expect(last?.date).toBe("2026-12-16");
  });

  it("computes composite strength score (§2.6): null when < 2 entries, exact average when >= 2", async () => {
    const conn = await openFresh();
    expect(await computeCompositeStrengthScore(conn)).toEqual({
      scorePct: null,
      qualifyingMovements: 0
    });

    // Movement A: 100 -> 110 (+10%)
    await upsertMovementHistoryAndProgression(conn, {
      movement_name: "Barbell Bench Press",
      date: "2026-12-01",
      log_id: 1,
      log_kind: "prescribed",
      equipment_used: ["Barbell"],
      load_basis: "total",
      sets: [{ set_number: 1, set_type: "working", load: 100, reps: 8, rpe: 7, completed: true, pain_flag: false }],
      prescribed: null,
      user_override: null,
      too_easy: false,
      skipped: false,
      pain_flag_area: null,
      pain_rating: null
    });
    // Still only 1 entry -> null
    expect((await computeCompositeStrengthScore(conn)).scorePct).toBeNull();

    await upsertMovementHistoryAndProgression(conn, {
      movement_name: "Barbell Bench Press",
      date: "2026-12-10",
      log_id: 2,
      log_kind: "prescribed",
      equipment_used: ["Barbell"],
      load_basis: "total",
      sets: [{ set_number: 1, set_type: "working", load: 110, reps: 8, rpe: 7, completed: true, pain_flag: false }],
      prescribed: null,
      user_override: null,
      too_easy: false,
      skipped: false,
      pain_flag_area: null,
      pain_rating: null
    });

    // Movement B: 50 -> 60 (+20%); average of +10% and +20% = +15%
    await upsertMovementHistoryAndProgression(conn, {
      movement_name: "Dumbbell Row",
      date: "2026-12-02",
      log_id: 3,
      log_kind: "prescribed",
      equipment_used: ["Dumbbells"],
      load_basis: "per_hand",
      sets: [{ set_number: 1, set_type: "working", load: 50, reps: 10, rpe: 7, completed: true, pain_flag: false }],
      prescribed: null,
      user_override: null,
      too_easy: false,
      skipped: false,
      pain_flag_area: null,
      pain_rating: null
    });
    await upsertMovementHistoryAndProgression(conn, {
      movement_name: "Dumbbell Row",
      date: "2026-12-12",
      log_id: 4,
      log_kind: "prescribed",
      equipment_used: ["Dumbbells"],
      load_basis: "per_hand",
      sets: [{ set_number: 1, set_type: "working", load: 60, reps: 10, rpe: 7, completed: true, pain_flag: false }],
      prescribed: null,
      user_override: null,
      too_easy: false,
      skipped: false,
      pain_flag_area: null,
      pain_rating: null
    });

    expect(await computeCompositeStrengthScore(conn)).toEqual({
      scorePct: 15,
      qualifyingMovements: 2
    });
  });
});
