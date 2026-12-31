import { beforeEach, describe, expect, it } from "vitest";
import worker, { type Env } from "./index.ts";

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


describe("Cloudflare relay workout deduplication", () => {
  let store: Map<string, string>;
  let env: Env;
  const token = "test-relay-token-123456789";

  beforeEach(() => {
    store = new Map();
    env = {
      SYNC_TOKEN: token,
      HEALTH_SYNC_KV: {
        async get(key) {
          const value = store.get(key);
          return value === undefined ? null : JSON.parse(value);
        },
        async put(key, value) { store.set(key, value); },
        async delete(key) { store.delete(key); }
      }
    };
  });

  async function upload(data: unknown): Promise<void> {
    const response = await worker.fetch(
      new Request("https://relay.example.workers.dev/sync", {
        method: "POST",
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        body: JSON.stringify({ data })
      }),
      env
    );
    expect(response.status).toBe(200);
  }

  const metricOnly = { metrics: [{ name: "resting_heart_rate", units: "bpm", data: [{ date: at(0), qty: 54 }] }] };

  async function saved(): Promise<Workout[]> {
    const entry = Array.from(store.entries()).find(([key]) => key.endsWith(":latest"));
    return entry ? JSON.parse(entry[1]).payload.data.workouts : [];
  }

  it("keeps the newest version when separate uploads use the same ID with different names", async () => {
    const older = identified(ID, 1798598638);
    const newer = identified(ID, 1798598647, { name: "Functional Strength Training" });
    await upload({ workouts: [older] });
    await upload({ workouts: [newer] });
    let result = await saved();
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      name: "Functional Strength Training",
      metadata: { HKMetadataKeySyncIdentifier: ID, HKMetadataKeySyncVersion: 1798598647 }
    });

    await upload({ workouts: [older] });
    await upload(metricOnly);
    result = await saved();
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      name: "Functional Strength Training",
      fitness_ai_previous_workouts: [
        { name: "Traditional Strength Training", start: at(0), end: at(1920), duration: 1920 }
      ]
    });
  });

  it("merges duplicates already stored in KV and duplicates within the first upload", async () => {
    const older = identified(ID, 1);
    const newer = identified(ID, 2, { name: "Functional Strength Training" });
    await upload({ workouts: [newer, older] });
    expect((await saved()).map((w) => w.name)).toEqual(["Functional Strength Training"]);

    const key = Array.from(store.keys()).find((k) => k.endsWith(":latest"))!;
    store.set(key, JSON.stringify({
      updated_at: new Date().toISOString(),
      payload: { data: { metrics: [], workouts: [newer, older] } }
    }));
    await upload(metricOnly);
    expect((await saved()).map((w) => w.name)).toEqual(["Functional Strength Training"]);
  });

  it.each([
    [undefined, undefined],
    [5, 5],
    [5, undefined],
    [undefined, 5]
  ])("uses the incoming version when versions are missing or tied (%s, %s)", async (first, second) => {
    await upload({ workouts: [identified(ID, first)] });
    await upload({ workouts: [identified(ID, second, { name: "Functional Strength Training" })] });
    expect((await saved()).map((w) => w.name)).toEqual(["Functional Strength Training"]);
  });

  it("keeps workouts with different IDs even when type and times match", async () => {
    await upload({ workouts: [identified("oura-a", 1), identified("oura-b", 2)] });
    await upload({ workouts: [identified("oura-c", 3)] });
    expect(await saved()).toHaveLength(3);
  });

  it("falls back to HKExternalUUID and prefers HKMetadataKeySyncIdentifier", async () => {
    await upload({ workouts: [
      workout({ metadata: { HKExternalUUID: "external-a", HKMetadataKeySyncVersion: 1 } })
    ] });
    await upload({ workouts: [
      workout({
        name: "Functional Strength Training",
        metadata: { HKExternalUUID: "external-a", HKMetadataKeySyncVersion: 2 }
      }),
      workout({ metadata: { HKMetadataKeySyncIdentifier: "sync-b", HKExternalUUID: "external-a" } })
    ] });
    expect((await saved()).map((w) => w.name)).toEqual([
      "Functional Strength Training",
      "Traditional Strength Training"
    ]);
  });

  describe("without an ID", () => {
    it("deduplicates identical type, start and duration, deriving missing duration", async () => {
      await upload({ workouts: [workout()] });
      const { duration: _duration, ...withoutDuration } = workout();
      await upload({ workouts: [workout(), withoutDuration] });
      expect(await saved()).toHaveLength(1);
    });

    it("keeps workouts with the same type and start but different durations", async () => {
      await upload({ workouts: [workout({ duration: 1920 })] });
      const { duration: _duration, ...other } = workout({ end: at(1200) });
      await upload({ workouts: [workout({ duration: 1800 }), other] });
      expect(await saved()).toHaveLength(3);
    });

    it("keeps workouts with a different type or start", async () => {
      await upload({ workouts: [workout()] });
      await upload({ workouts: [
        workout({ name: "Functional Strength Training" }),
        workout({ start: at(60), end: at(1980) })
      ] });
      expect(await saved()).toHaveLength(3);
    });
  });
});
