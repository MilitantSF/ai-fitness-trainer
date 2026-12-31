import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import worker, { type Env } from "../../cloudflare-worker/src/index.ts";
import { FitnessDb } from "../db/client.ts";
import { DB_NAME, type HealthKitWorkoutRecord } from "../db/schema.ts";
import { seedParametersAndProfile } from "../parameters/engine.ts";
import { formatIsoWithOffset, toLocalIsoDate } from "../db/dates.ts";
import { importHealthAutoExportJson } from "./healthAutoExport.ts";
import { computeSevenDayTrendsAndReadings } from "./trends.ts";

type Workout = Record<string, unknown> & { metadata?: Record<string, unknown> };
const baseStart = Math.floor(Date.now() / 1000) * 1000 - 4 * 3600_000;
const at = (seconds: number) => new Date(baseStart + seconds * 1000).toISOString();

function workout(overrides: Workout = {}): Workout {
  return {
    name: "Traditional Strength Training",
    start: at(0),
    end: at(1920),
    duration: 1920,
    ...overrides
  };
}

function identified(
  id: string | undefined,
  version: number | undefined,
  overrides: Workout = {}
): Workout {
  const metadata: Record<string, unknown> = {};
  if (id !== undefined) metadata.HKMetadataKeySyncIdentifier = id;
  if (version !== undefined) metadata.HKMetadataKeySyncVersion = version;
  return workout({ metadata, ...overrides });
}

const ID = "oura-workout-88edd0d3-ff8e-4223-a328-a40ecb62871b";


