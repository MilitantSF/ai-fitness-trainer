import { afterEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { FitnessDb } from "../db/client.ts";
import { DB_NAME } from "../db/schema.ts";
import { seedParametersAndProfile } from "../parameters/engine.ts";
import { setSecret } from "../secrets/store.ts";
import { DEFAULT_HAE_RELAY_URL } from "./healthAutoExportSync.ts";
import { buildOuraAuthUrl, handleOuraOAuthCallback, refreshOuraToken, syncOuraData } from "./oura.ts";
import { setAppSetting } from "./settingsStore.ts";

describe("Oura client relay routing", () => {
  let db: FitnessDb | null = null;
  afterEach(() => {
    db?.close();
    db = null;
  });

  it.each([
    ["", DEFAULT_HAE_RELAY_URL],
    ["https://custom-relay.example/", "https://custom-relay.example"],
    ["https://custom-relay.example/sync", "https://custom-relay.example"]
  ])("routes exchange, refresh, and collection fetches for configured relay %j", async (configured, base) => {
    db = await FitnessDb.open(DB_NAME, new IDBFactory());
    await seedParametersAndProfile(db);
    if (configured) await setAppSetting(db, "hae_relay_url", configured);

    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      calls.push({ url, init });
      if (url === base + "/oura/token") {
        return new Response(JSON.stringify({ access_token: "access", refresh_token: "refresh", expires_in: 3600 }));
      }
      return new Response(JSON.stringify({ data: [] }));
    };

    const { url, session } = await buildOuraAuthUrl("client", "https://example.github.io/app/");
    expect(url.startsWith("https://cloud.ouraring.com/oauth/authorize?")).toBe(true);
    expect((await handleOuraOAuthCallback(db, "?code=abc&state=" + session.state, { fetchImpl, pkceSession: session })).ok).toBe(true);
    expect((await refreshOuraToken(db, { fetchImpl })).ok).toBe(true);
    expect((await syncOuraData(db, { fetchImpl, delayImpl: async () => {} })).ok).toBe(true);

    expect(calls.slice(0, 2).map((c) => c.url)).toEqual([base + "/oura/token", base + "/oura/token"]);
    expect(new URLSearchParams(String(calls[0]!.init?.body)).get("grant_type")).toBe("authorization_code");
    expect(new URLSearchParams(String(calls[1]!.init?.body)).get("grant_type")).toBe("refresh_token");
    expect(calls.slice(2).map((c) => {
      const u = new URL(c.url);
      return u.origin + u.pathname;
    })).toEqual([
      base + "/oura/v2/usercollection/daily_readiness",
      base + "/oura/v2/usercollection/daily_sleep",
      base + "/oura/v2/usercollection/sleep"
    ]);
    const first = calls[2]!;
    expect(new Headers(first.init?.headers).get("Authorization")).toBe("Bearer access");
    expect(new URL(first.url).searchParams.has("start_date")).toBe(true);
    expect(calls.some((c) => c.url.includes("api.ouraring.com"))).toBe(false);
  });

  it("does not send Oura credentials to an insecure configured relay", async () => {
    db = await FitnessDb.open(DB_NAME, new IDBFactory());
    await seedParametersAndProfile(db);
    await setAppSetting(db, "hae_relay_url", "http://insecure.example");
    await setSecret(db, "oura_access_token", "access");
    let called = false;
    const result = await syncOuraData(db, {
      fetchImpl: async () => {
        called = true;
        return new Response("{}");
      },
      delayImpl: async () => {}
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("https://");
    expect(called).toBe(false);
  });

  it("syncs when fetchImpl rejects calls with an incorrect receiver", async () => {
    db = await FitnessDb.open(DB_NAME, new IDBFactory());
    await seedParametersAndProfile(db);
    await setSecret(db, "oura_access_token", "access");

    let calls = 0;
    const fetchImpl: typeof fetch = async function (this: unknown) {
      calls += 1;
      if (this !== undefined && this !== globalThis) {
        throw new TypeError("Can only call Window.fetch on instances of Window");
      }
      return new Response(JSON.stringify({ data: [] }));
    };

    const result = await syncOuraData(db, { fetchImpl, delayImpl: async () => {} });
    expect(result.ok).toBe(true);
    expect(result.status).toBe("connected");
    expect(result.error).toBeNull();
    expect(result.corsBlocked).toBe(false);
    expect(calls).toBe(3);
  });

  it.each([
    ["Illegal invocation", new TypeError("Illegal invocation")],
    ["Window.fetch receiver", new TypeError("Can only call Window.fetch on instances of Window")],
    ["unrelated TypeError", new TypeError("Cannot read properties of undefined (reading 'data')")]
  ])("preserves the original error for %s", async (_label, error) => {
    db = await FitnessDb.open(DB_NAME, new IDBFactory());
    await seedParametersAndProfile(db);
    await setSecret(db, "oura_access_token", "access");

    const fetchImpl: typeof fetch = async () => {
      throw error;
    };
    const result = await syncOuraData(db, { fetchImpl, delayImpl: async () => {} });
    expect(result.ok).toBe(false);
    expect(result.corsBlocked).toBe(false);
    expect(result.error).toBe(error.message);
  });

  it.each([
    ["Failed to fetch", new TypeError("Failed to fetch")],
    ["Load failed", new TypeError("Load failed")],
    ["NetworkError", new TypeError("NetworkError when attempting to fetch resource.")],
    ["generic TypeError", new TypeError()],
    ["fetch failed", new TypeError("fetch failed")]
  ])("detects %s as a CORS or network error", async (_label, error) => {
    db = await FitnessDb.open(DB_NAME, new IDBFactory());
    await seedParametersAndProfile(db);
    await setSecret(db, "oura_access_token", "access");

    const result = await syncOuraData(db, {
      fetchImpl: async () => {
        throw error;
      },
      delayImpl: async () => {}
    });
    expect(result.ok).toBe(false);
    expect(result.corsBlocked).toBe(true);
    expect(result.status).toBe("cors_blocked");
  });
});

describe("beta readiness: Oura auto-sync", () => {
  it("syncs only when connected and the last sync is older than the throttle", async () => {
    const { autoSyncOuraIfDue } = await import("./oura.ts");
    const d = await FitnessDb.open(DB_NAME, new IDBFactory());
    await seedParametersAndProfile(d);
    let calls = 0;
    const sync = async () => {
      calls += 1;
      return { ok: true, daysSynced: 1, status: "connected" as const, error: null, corsBlocked: false };
    };
    const now = new Date("2026-12-28T12:00:00-08:00");
    expect(await autoSyncOuraIfDue(d, { now, sync })).toBeNull();
    await setSecret(d, "oura_access_token", "token");
    await setAppSetting(d, "oura_last_sync_at", new Date(now.getTime() - 5 * 60_000).toISOString());
    expect(await autoSyncOuraIfDue(d, { now, sync })).toBeNull();
    await setAppSetting(d, "oura_last_sync_at", new Date(now.getTime() - 20 * 60_000).toISOString());
    expect((await autoSyncOuraIfDue(d, { now, sync }))?.ok).toBe(true);
    expect(calls).toBe(1);
    d.close();
  });

  it("uses plain language for Oura errors", async () => {
    const d = await FitnessDb.open(DB_NAME, new IDBFactory());
    await seedParametersAndProfile(d);
    const expired = await handleOuraOAuthCallback(d, "?code=abc&state=xyz", { pkceSession: null });
    expect(expired.error).toBe("Your Oura sign-in timed out. Tap Connect Oura Ring to try again.");
    const declined = await handleOuraOAuthCallback(d, "?error=access_denied");
    expect(declined.error).toMatch(/cancelled/);
    d.close();
  });
});
