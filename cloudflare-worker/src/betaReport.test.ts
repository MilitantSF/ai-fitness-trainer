import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import worker, { BETA_REPORT_RETENTION, type Env } from "./index.ts";

const TOKEN = "test-relay-token-123456789";
const OTHER = "other-relay-token-987654321";
const prefixFor = (token: string) => "u:" + createHash("sha256").update(token).digest("hex").slice(0, 32);
const PREFIX = prefixFor(TOKEN);
const LATEST = PREFIX + ":latest";
const META = PREFIX + ":meta";
const BETA = PREFIX + ":beta:";
const ORIGIN = "https://militantsf.github.io";

describe("relay beta report storage", () => {
  let store: Map<string, string>;
  let env: Env;

  beforeEach(() => {
    store = new Map();
    env = {
      SYNC_TOKENS: JSON.stringify({ primary: TOKEN, partner: OTHER }),
      ALLOWED_ORIGIN: ORIGIN,
      HEALTH_SYNC_KV: {
        async get(key) {
          const value = store.get(key);
          return value === undefined ? null : JSON.parse(value);
        },
        async put(key, value) {
          store.set(key, value);
        },
        async delete(key) {
          store.delete(key);
        },
        async list(options) {
          const prefix = options?.prefix ?? "";
          return {
            keys: Array.from(store.keys()).filter((k) => k.startsWith(prefix)).sort().map((name) => ({ name })),
            list_complete: true
          };
        }
      }
    };
  });

  function call(method: string, options: { body?: unknown; token?: string | null; origin?: string } = {}): Promise<Response> {
    const headers = new Headers({ Origin: options.origin ?? ORIGIN });
    if (options.token !== null) headers.set("Authorization", "Bearer " + (options.token ?? TOKEN));
    let body: string | undefined;
    if (options.body !== undefined) {
      body = JSON.stringify(options.body);
      headers.set("Content-Type", "application/json");
    }
    return worker.fetch(new Request("https://relay.example.workers.dev/sync", { method, headers, body }), env);
  }

  const health = () => ({
    data: {
      metrics: [{ name: "resting_heart_rate", units: "bpm", data: [{ date: new Date(Date.now() - 3600_000).toISOString(), qty: 54 }] }],
      workouts: [{ name: "Running", start: new Date(Date.now() - 3 * 3600_000).toISOString(), end: new Date(Date.now() - 2 * 3600_000).toISOString() }]
    }
  });

  const report = (exportedAt: string, trigger = "midnight") => ({
    format: "fitness-ai-beta-report-1",
    exported_at: exportedAt,
    beta_trigger: trigger,
    beta_bundle_date: exportedAt.slice(0, 10),
    summary: { errors: 0 },
    grok_workout_captures: [],
    beta_session_events: []
  });

  it("stores a beta report under the user's beta key and leaves :latest and :meta untouched", async () => {
    expect((await call("POST", { body: health() })).status).toBe(200);
    const latestBefore = store.get(LATEST);
    const metaBefore = store.get(META);
    expect(latestBefore).toBeTruthy();

    const response = await call("POST", { body: report("2026-12-30T23:59:00.000-08:00") });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, beta_report: true });
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);

    const betaKeys = Array.from(store.keys()).filter((k) => k.startsWith(BETA));
    expect(betaKeys).toEqual([BETA + "2026-12-31T07:59:00.000Z:midnight"]);
    const saved = JSON.parse(store.get(betaKeys[0]!)!) as { report: { format: string } };
    expect(saved.report.format).toBe("fitness-ai-beta-report-1");
    expect(store.get(LATEST)).toBe(latestBefore);
    expect(store.get(META)).toBe(metaBefore);

    // The app's health GET still returns the health payload only.
    const got = await call("GET");
    const payload = (await got.json()) as { payload: { data: { metrics: unknown[] } } };
    expect(payload.payload.data.metrics).toHaveLength(1);
  });

  it("keeps reports from different users apart", async () => {
    await call("POST", { body: report("2026-12-30T23:59:00.000-08:00") });
    await call("POST", { body: report("2026-12-30T23:59:00.000-08:00"), token: OTHER });
    expect(Array.from(store.keys()).filter((k) => k.startsWith(BETA))).toHaveLength(1);
    expect(Array.from(store.keys()).filter((k) => k.startsWith(prefixFor(OTHER) + ":beta:"))).toHaveLength(1);
  });

  it("keeps only the newest 14 beta reports per user", async () => {
    expect(BETA_REPORT_RETENTION).toBe(14);
    for (let day = 1; day <= 17; day++) {
      const d = String(day).padStart(2, "0");
      expect((await call("POST", { body: report(`2026-12-${d}T23:59:00.000-08:00`) })).status).toBe(200);
    }
    // Same instant, different trigger: stored separately.
    await call("POST", { body: report("2026-12-17T23:59:00.000-08:00", "post_workout") });
    const keys = Array.from(store.keys()).filter((k) => k.startsWith(BETA)).sort();
    expect(keys).toHaveLength(14);
    expect(keys[0]).toBe(BETA + "2026-12-06T07:59:00.000Z:midnight");
    expect(keys).toContain(BETA + "2026-12-18T07:59:00.000Z:post_workout");
  });

  it("leaves the ordinary health payload path unchanged", async () => {
    const response = await call("POST", { body: health() });
    expect(response.status).toBe(200);
    const ack = (await response.json()) as Record<string, unknown>;
    expect(ack).toMatchObject({ ok: true, metrics_count: 1, workouts_count: 1 });
    expect(ack).not.toHaveProperty("beta_report");
    expect(store.has(LATEST)).toBe(true);
    expect(store.has(META)).toBe(true);
    expect(Array.from(store.keys()).some((k) => k.includes(":beta:"))).toBe(false);

    const bad = await call("POST", { body: { hello: "world" } });
    expect(bad.status).toBe(400);
  });

  it("rejects an unauthenticated beta report", async () => {
    for (const token of [null, "wrong-token"]) {
      const response = await call("POST", { body: report("2026-12-30T23:59:00.000-08:00"), token });
      expect(response.status).toBe(401);
    }
    expect(store.size).toBe(0);
  });

  it("answers the CORS preflight for the headers the app sends", async () => {
    const response = await worker.fetch(
      new Request("https://relay.example.workers.dev/sync", {
        method: "OPTIONS",
        headers: { Origin: ORIGIN, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "authorization,content-type" }
      }),
      env
    );
    expect(response.status).toBe(204);
    expect(response.headers.get("Access-Control-Allow-Headers")).toContain("Authorization");
  });
});