describe("Health Auto Export workout deduplication", () => {
  let db: FitnessDb;

  beforeEach(async () => {
    db = await FitnessDb.open(DB_NAME, new IDBFactory());
  });
  afterEach(() => db.close());

  const importWorkouts = (...workouts: Workout[]) =>
    importHealthAutoExportJson(db, JSON.stringify({ data: { workouts } }));
  const stored = () => db.getAll("healthkit_workouts");

  it("keeps the newest version when the same ID has different names in one import", async () => {
    const older = identified(ID, 10, { name: "Traditional Strength Training" });
    const newer = identified(ID, 11, { name: "Functional Strength Training" });
    await importWorkouts(newer, older);
    expect(await stored()).toMatchObject([
      { type: "Functional Strength Training", sync_identifier: ID, sync_version: 11 }
    ]);

    await db.clear("healthkit_workouts");
    await importWorkouts(older, newer);
    expect((await stored()).map((w) => w.type)).toEqual(["Functional Strength Training"]);
  });

  it("replaces an already stored older version and ignores a later older version", async () => {
    await importWorkouts(identified(ID, 9, { activeEnergyBurned: 100 }));
    const before = (await stored())[0]!;
    const result = await importWorkouts(
      identified(ID, 10, {
        name: "Functional Strength Training",
        start: at(60),
        end: at(1860),
        duration: 1800,
        activeEnergyBurned: 127
      })
    );
    expect(result.summary.workouts_added).toBe(0);
    expect(result.summary.workouts_skipped).toBe(1);
    expect(await stored()).toEqual([
      expect.objectContaining({
        id: before.id,
        type: "Functional Strength Training",
        start: formatIsoWithOffset(new Date(at(60))),
        duration: 1800,
        energy: 127,
        sync_identifier: ID,
        sync_version: 10
      })
    ]);

    await importWorkouts(identified(ID, 9));
    expect((await stored()).map((w) => w.type)).toEqual(["Functional Strength Training"]);
  });

  it.each([
    [undefined, undefined],
    [5, 5],
    [5, undefined],
    [undefined, 5]
  ])("uses the incoming version when versions are missing or tied (%s, %s)", async (first, second) => {
    await importWorkouts(identified(ID, first));
    await importWorkouts(identified(ID, second, { name: "Functional Strength Training" }));
    expect((await stored()).map((w) => w.type)).toEqual(["Functional Strength Training"]);
  });

  it("keeps workouts with different IDs even when type and times match", async () => {
    await importWorkouts(identified("oura-a", 1), identified("oura-b", 2));
    await importWorkouts(identified("oura-c", 3));
    expect((await stored()).map((w) => w.sync_identifier)).toEqual(["oura-a", "oura-b", "oura-c"]);
  });

  it("falls back to HKExternalUUID and prefers HKMetadataKeySyncIdentifier", async () => {
    await importWorkouts(
      workout({ metadata: { HKExternalUUID: "external-a", HKMetadataKeySyncVersion: 1 } }),
      workout({
        name: "Functional Strength Training",
        metadata: { HKExternalUUID: "external-a", HKMetadataKeySyncVersion: 2 }
      }),
      workout({ metadata: { HKMetadataKeySyncIdentifier: "sync-b", HKExternalUUID: "external-a" } })
    );
    expect((await stored()).map((w) => [w.sync_identifier, w.type])).toEqual([
      ["external-a", "Functional Strength Training"],
      ["sync-b", "Traditional Strength Training"]
    ]);
  });

  describe("without an ID", () => {
    it("deduplicates identical type, start and duration, deriving missing duration", async () => {
      await importWorkouts(workout());
      const { duration: _duration, ...withoutDuration } = workout();
      const result = await importWorkouts(workout(), withoutDuration as Workout);
      expect(result.summary).toMatchObject({ workouts_added: 0, workouts_skipped: 2 });
      expect(await stored()).toHaveLength(1);
    });

    it("keeps workouts with the same type and start but different durations", async () => {
      await importWorkouts(workout({ duration: 1920 }), workout({ duration: 1800 }));
      const { duration: _duration, ...other } = workout({ end: at(1200) });
      await importWorkouts(other as Workout);
      expect((await stored()).map((w) => w.duration)).toEqual([1920, 1800, 1200]);
    });

    it("keeps workouts with a different type or start", async () => {
      await importWorkouts(
        workout(),
        workout({ name: "Functional Strength Training" }),
        workout({ start: at(60), end: at(1980) })
      );
      expect(await stored()).toHaveLength(3);
    });
  });

  it("collapses stored duplicates sharing an ID on the next import", async () => {
    await importWorkouts(identified(ID, 2, { name: "Functional Strength Training" }));
    const newer = (await stored())[0]!;
    const older: HealthKitWorkoutRecord = {
      ...newer,
      type: "Traditional Strength Training",
      sync_version: 1
    };
    delete older.id;
    await db.add("healthkit_workouts", older);
    expect(await stored()).toHaveLength(2);

    await importHealthAutoExportJson(db, JSON.stringify({ data: { metrics: [] } }));
    expect((await stored()).map((w) => [w.type, w.sync_version])).toEqual([
      ["Functional Strength Training", 2]
    ]);
  });

  describe("records imported before identifiers were stored", () => {
    const legacy = async () => {
      await importWorkouts(
        workout({ activeEnergyBurned: 127 }),
        workout({ name: "Functional Strength Training", activeEnergyBurned: 127 }),
        workout({ name: "Walk", start: at(3600), end: at(4500), duration: 900 })
      );
      expect((await stored()).every((w) => w.sync_identifier === undefined)).toBe(true);
    };

    const older = identified(ID, 1798598638, { activeEnergyBurned: 127 });
    const newer = identified(ID, 1798598647, {
      name: "Functional Strength Training",
      activeEnergyBurned: 127
    });

    it.each([["older first", [older, newer]], ["newer first", [newer, older]]] as const)(
      "cleans legacy duplicates when both versions are imported (%s)",
      async (_label, versions) => {
        await legacy();
        await importWorkouts(...versions);
        expect((await stored()).map((w) => w.type).sort()).toEqual([
          "Functional Strength Training",
          "Walk"
        ]);
      }
    );

    it("cleans legacy duplicates through the relay so Grok trends contain one workout", async () => {
      await legacy();
      await seedParametersAndProfile(db);
      const token = "test-relay-token-123456789";
      const kv = new Map<string, string>();
      const env: Env = {
        SYNC_TOKEN: token,
        HEALTH_SYNC_KV: {
          async get(key) {
            const value = kv.get(key);
            return value === undefined ? null : JSON.parse(value);
          },
          async put(key, value) { kv.set(key, value); },
          async delete(key) { kv.delete(key); }
        }
      };
      const call = (method: string, body?: unknown) =>
        worker.fetch(
          new Request("https://relay.example.workers.dev/sync", {
            method,
            headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
            ...(body === undefined ? {} : { body: JSON.stringify(body) })
          }),
          env
        );

      for (const w of [older, newer, workout({ name: "Cycling", start: at(7200), end: at(8100), duration: 900 })]) {
        expect((await call("POST", { data: { workouts: [w] } })).status).toBe(200);
      }
      const relay = await (await call("GET")).json();
      expect(relay.payload.data.workouts).toHaveLength(2);
      await importHealthAutoExportJson(db, JSON.stringify(relay.payload));

      const now = new Date();
      const trends = await computeSevenDayTrendsAndReadings(db, toLocalIsoDate(now), now);
      expect(
        trends.readings.healthkit?.workouts_last_48h.map((w) => w.type).sort()
      ).toEqual(["Cycling", "Functional Strength Training", "Walk"]);
    });
  });
});
