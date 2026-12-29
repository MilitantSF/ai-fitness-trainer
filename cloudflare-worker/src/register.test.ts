import { createHash, randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import worker, { MAX_REGISTRATIONS_PER_IP_PER_DAY, MAX_SELF_REGISTERED_USERS, type Env } from "./index.ts";

const ORIGIN = "https://militantsf.github.io";
const PRIMARY = "primary-user-token-for-tests";
const PARTNER = "partner-user-token-for-tests";

const sha = (v: string) => createHash("sha256").update(v).digest("hex");
const freshToken = () => randomBytes(32).toString("hex");
const bucket = (token: string) => "u:" + sha(token).slice(0, 32);

describe("Self-service sync token registration", () => {
  let store: Map<string, string>;
  let puts: { key: string; options?: { expirationTtl?: number } }[];
  let env: Env;

  beforeEach(() => {
    store = new Map();
    puts = [];
    env = {
      SYNC_TOKENS: JSON.stringify({ primary: PRIMARY, partner: PARTNER }),
      ALLOWED_ORIGIN: ORIGIN,
      HEALTH_SYNC_KV: {
        async get(key) {
          const value = store.get(key);
          return value === undefined ? null : JSON.parse(value);
        },
        async put(key, value, options) {
          puts.push({ key, options });
          store.set(key, value);
        },
        async delete(key) {
          store.delete(key);
        }
      }
    };
  });

  function register(body: unknown, headers: Record<string, string> = { Origin: ORIGIN }, method = "POST") {
    return worker.fetch(new Request("https://relay.example.workers.dev/register", {
      method,
      headers: { "Content-Type": "application/json", ...headers },
      ...(method === "POST" ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {})
    }), env);
  }

  function sync(method: string, token: string, body?: unknown) {
    return worker.fetch(new Request("https://relay.example.workers.dev/sync", {
      method,
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    }), env);
  }

  it("registers a valid hash, stores only the hash, and is idempotent", async () => {
    const token = freshToken();
    const hash = sha(token);
    const res = await register({ token_hash: hash });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(JSON.parse(store.get("reg:" + hash)!)).toMatchObject({ created_at: expect.any(String) });
    expect(JSON.parse(store.get("regcount:total")!)).toBe(1);
    // The raw token is never stored anywhere.
    for (const [key, value] of store) {
      expect(key).not.toContain(token);
      expect(value).not.toContain(token);
    }

    const again = await register({ token_hash: hash });
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ ok: true });
    expect(JSON.parse(store.get("regcount:total")!)).toBe(1);
  });

  it("allows localhost dev origins", async () => {
    expect((await register({ token_hash: sha(freshToken()) }, { Origin: "http://localhost:5173" })).status).toBe(200);
  });

  it("rejects a disallowed or missing origin with 403", async () => {
    const hash = sha(freshToken());
    for (const headers of [{ Origin: "https://evil.example" }, { Origin: "https://militantsf.github.io.evil.example" }, {} as Record<string, string>]) {
      const res = await register({ token_hash: hash }, headers);
      expect(res.status).toBe(403);
    }
    expect(store.has("reg:" + hash)).toBe(false);
  });

  it("rejects malformed hashes and bodies with 400", async () => {
    const hash = sha(freshToken());
    for (const body of [
      { token_hash: hash.toUpperCase() },
      { token_hash: hash.slice(0, 63) },
      { token_hash: hash + "0" },
      { token_hash: "z".repeat(64) },
      { token_hash: 123 },
      {},
      [],
      "not json"
    ]) {
      expect((await register(body)).status).toBe(400);
    }
    expect(store.size).toBe(0);
  });

  it("rejects non-POST methods", async () => {
    expect((await register(undefined, { Origin: ORIGIN }, "GET")).status).toBe(405);
  });

  it("limits new registrations per IP per day and sets a 24h TTL", async () => {
    for (let i = 0; i < MAX_REGISTRATIONS_PER_IP_PER_DAY; i++) {
      expect((await register({ token_hash: sha(freshToken()) }, { Origin: ORIGIN, "CF-Connecting-IP": "203.0.113.9" })).status).toBe(200);
    }
    const limited = await register({ token_hash: sha(freshToken()) }, { Origin: ORIGIN, "CF-Connecting-IP": "203.0.113.9" });
    expect(limited.status).toBe(429);
    expect((await register({ token_hash: sha(freshToken()) }, { Origin: ORIGIN, "CF-Connecting-IP": "203.0.113.10" })).status).toBe(200);
    const ipPuts = puts.filter((p) => p.key.startsWith("regip:"));
    expect(ipPuts.length).toBe(MAX_REGISTRATIONS_PER_IP_PER_DAY + 1);
    expect(ipPuts.every((p) => p.options?.expirationTtl === 86400)).toBe(true);
    expect(ipPuts.some((p) => p.key.includes("203.0.113"))).toBe(false);
  });

  it("does not count idempotent repeats against the IP limit", async () => {
    const hash = sha(freshToken());
    for (let i = 0; i < MAX_REGISTRATIONS_PER_IP_PER_DAY + 3; i++) {
      expect((await register({ token_hash: hash }, { Origin: ORIGIN, "CF-Connecting-IP": "203.0.113.9" })).status).toBe(200);
    }
  });

  it("returns 503 with a plain message when the global cap is reached", async () => {
    store.set("regcount:total", JSON.stringify(MAX_SELF_REGISTERED_USERS));
    const res = await register({ token_hash: sha(freshToken()) });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false, error: "New sign-ups are full right now." });
  });

  it("lets a registered token sync only its own bucket while configured users keep working", async () => {
    const token = freshToken();
    expect((await register({ token_hash: sha(token) })).status).toBe(200);
    const now = new Date().toISOString();
    const mine = { data: { metrics: [{ name: "resting_heart_rate", units: "bpm", data: [{ date: now, qty: 55 }] }] } };
    const theirs = { data: { metrics: [{ name: "resting_heart_rate", units: "bpm", data: [{ date: now, qty: 70 }] }] } };

    expect((await sync("POST", token, mine)).status).toBe(200);
    expect((await sync("POST", PRIMARY, theirs)).status).toBe(200);
    expect(store.has(bucket(token) + ":latest")).toBe(true);
    expect(store.has(bucket(PRIMARY) + ":latest")).toBe(true);

    const got = await sync("GET", token);
    expect(got.status).toBe(200);
    expect(await got.json()).toMatchObject({ ok: true, has_update: true, payload: mine });

    const primary = await sync("GET", PRIMARY);
    expect(await primary.json()).toMatchObject({ payload: theirs });

    expect((await sync("GET", PARTNER)).status).toBe(200);
    expect(await (await sync("GET", PARTNER)).json()).toMatchObject({ has_update: false });

    // An unregistered random token is still rejected.
    expect((await sync("GET", freshToken())).status).toBe(401);

    expect((await sync("DELETE", token)).status).toBe(200);
    expect(store.has(bucket(token) + ":latest")).toBe(false);
    expect(store.has(bucket(PRIMARY) + ":latest")).toBe(true);
  });

  it("accepts registered tokens even when no configured tokens exist", async () => {
    const token = freshToken();
    expect((await register({ token_hash: sha(token) })).status).toBe(200);
    delete env.SYNC_TOKENS;
    expect((await sync("GET", token)).status).toBe(200);
    expect((await sync("GET", freshToken())).status).toBe(503);
  });
});
