import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import worker, { type Env } from "./index.ts";

const TOKEN = "test-relay-token-123456789";
const PREFIX = "u:" + createHash("sha256").update(TOKEN).digest("hex").slice(0, 32);
const LATEST = PREFIX + ":latest";
const META = PREFIX + ":meta";
const ORIGIN = "https://militantsf.github.io";

describe("Health Auto Export Cloudflare relay", () => {
  let store: Map<string, string>;
  let reads: string[];
  let env: Env;

  const recent = (hoursAgo = 1) => new Date(Date.now() - hoursAgo * 3600_000).toISOString();
  let payload: {
    data: {
      metrics: Array<{ name: string; units: string; data: Array<{ date: string; qty: number }> }>;
      workouts: Array<{ name: string; start: string; end: string }>;
    };
  };

  beforeEach(() => {
    store = new Map();
    reads = [];
    env = {
      SYNC_TOKEN: TOKEN,
      ALLOWED_ORIGIN: ORIGIN,
      HEALTH_SYNC_KV: {
        async get(key) {
          reads.push(key);
          const value = store.get(key);
          return value === undefined ? null : JSON.parse(value);
        },
        async put(key, value) { store.set(key, value); },
        async delete(key) { store.delete(key); }
      }
    };
    payload = {
      data: {
        metrics: [{ name: "resting_heart_rate", units: "bpm", data: [{ date: recent(), qty: 54 }] }],
        workouts: [{ name: "Running", start: recent(3), end: recent(2) }]
      }
    };
  });

  function call(
    method: string,
    path = "/sync",
    options: { body?: unknown; raw?: string; token?: string | null; headers?: Record<string, string> } = {}
  ): Promise<Response> {
    const headers = new Headers(options.headers);
    if (options.token !== null) headers.set("Authorization", `Bearer ${options.token ?? TOKEN}`);
    let body: string | undefined = options.raw;
    if (options.body !== undefined) {
      body = JSON.stringify(options.body);
      headers.set("Content-Type", "application/json");
    }
    return worker.fetch(new Request("https://relay.example.workers.dev" + path, { method, headers, body }), env);
  }

  it("serves an unauthenticated health check", async () => {
    const response = await call("GET", "/health", { token: null });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, service: "fitness-ai-health-relay" });
  });

  it("rejects missing and invalid tokens on every protected route", async () => {
    for (const [method, path] of [["POST", "/sync"], ["POST", "/"], ["GET", "/sync"], ["GET", "/"], ["DELETE", "/sync"]]) {
      for (const token of [null, "wrong-token"]) {
        const response = await call(method!, path, { token, ...(method === "POST" ? { body: payload } : {}) });
        expect(response.status).toBe(401);
      }
    }
    expect(store.size).toBe(0);
    // Unknown tokens may only check the self-registration list, never stored health data.
    expect(reads.every((key) => key.startsWith("reg:"))).toBe(true);
  });

  it("returns 503 when the Worker secret is not configured", async () => {
    delete env.SYNC_TOKEN;
    expect((await call("GET")).status).toBe(503);
    expect((await call("POST", "/sync", { body: payload })).status).toBe(503);
    expect((await call("GET", "/health", { token: null })).status).toBe(200);
  });

  it("stores standard exports and returns them through both GET routes", async () => {
    const response = await call("POST", "/sync", { body: payload });
    expect(response.status).toBe(200);
    const saved = await response.json();
    expect(saved).toEqual({
      ok: true,
      updated_at: expect.any(String),
      metrics_count: 1,
      workouts_count: 1
    });
    expect(new Date(saved.updated_at).toISOString()).toBe(saved.updated_at);
    expect(JSON.parse(store.get(LATEST)!)).toEqual({ updated_at: saved.updated_at, payload });
    expect(JSON.parse(store.get(META)!)).toEqual({ updated_at: saved.updated_at });

    for (const path of ["/sync", "/"]) {
      const result = await call("GET", path);
      expect(result.status).toBe(200);
      expect(result.headers.get("Cache-Control")).toBe("no-store");
      expect(await result.json()).toEqual({ ok: true, has_update: true, updated_at: saved.updated_at, payload });
    }
  });

  it("accepts top-level metrics and workouts posted to the root URL", async () => {
    const response = await call("POST", "/", { body: { metrics: payload.data.metrics } });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, metrics_count: 1, workouts_count: 0 });
    expect((await call("POST", "/", { body: { workouts: [] } })).status).toBe(200);
  });

  it("preserves separate metrics and workouts automations and deduplicates repeated uploads", async () => {
    await call("POST", "/sync", { body: { data: { metrics: payload.data.metrics } } });
    await call("POST", "/sync", { body: { data: { workouts: payload.data.workouts } } });
    const changed = structuredClone(payload);
    changed.data.metrics[0]!.data[0]!.qty = 56;
    await call("POST", "/sync", { body: changed });

    const result = await (await call("GET")).json();
    expect(result.payload).toEqual(changed);

    await call("POST", "/sync", { body: { data: {} } });
    const afterEmpty = await (await call("GET")).json();
    expect(afterEmpty).toEqual(result);
  });

  it("drops relay readings older than 90 days when merging a new upload", async () => {
    const old = { data: { metrics: [{ name: "step_count", units: "count", data: [{ date: recent(24 * 100), qty: 10 }] }] } };
    await call("POST", "/sync", { body: old });
    await call("POST", "/sync", { body: payload });
    expect((await (await call("GET")).json()).payload).toEqual(payload);
  });

  it("returns lightweight unchanged responses without reading the full payload", async () => {
    expect(await (await call("GET")).json()).toEqual({ ok: true, has_update: false, updated_at: null });
    const saved = await (await call("POST", "/sync", { body: payload })).json();

    for (const since of [saved.updated_at, "9999-01-01T00:00:00.000Z"]) {
      reads.length = 0;
      const response = await call("GET", "/sync?since=" + encodeURIComponent(since));
      expect(await response.json()).toEqual({ ok: true, has_update: false, updated_at: saved.updated_at });
      expect(reads).toEqual([META]);
    }

    const older = new Date(Date.parse(saved.updated_at) - 1).toISOString();
    expect(await (await call("GET", "/sync?since=" + encodeURIComponent(older))).json())
      .toMatchObject({ has_update: true, payload });
    expect((await call("GET", "/sync?since=invalid")).status).toBe(400);
  });

  it("recovers data if the metadata write is missing", async () => {
    await call("POST", "/sync", { body: payload });
    store.delete(META);
    expect(await (await call("GET")).json()).toMatchObject({ has_update: true, payload });
  });

  it("deletes both stored keys", async () => {
    await call("POST", "/sync", { body: payload });
    const response = await call("DELETE");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, cleared: true });
    expect(store.size).toBe(0);
    expect(await (await call("GET")).json()).toEqual({ ok: true, has_update: false, updated_at: null });
  });

  it("rejects malformed and unrelated payloads without replacing stored data", async () => {
    await call("POST", "/sync", { body: payload });
    const before = new Map(store);
    for (const raw of ["not json", "[]", "null", "{}", '{"data":{"metrics":"bad"}}', '{"workouts":{}}']) {
      expect((await call("POST", "/sync", { raw })).status).toBe(400);
    }
    expect(store).toEqual(before);
  });

  it("enforces the 10 MB limit for declared and streamed bodies", async () => {
    const declared = await call("POST", "/sync", {
      body: payload,
      headers: { "Content-Length": String(10 * 1024 * 1024 + 1) }
    });
    expect(declared.status).toBe(413);

    const chunk = new Uint8Array(1024 * 1024);
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent++ < 11) controller.enqueue(chunk);
        else controller.close();
      }
    });
    const request = new Request("https://relay.example.workers.dev/sync", {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}` },
      body: stream,
      duplex: "half"
    } as RequestInit);
    expect((await worker.fetch(request, env)).status).toBe(413);
    expect(store.size).toBe(0);
  });

  it("allows CORS only for the configured site and local development", async () => {
    for (const origin of [ORIGIN, "http://localhost:5173", "http://127.0.0.1:4173", "http://localhost"]) {
      const response = await call("OPTIONS", "/sync", {
        token: null,
        headers: { Origin: origin, "Access-Control-Request-Method": "GET" }
      });
      expect(response.status).toBe(204);
      expect(response.headers.get("Access-Control-Allow-Origin")).toBe(origin);
      expect(response.headers.get("Access-Control-Allow-Headers")).toBe("Authorization, Content-Type");
      expect(response.headers.get("Access-Control-Allow-Methods")).toContain("DELETE");
    }

    for (const origin of ["https://evil.example", "https://militantsf.github.io.evil.example", "http://localhost.evil.example", "null"]) {
      const preflight = await call("OPTIONS", "/sync", { token: null, headers: { Origin: origin } });
      expect(preflight.status).toBe(403);
      expect(preflight.headers.get("Access-Control-Allow-Origin")).toBeNull();
      const response = await call("GET", "/sync", { headers: { Origin: origin } });
      expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
    }

    const unauthorized = await call("GET", "/sync", { token: null, headers: { Origin: ORIGIN } });
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);

    delete env.ALLOWED_ORIGIN;
    expect((await call("GET", "/health", { headers: { Origin: ORIGIN } })).headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
    env.ALLOWED_ORIGIN = "https://fitness.example";
    expect((await call("GET", "/health", { headers: { Origin: "https://fitness.example" } })).headers.get("Access-Control-Allow-Origin"))
      .toBe("https://fitness.example");
  });

  it("handles unknown routes and storage errors without exposing details", async () => {
    expect((await call("GET", "/unknown")).status).toBe(404);
    expect((await call("PUT", "/sync")).status).toBe(405);
    env.HEALTH_SYNC_KV.get = async () => { throw new Error("private storage detail"); };
    const response = await call("GET");
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("private storage detail");
  });
});
