import { afterEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { FitnessDb } from "./client.ts";
import {
  formatIsoWithOffset,
  formatTrainingDate,
  isValidIsoTimestamp,
  isValidTrainingDate
} from "./dates.ts";
import { ALL_STORE_NAMES, DB_NAME, DB_VERSION } from "./schema.ts";

describe("IndexedDB schema & typed wrapper (§5.1–§5.3)", () => {
  let db: FitnessDb | null = null;

  afterEach(() => {
    db?.close();
    db = null;
  });

  it("creates all 34 §5.2 object stores at DB v1", async () => {
    const factory = new IDBFactory();
    db = await FitnessDb.open(DB_NAME, factory);

    expect(db.raw.name).toBe("fitness-trainer");
    expect(db.raw.version).toBe(DB_VERSION);
    expect(db.raw.objectStoreNames.length).toBe(ALL_STORE_NAMES.length);
    for (const storeName of ALL_STORE_NAMES) {
      expect(db.raw.objectStoreNames.contains(storeName)).toBe(true);
    }
  });

  it("enforces enum validation on write", async () => {
    const factory = new IDBFactory();
    db = await FitnessDb.open(DB_NAME, factory);

    await expect(
      db.add("goals", {
        // @ts-expect-error testing runtime enum guard
        goal_type: "bodybuilding",
        target_description: null,
        is_primary: true,
        active: true
      })
    ).rejects.toThrow(/Invalid enum value for goals.goal_type/);

    await expect(
      db.add("injuries", {
        body_area: "shoulder_l",
        description: "test",
        severity: "mild",
        status: "active",
        source: "manual",
        restrictions: [],
        reported_at: formatIsoWithOffset(),
        resolved_at: null,
        rating_history: [
          { rated_at: formatIsoWithOffset(), pain_rating: 11, context: "set" }
        ]
      })
    ).rejects.toThrow(/expected integer 1–10/);
  });

  it("supports CRUD and index queries", async () => {
    const factory = new IDBFactory();
    db = await FitnessDb.open(DB_NAME, factory);

    const id = await db.add("injuries", {
      body_area: "knee_r",
      description: "mild ache",
      severity: "mild",
      status: "active",
      source: "manual",
      restrictions: [],
      reported_at: formatIsoWithOffset(),
      resolved_at: null,
      rating_history: []
    });

    const fetched = await db.get("injuries", id);
    expect(fetched?.body_area).toBe("knee_r");

    const active = await db.getByIndex("injuries", "status", "active");
    expect(active).toHaveLength(1);
    expect(active[0]?.id).toBe(id);

    await db.delete("injuries", id);
    expect(await db.count("injuries")).toBe(0);
  });

  it("enforces unique index on oura_daily.day", async () => {
    const factory = new IDBFactory();
    db = await FitnessDb.open(DB_NAME, factory);

    const base = {
      day: "2026-12-18",
      readiness_score: 82,
      sleep_score: 80,
      hrv_avg: 55,
      resting_hr: 52,
      total_sleep_sec: 27000,
      stage_seconds: null,
      efficiency: 91,
      temp_deviation: 0.1,
      suspect: false,
      suspect_reasons: [],
      oura_status: "ok",
      raw_json: {},
      fetched_at: formatIsoWithOffset()
    };

    await db.add("oura_daily", base);
    await expect(db.add("oura_daily", base)).rejects.toThrow();
  });

  it("formats and validates YYYY-MM-DD and ISO-8601-with-offset timestamps", () => {
    const d = new Date(2026, 11, 18, 8, 5, 9, 123);
    const trainingDate = formatTrainingDate(d);
    const iso = formatIsoWithOffset(d);

    expect(trainingDate).toBe("2026-12-18");
    expect(isValidTrainingDate(trainingDate)).toBe(true);
    expect(isValidTrainingDate("2026-02-30")).toBe(false);
    expect(isValidIsoTimestamp(iso)).toBe(true);
    expect(isValidIsoTimestamp("not-a-date")).toBe(false);
  });
});
