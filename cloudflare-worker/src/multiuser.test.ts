import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import worker, { type Env } from "./index.ts";

const A = "user-a-unique-secret-token";
const B = "user-b-unique-secret-token";
const LEGACY = "legacy-unique-secret-token";

function prefix(token: string): string {
  return "u:" + createHash("sha256").update(token).digest("hex").slice(0, 32);
}

describe("Multi-user health relay isolation", () => {
  let store: Map<string, string>;
  let access: string[];
  let env: Env;

  const now = new Date().toISOString();
  const metricsA = { data: { metrics: [{ name: "resting_heart_rate", units: "bpm", data: [{ date: now, qty: 51 }] }] } };
  const metricsB = { data: { metrics: [{ name: "resting_heart_rate", units: "bpm", data: [{ date: now, qty: 72 }] }] } };
  const workoutA = { name: "Running", start: now, end: now };
  const workoutB = { name: "Swimming", start: now, end: now };

  beforeEach(() => {
    store = new Map();
    access = [];
    env = {
      SYNC_TOKENS: JSON.stringify({ primary: A, wife: B }),
      HEALTH_SYNC_KV: {
        async get(key) {
          access.push(key);
          return store.has(key) ? JSON.parse(store.get(key)!) : null;
        },
        async put(key, value) {
          access.push(key);
          store.set(key, value);
        },
        async delete(key) {
          access.push(key);
          store.delete(key);
        }
      }
    };
  });

  function call(method: string, token: string, path = "/sync", body?: unknown): Promise<Response> {
    return worker.fetch(new Request("https://relay.example.workers.dev" + path, {
      method,
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    }), env);
  }

  async function json(method: string, token: string, path = "/sync", body?: unknown) {
    const response = await call(method, token, path, body);
    expect(response.status).toBe(200);
    return response.json();
  }

  const since = (timestamp: string) => "/sync?since=" + encodeURIComponent(timestamp);

  it("isolates writes, reads, merged exports, and deletion between users", async () => {
    access.length = 0;
    const a1 = await json("POST", A, "/sync", metricsA);
    expect(await json("GET", B)).toEqual({ ok: true, has_update: false, updated_at: null });
    expect(await json("GET", B, "/")).toEqual({ ok: true, has_update: false, updated_at: null });

    const b1 = await json("POST", B, "/", metricsB);
    expect(await json("GET", A, since(a1.updated_at))).toEqual({
      ok: true, has_update: false, updated_at: a1.updated_at
    });
    expect(await json("GET", B)).toEqual({
      ok: true, has_update: true, updated_at: b1.updated_at, payload: metricsB
    });

    // Concurrent uploads from different users still merge only into their own data.
    const [a2, b2] = await Promise.all([
      json("POST", A, "/", { data: { workouts: [workoutA] } }),
      json("POST", B, "/sync", { workouts: [workoutB] })
    ]);
    const mergedA = { data: { metrics: metricsA.data.metrics, workouts: [workoutA] } };
    const mergedB = { data: { metrics: metricsB.data.metrics, workouts: [workoutB] } };

    expect((await json("GET", A, since(a1.updated_at))).payload).toEqual(mergedA);
    expect((await json("GET", B, since(b1.updated_at))).payload).toEqual(mergedB);
    expect(await json("GET", A, since(a2.updated_at))).toEqual({
      ok: true, has_update: false, updated_at: a2.updated_at
    });
    expect(await json("GET", B, since(new Date(Date.parse(b2.updated_at) - 1).toISOString())))
      .toMatchObject({ has_update: true, payload: mergedB });

    expect(Array.from(store.keys()).sort()).toEqual([
      prefix(A) + ":latest", prefix(A) + ":meta",
      prefix(B) + ":latest", prefix(B) + ":meta"
    ].sort());
    for (const key of access) {
      expect(key).not.toContain(A);
      expect(key).not.toContain(B);
    }
    for (const value of store.values()) {
      expect(value).not.toContain(A);
      expect(value).not.toContain(B);
    }

    expect(await json("DELETE", A)).toEqual({ ok: true, cleared: true });
    expect(await json("GET", A)).toEqual({ ok: true, has_update: false, updated_at: null });
    expect((await json("GET", B)).payload).toEqual(mergedB);

    await json("POST", A, "/sync", { data: { workouts: [workoutA] } });
    expect((await json("GET", A)).payload).toEqual({ data: { workouts: [workoutA] } });
    await json("DELETE", B);
    expect((await json("GET", A)).payload).toEqual({ data: { workouts: [workoutA] } });
    expect(await json("GET", B)).toEqual({ ok: true, has_update: false, updated_at: null });
  });

  it.each([
    ["comma-separated list", { SYNC_TOKENS: " , " + A + ",," + B + ", " }, [A, B]],
    ["newline-separated list", { SYNC_TOKENS: "\n " + A + " \r\n\r\n" + B + "\n" }, [A, B]],
    ["JSON object", { SYNC_TOKENS: JSON.stringify({ primary: A, wife: B, unused: "" }) }, [A, B]],
    ["JSON array", { SYNC_TOKENS: JSON.stringify([A, "", " ", B]) }, [A, B]],
    ["legacy single token", { SYNC_TOKEN: LEGACY }, [LEGACY]],
    ["combined secrets", { SYNC_TOKEN: LEGACY, SYNC_TOKENS: A + "," + B }, [A, B, LEGACY]],
    ["overlapping legacy and new secret", { SYNC_TOKEN: A, SYNC_TOKENS: A + "," + B }, [A, B]]
  ])("supports %s", async (_name, config, valid) => {
    env.SYNC_TOKEN = (config as { SYNC_TOKEN?: string }).SYNC_TOKEN;
    env.SYNC_TOKENS = (config as { SYNC_TOKENS?: string }).SYNC_TOKENS;

    for (const token of valid) {
      expect((await call("POST", token, "/sync", metricsA)).status).toBe(200);
      expect(store.has(prefix(token) + ":latest")).toBe(true);
      expect((await json("GET", token)).payload).toEqual(metricsA);
    }
    for (const method of ["GET", "POST", "DELETE"]) {
      expect((await call(method, "invalid-token", "/sync", method === "POST" ? metricsB : undefined)).status).toBe(401);
    }
  });

  it.each([
    {},
    { SYNC_TOKENS: " , \n , " },
    { SYNC_TOKENS: "[]" },
    { SYNC_TOKENS: "{}" },
    { SYNC_TOKENS: '{"primary":' },
    { SYNC_TOKENS: '{"primary":123}' },
    { SYNC_TOKENS: JSON.stringify({ primary: A, wife: A }) }
  ])("fails closed for missing or invalid configuration %#", async (config) => {
    env.SYNC_TOKENS = (config as { SYNC_TOKENS?: string }).SYNC_TOKENS;
    expect((await call("GET", A)).status).toBe(503);
    expect(access.every((key) => key.startsWith("reg:"))).toBe(true);
  });

  it("never exposes old shared data or data belonging to a revoked token", async () => {
    store.set("latest", JSON.stringify({ updated_at: now, payload: metricsB }));
    store.set("meta", JSON.stringify({ updated_at: now }));
    expect(await json("GET", A)).toEqual({ ok: true, has_update: false, updated_at: null });

    await json("POST", B, "/sync", metricsB);
    env.SYNC_TOKENS = JSON.stringify({ primary: A });
    for (const method of ["GET", "POST", "DELETE"]) {
      expect((await call(method, B, "/sync", method === "POST" ? metricsB : undefined)).status).toBe(401);
    }
    expect(await json("GET", A)).toEqual({ ok: true, has_update: false, updated_at: null });
  });

  it("keeps 90-day retention independent for each user", async () => {
    const old = new Date(Date.now() - 100 * 24 * 3600_000).toISOString();
    const oldMetrics = { data: { metrics: [{ name: "step_count", units: "count", data: [{ date: old, qty: 100 }] }] } };
    await json("POST", B, "/sync", oldMetrics);
    const beforeB = new Map(store);

    await json("POST", A, "/sync", oldMetrics);
    await json("POST", A, "/sync", metricsA);
    expect((await json("GET", A)).payload).toEqual({ data: { metrics: metricsA.data.metrics, workouts: [] } });
    for (const [key, value] of beforeB) expect(store.get(key)).toBe(value);
  });
});
