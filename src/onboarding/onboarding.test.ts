import { afterEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { FitnessDb } from "../db/client.ts";
import { DB_NAME } from "../db/schema.ts";
import { seedParametersAndProfile } from "../parameters/engine.ts";
import {
  addTypedEquipment,
  completeOnboarding,
  getActivePrimaryGoal,
  getSavedOnboardingStepNumber,
  listActiveEquipment,
  parseLoadOptions,
  saveGoalStep,
  saveOnboardingStepNumber,
  saveProfileStep,
  softRemoveEquipment
} from "./service.ts";

describe("Onboarding data services (§4.1)", () => {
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

  it("validates profile bounds (age 18-100, height 36-96, positive weight, days 3-6) and saves profile + body metric", async () => {
    const conn = await openFresh();
    const now = new Date("2026-12-18T12:00:00Z");

    await expect(
      saveProfileStep(
        conn,
        { name: "", birth_date: "1990-05-01", height_in: 70, sex: "unspecified" },
        now
      )
    ).rejects.toThrow(/Name is required/);

    await expect(
      saveProfileStep(
        conn,
        { name: "Alex", birth_date: "2015-05-01", height_in: 70, sex: "unspecified" },
        now
      )
    ).rejects.toThrow(/Age must be between 18 and 100/);

    await expect(
      saveProfileStep(
        conn,
        { name: "Alex", birth_date: "1990-05-01", height_in: 20, sex: "male" },
        now
      )
    ).rejects.toThrow(/Height must be between 36 and 96/);

    await expect(
      saveProfileStep(
        conn,
        { name: "Alex", birth_date: "1990-05-01", height_in: 70, sex: "male", weight_lb: 0 },
        now
      )
    ).rejects.toThrow(/positive number/);

    await expect(
      saveProfileStep(
        conn,
        { name: "Alex", birth_date: "1990-05-01", height_in: 70, sex: "male", available_days_per_week: 2 },
        now
      )
    ).rejects.toThrow(/3 to 6/);

    await expect(
      saveProfileStep(
        conn,
        { name: "Alex", birth_date: "1990-05-01", height_in: 70, sex: "male", available_days_per_week: 7 },
        now
      )
    ).rejects.toThrow(/3 to 6/);

    const saved = await saveProfileStep(
      conn,
      {
        name: "Alex",
        birth_date: "1990-05-01",
        height_in: 71,
        weight_lb: 185,
        sex: "male",
        available_days_per_week: 4
      },
      now
    );

    expect(saved.name).toBe("Alex");
    expect(saved.available_days_per_week).toBe(4);
    const bodyMetrics = await conn.getAll("body_metrics");
    expect(bodyMetrics).toHaveLength(1);
    expect(bodyMetrics[0]?.weight_lb).toBe(185);
    expect(bodyMetrics[0]?.source).toBe("manual");
  });

  it("saves active primary goal, typed equipment with soft remove, step progress, and completion", async () => {
    const conn = await openFresh();

    await saveGoalStep(conn, "hypertrophy", "Build lean muscle");
    expect((await getActivePrimaryGoal(conn))?.goal_type).toBe("hypertrophy");

    // Replacing goal deactivates previous goal
    await saveGoalStep(conn, "strength", "Increase main lifts");
    expect((await getActivePrimaryGoal(conn))?.goal_type).toBe("strength");
    expect((await conn.getAll("goals")).filter((g) => g.active)).toHaveLength(1);

    const loads = parseLoadOptions("10, 15, 20, 25, 30");
    expect(loads).toEqual([10, 15, 20, 25, 30]);

    const dbItem = await addTypedEquipment(conn, {
      name: "Adjustable Dumbbells",
      is_cardio: false,
      load_basis: "per_hand",
      load_options_lb: loads
    });
    const rower = await addTypedEquipment(conn, {
      name: "Echo Rower",
      is_cardio: true,
      load_basis: "none"
    });
    expect(await listActiveEquipment(conn)).toHaveLength(2);

    // Soft-remove preserves row in store but excludes from active list
    await softRemoveEquipment(conn, rower.id!);
    expect(await listActiveEquipment(conn)).toHaveLength(1);
    expect(await conn.count("equipment")).toBe(2);
    expect(dbItem.min_load).toBe(10);
    expect(dbItem.max_load).toBe(30);

    await saveOnboardingStepNumber(conn, 7);
    expect(await getSavedOnboardingStepNumber(conn)).toBe(7);

    const completed = await completeOnboarding(conn);
    expect(completed.onboarding_completed_at).not.toBeNull();
  });
});
