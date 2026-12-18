import { afterEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { upsertMovementHistoryAndProgression } from "../catalog/catalog.ts";
import { FitnessDb } from "../db/client.ts";
import { formatIsoWithOffset } from "../db/dates.ts";
import { DB_NAME } from "../db/schema.ts";
import { seedParametersAndProfile } from "../parameters/engine.ts";
import { assembleFallbackMenu } from "./fallback.ts";
import {
  buildCalibrationWorkout,
  getActiveEquipment,
  getOrCreateDailyFixturePlan,
  isEquipmentOwned
} from "./fixtures.ts";

describe("Fixture plans, calibration workout, and §3.11 fallback assembler", () => {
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

  it("builds a 6-8 movement calibration workout with RPE <= 7 using only owned equipment", async () => {
    const conn = await openFresh();
    await conn.add("equipment", {
      name: "Adjustable Dumbbells",
      is_cardio: false,
      load_basis: "per_hand",
      load_options_lb: [10, 15, 20, 25, 30],
      min_load: 10,
      max_load: 30,
      added_at: formatIsoWithOffset(),
      removed_at: null,
      notes: null
    });

    const cal = await buildCalibrationWorkout(conn, "2026-12-18");
    const active = getActiveEquipment(await conn.getAll("equipment"));

    expect(cal.exercises.length).toBeGreaterThanOrEqual(6);
    expect(cal.exercises.length).toBeLessThanOrEqual(8);
    for (const ex of cal.exercises) {
      expect(isEquipmentOwned(ex.equipment_used, active)).toBe(true);
      for (const s of ex.sets) {
        expect(s.rpe_target).toBeLessThanOrEqual(7);
      }
    }
  });

  it("fallback assembler uses history menu -> widened window -> safe-standard, and drops unowned equipment", async () => {
    const conn = await openFresh();
    const now = new Date("2026-12-18T12:00:00Z");

    // User owns Dumbbells, but removed Barbell
    await conn.add("equipment", {
      name: "Adjustable Dumbbells",
      is_cardio: false,
      load_basis: "per_hand",
      load_options_lb: [10, 15, 20, 25],
      min_load: 10,
      max_load: 25,
      added_at: formatIsoWithOffset(),
      removed_at: null,
      notes: null
    });
    await conn.add("equipment", {
      name: "Old Barbell",
      is_cardio: false,
      load_basis: "total",
      load_options_lb: null,
      min_load: null,
      max_load: null,
      added_at: formatIsoWithOffset(),
      removed_at: formatIsoWithOffset(), // soft-removed!
      notes: null
    });

    // Log a push session 20 days ago (outside 14d window, inside 28d widened window)
    await upsertMovementHistoryAndProgression(conn, {
      movement_name: "Dumbbell Floor Press",
      date: "2026-11-28",
      log_id: 10,
      log_kind: "prescribed",
      equipment_used: ["Adjustable Dumbbells"],
      load_basis: "per_hand",
      sets: [{ set_number: 1, set_type: "working", load: 25, reps: 10, rpe: 7, completed: true, pain_flag: false }],
      prescribed: null,
      user_override: null,
      too_easy: false,
      skipped: false,
      pain_flag_area: null,
      pain_rating: null
    });
    await upsertMovementHistoryAndProgression(conn, {
      movement_name: "Old Barbell Press",
      date: "2026-11-28",
      log_id: 10,
      log_kind: "prescribed",
      equipment_used: ["Old Barbell"],
      load_basis: "total",
      sets: [{ set_number: 1, set_type: "working", load: 95, reps: 8, rpe: 8, completed: true, pain_flag: false }],
      prescribed: null,
      user_override: null,
      too_easy: false,
      skipped: false,
      pain_flag_area: null,
      pain_rating: null
    });

    const menu = await assembleFallbackMenu(conn, {
      day: "2026-12-18",
      slot: "push",
      now
    });

    // Should find widened_history + safe_standard
    expect(menu.some((c) => c.tier === "widened_history")).toBe(true);
    expect(menu.some((c) => c.tier === "safe_standard")).toBe(true);

    const active = getActiveEquipment(await conn.getAll("equipment"));
    for (const candidate of menu) {
      for (const ex of candidate.plan.exercises) {
        // Strictly owned equipment only (Old Barbell must be dropped!)
        expect(isEquipmentOwned(ex.equipment_used, active)).toBe(true);
        expect(ex.equipment_used).not.toContain("Old Barbell");
      }
    }
  });

  it("works with zero equipment (bodyweight-only) so Start always works", async () => {
    const conn = await openFresh();
    const { payload } = await getOrCreateDailyFixturePlan(conn, "2026-12-18");
    expect(payload.exercises.length).toBeGreaterThan(0);
    for (const ex of payload.exercises) {
      expect(ex.equipment_used).toEqual(["bodyweight"]);
    }

    const menu = await assembleFallbackMenu(conn, { day: "2026-12-18", slot: "full body" });
    expect(menu.length).toBeGreaterThan(0);
    for (const ex of menu[0]!.plan.exercises) {
      expect(ex.equipment_used).toEqual(["bodyweight"]);
    }
  });
});
