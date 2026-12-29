import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import worker, { type Env } from "../../cloudflare-worker/src/index.ts";
import { exportBackupJson, restoreFromBackupJson } from "../backup/backup.ts";
import { resetAllAppData } from "../backup/reset.ts";
import { appendDebugLog } from "../debug-log/logger.ts";
import { FitnessDb } from "../db/client.ts";
import { DB_NAME } from "../db/schema.ts";
import { seedParametersAndProfile } from "../parameters/engine.ts";
import { getSecret, setSecret } from "../secrets/store.ts";
import { wireHealthRelayHandlers } from "../ui/handlers/healthRelayHandlers.ts";
import type { HandlerContext } from "../ui/handlers/context.ts";
import { renderSettingsView } from "../ui/settingsView.ts";
import type { AppState } from "../ui/state.ts";
import {
  clearHealthAutoExportRelay,
  DEFAULT_HAE_RELAY_URL,
  normalizeRelayUrl,
  saveAndTestHealthAutoExportRelay,
  syncHealthAutoExportFromRelay,
  testHealthAutoExportRelay
} from "./healthAutoExportSync.ts";
import { loadIntegrationSettings, setAppSetting } from "./settingsStore.ts";

const BASE = "https://fitness-ai-health-relay.example.workers.dev";
const TOKEN = "synthetic-health-relay-secret-123";
const T0 = new Date();
const minutes = (n: number) => new Date(T0.getTime() + n * 60_000);

describe("Health Auto Export automatic sync", () => {
  let db: FitnessDb;
  let kv: Map<string, string>;
  let env: Env;
  let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;

  const payload = {
    data: {
      metrics: [
        { name: "weight_body_mass", units: "kg", data: [{ date: T0.toISOString(), qty: 81.25 }] },
        { name: "resting_heart_rate", units: "bpm", data: [{ date: T0.toISOString(), qty: 53 }] }
      ],
      workouts: [
        { name: "Rowing", start: new Date(T0.getTime() - 3600_000).toISOString(), end: T0.toISOString(), duration: 3600 }
      ]
    }
  };

  beforeEach(async () => {
    db = await FitnessDb.open(DB_NAME, new IDBFactory());
    await seedParametersAndProfile(db);
    kv = new Map();
    env = {
      SYNC_TOKEN: TOKEN,
      HEALTH_SYNC_KV: {
        get: async (key) => kv.has(key) ? JSON.parse(kv.get(key)!) : null,
        put: async (key, value) => { kv.set(key, value); },
        delete: async (key) => { kv.delete(key); }
      }
    };
    fetchMock = vi.fn<typeof fetch>(async (input, init) => worker.fetch(new Request(input, init), env));
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    db.close();
  });

  async function configure() {
    await setAppSetting(db, "hae_relay_url", BASE);
    await setSecret(db, "hae_relay_token", TOKEN);
  }

  async function upload(body: unknown = payload) {
    const response = await worker.fetch(new Request(BASE + "/sync", {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify(body)
    }), env);
    expect(response.status).toBe(200);
    return await response.json() as { updated_at: string };
  }

  function state(): AppState {
    return {
      db,
      tab: "settings",
      settingsSubmenu: "integrations",
      online: true,
      selectedParamGroup: "ALL",
      paramMessages: {},
      notice: null,
      pendingRestoreJson: null
    } as unknown as AppState;
  }

  it("normalizes HTTPS and local development URLs", () => {
    expect(normalizeRelayUrl(`  ${BASE}/sync/  `)).toBe(BASE);
    expect(normalizeRelayUrl(BASE + "/")).toBe(BASE);
    expect(normalizeRelayUrl(BASE + "//")).toBe(BASE);
    expect(normalizeRelayUrl(BASE + "/sync")).toBe(BASE);
    expect(normalizeRelayUrl("https://example.com/relay/sync")).toBe("https://example.com/relay");
    expect(normalizeRelayUrl("http://localhost:8787/sync")).toBe("http://localhost:8787");
    expect(normalizeRelayUrl("http://127.0.0.1:8787/")).toBe("http://127.0.0.1:8787");
  });

  it.each([
    "", "not a url", "http://example.com", "http://localhost.example.com",
    "ftp://example.com", "javascript:alert(1)", "https://user:pass@example.com",
    "https://example.com?token=abc", "https://example.com/#fragment"
  ])("rejects unsafe or invalid relay URL %s", (url) => {
    expect(() => normalizeRelayUrl(url)).toThrow();
  });

  it("loads safe defaults for existing installations", async () => {
    await setAppSetting(db, "oura_client_id", "existing-client");
    expect(await loadIntegrationSettings(db)).toMatchObject({
      oura_client_id: "existing-client",
      hae_relay_url: "",
      hae_last_synced_at: null,
      hae_last_sync_status: null,
      hae_last_checked_at: null
    });
  });

  it("does nothing when the token is missing", async () => {
    expect(await syncHealthAutoExportFromRelay(db)).toEqual({ status: "unconfigured" });
    await setAppSetting(db, "hae_relay_url", BASE);
    expect(await syncHealthAutoExportFromRelay(db)).toEqual({ status: "unconfigured" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("pre-fills and uses the default relay when unset, while custom URLs override it", async () => {
    const expectedDefault = "https://fitness-ai-health-relay.militantsf.workers.dev";
    expect(DEFAULT_HAE_RELAY_URL).toBe(expectedDefault);
    const initial = await renderSettingsView(state());
    expect(initial).toContain('value="' + expectedDefault + '"');
    expect(initial).not.toContain('data-action="hae-relay-clear"');

    await upload();
    await setSecret(db, "hae_relay_token", TOKEN);
    expect((await syncHealthAutoExportFromRelay(db, { force: true })).status).toBe("synced");
    expect(String(fetchMock.mock.calls.at(-1)![0])).toBe(expectedDefault + "/sync");

    await setAppSetting(db, "hae_relay_url", "");
    expect((await syncHealthAutoExportFromRelay(db, { force: true })).status).toBe("synced");
    expect(String(fetchMock.mock.calls.at(-1)![0])).toBe(expectedDefault + "/sync");

    await setAppSetting(db, "hae_relay_url", BASE);
    const custom = await renderSettingsView(state());
    expect(custom).toContain('value="' + BASE + '"');
    expect(custom).not.toContain('value="' + expectedDefault + '"');
    expect((await syncHealthAutoExportFromRelay(db, { force: true })).status).toBe("synced");
    expect(String(fetchMock.mock.calls.at(-1)![0])).toBe(BASE + "/sync");

    await clearHealthAutoExportRelay(db);
    expect(await renderSettingsView(state())).toContain('value="' + expectedDefault + '"');
    expect(await syncHealthAutoExportFromRelay(db)).toEqual({ status: "unconfigured" });

    expect((await saveAndTestHealthAutoExportRelay(db, DEFAULT_HAE_RELAY_URL, TOKEN)).ok).toBe(true);
    expect((await loadIntegrationSettings(db)).hae_relay_url).toBe(expectedDefault);
  });

  it("tests the authenticated connection with a lightweight request", async () => {
    const empty = await testHealthAutoExportRelay(db, BASE + "/sync", TOKEN);
    expect(empty.ok).toBe(true);
    expect(empty.message).toContain("Waiting for data");
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(new URL(String(url)).searchParams.get("since")).toBe("9999-01-01T00:00:00.000Z");
    expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${TOKEN}`);

    await upload();
    expect((await testHealthAutoExportRelay(db, BASE, TOKEN)).message).toContain("ready to sync");
    const bad = await testHealthAutoExportRelay(db, BASE, "incorrect-token");
    expect(bad.ok).toBe(false);
    expect(bad.message).toContain("sync token was not accepted");

    const logs = await db.getAll("debug_log");
    expect(logs.map((log) => log.http_status)).toEqual([200, 200, 401]);
    expect(JSON.stringify(logs)).not.toContain(TOKEN);
    expect(JSON.stringify(logs)).not.toContain("incorrect-token");
  });

  it("imports, throttles, checks for updates, and forces duplicate-free reimports", async () => {
    await configure();
    const uploaded = await upload();

    const first = await syncHealthAutoExportFromRelay(db, { now: T0 });
    expect(first.status).toBe("synced");
    if (first.status === "synced") {
      expect(first.imported.summary.metrics_added).toBe(2);
      expect(first.imported.summary.workouts_added).toBe(1);
    }
    expect(new URL(String(fetchMock.mock.calls[0]![0])).searchParams.has("since")).toBe(false);
    expect(await loadIntegrationSettings(db)).toMatchObject({
      hae_last_synced_at: uploaded.updated_at,
      hae_last_sync_status: "Synced 2 metrics, 1 workouts"
    });

    expect(await syncHealthAutoExportFromRelay(db, { now: minutes(4) })).toEqual({ status: "throttled" });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    expect(await syncHealthAutoExportFromRelay(db, { now: minutes(5) })).toEqual({ status: "up_to_date" });
    expect(new URL(String(fetchMock.mock.calls[1]![0])).searchParams.get("since")).toBe(uploaded.updated_at);
    expect((await loadIntegrationSettings(db)).hae_last_sync_status).toBe("Up to date");
    expect(await syncHealthAutoExportFromRelay(db, { now: minutes(6) })).toEqual({ status: "throttled" });

    const forced = await syncHealthAutoExportFromRelay(db, { force: true, now: minutes(6) });
    expect(forced.status).toBe("synced");
    expect(new URL(String(fetchMock.mock.calls[2]![0])).searchParams.has("since")).toBe(false);
    expect(await db.count("healthkit_metrics")).toBe(2);
    expect(await db.count("healthkit_workouts")).toBe(1);

    await upload({ data: { workouts: [{
      name: "Cycling",
      start: new Date(T0.getTime() - 7200_000).toISOString(),
      end: new Date(T0.getTime() - 5400_000).toISOString()
    }] } });
    const next = await syncHealthAutoExportFromRelay(db, { now: minutes(12) });
    expect(next.status).toBe("synced");
    expect(await db.count("healthkit_workouts")).toBe(2);

    const logs = JSON.stringify(await db.getAll("debug_log"));
    expect(logs).not.toContain(TOKEN);
    expect(logs).not.toContain("weight_body_mass");
    expect(logs).not.toContain("81.25");
  });

  it("handles an empty relay as up to date", async () => {
    await configure();
    expect(await syncHealthAutoExportFromRelay(db, { now: T0 })).toEqual({ status: "up_to_date" });
    expect((await loadIntegrationSettings(db)).hae_last_synced_at).toBeNull();
  });

  it.each(["offline", "unauthorized", "server", "malformed", "incomplete"])(
    "records a %s error without advancing the sync cursor and retries later",
    async (kind) => {
      await configure();
      const previous = "2026-12-01T00:00:00.000Z";
      await setAppSetting(db, "hae_last_synced_at", previous);
      fetchMock.mockImplementationOnce(async () => {
        if (kind === "offline") throw new TypeError(`Failed to fetch ${TOKEN}`);
        if (kind === "unauthorized") return new Response("", { status: 401 });
        if (kind === "server") return new Response("", { status: 500 });
        if (kind === "malformed") return new Response("not json", { status: 200 });
        return Response.json({ ok: true, has_update: true, updated_at: new Date().toISOString() });
      });

      const result = await syncHealthAutoExportFromRelay(db, { now: T0 });
      expect(result.status).toBe("error");
      const settings = await loadIntegrationSettings(db);
      expect(settings.hae_last_synced_at).toBe(previous);
      expect(settings.hae_last_sync_status).toMatch(/^Sync failed:/);
      expect(JSON.stringify(await db.getAll("debug_log"))).not.toContain(TOKEN);

      await upload();
      expect((await syncHealthAutoExportFromRelay(db, { force: true })).status).toBe("synced");
    }
  );

  it("does not import twice when automatic syncs overlap", async () => {
    await configure();
    await upload();
    const results = await Promise.all([
      syncHealthAutoExportFromRelay(db, { now: T0 }),
      syncHealthAutoExportFromRelay(db, { now: T0 })
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["synced", "throttled"]);
    expect(await db.count("healthkit_metrics")).toBe(2);
  });

  it("saves an encrypted token, reuses it, rejects sending it to another URL, and clears it", async () => {
    await upload();
    const saved = await saveAndTestHealthAutoExportRelay(db, BASE + "/sync/", TOKEN);
    expect(saved.ok).toBe(true);
    expect((await getSecret(db, "hae_relay_token"))?.value).toBe(TOKEN);

    const record = await db.get("secrets", "hae_relay_token");
    expect(record && "ciphertext" in record).toBe(true);
    if (record && "ciphertext" in record) {
      expect(new TextDecoder().decode(record.ciphertext)).not.toContain(TOKEN);
    }
    expect(JSON.stringify(await db.getAll("onboarding_responses"))).not.toContain(TOKEN);
    expect(await db.count("healthkit_metrics")).toBe(2);

    expect((await saveAndTestHealthAutoExportRelay(db, BASE, "")).ok).toBe(true);
    const calls = fetchMock.mock.calls.length;
    const changed = await saveAndTestHealthAutoExportRelay(db, "https://other.example.com", "");
    expect(changed.ok).toBe(false);
    expect(fetchMock.mock.calls.length).toBe(calls);
    expect((await loadIntegrationSettings(db)).hae_relay_url).toBe(BASE);

    await setSecret(db, "xai_api_key", "other-existing-key");
    await clearHealthAutoExportRelay(db);
    expect(await getSecret(db, "hae_relay_token")).toBeNull();
    expect((await getSecret(db, "xai_api_key"))?.value).toBe("other-existing-key");
    expect(await loadIntegrationSettings(db)).toMatchObject({
      hae_relay_url: "",
      hae_last_synced_at: null,
      hae_last_sync_status: null
    });
    expect(await db.count("healthkit_metrics")).toBe(2);
    expect(await syncHealthAutoExportFromRelay(db)).toEqual({ status: "unconfigured" });
  });

  it("redacts saved relay tokens and relay token fields from debug logs", async () => {
    await configure();
    await appendDebugLog(db, {
      service: "test",
      endpoint: "/test",
      http_status: 200,
      latency_ms: 1,
      zdr_header: null,
      raw_response: `plain ${TOKEN} {"hae_relay_token":"unsaved-one","SYNC_TOKEN":"unsaved-two"} Authorization: Bearer unsaved-three`
    });
    const logs = JSON.stringify(await db.getAll("debug_log"));
    for (const secret of [TOKEN, "unsaved-one", "unsaved-two", "unsaved-three"]) {
      expect(logs).not.toContain(secret);
    }
  });

  it.each(["clear", "reset", "restore"])("does not import an in-flight response after %s", async (action) => {
    await configure();
    const backup = await exportBackupJson(db);
    let release!: (response: Response) => void;
    let started!: () => void;
    const began = new Promise<void>((resolve) => { started = resolve; });
    fetchMock.mockImplementationOnce(() => {
      started();
      return new Promise<Response>((resolve) => { release = resolve; });
    });

    const pending = syncHealthAutoExportFromRelay(db, { now: T0 });
    await began;
    let mutation: Promise<unknown>;
    if (action === "clear") mutation = clearHealthAutoExportRelay(db);
    else if (action === "reset") mutation = resetAllAppData(db);
    else mutation = restoreFromBackupJson(db, backup.json);

    if (action !== "clear") await mutation!;
    release(Response.json({ ok: true, has_update: true, updated_at: new Date().toISOString(), payload }));
    expect((await pending).status).toBe("error");
    await mutation!;
    expect(await db.count("healthkit_metrics")).toBe(0);
  });

  it("keeps the token when restoring the same relay and removes it for a different restored relay", async () => {
    const emptyBackup = await exportBackupJson(db);
    await configure();
    const configuredBackup = await exportBackupJson(db);
    expect(configuredBackup.json).not.toContain(TOKEN);

    await restoreFromBackupJson(db, configuredBackup.json);
    expect((await getSecret(db, "hae_relay_token"))?.value).toBe(TOKEN);
    await restoreFromBackupJson(db, emptyBackup.json);
    expect(await getSecret(db, "hae_relay_token")).toBeNull();
  });

  it("renders automatic sync above manual import without exposing the saved token", async () => {
    const initial = await renderSettingsView(state());
    expect(initial).toContain("Automatic Apple Health Sync");
    expect(initial).toContain("Save &amp; Test");
    expect(initial).toContain("Set up Health Metrics");
    expect(initial).toContain("Set up Workouts");
    expect(initial).not.toContain('data-action="hae-relay-clear"');
    expect(initial).toContain("Automatic sync is not set up.");
    expect(initial.indexOf("Automatic Sync Relay")).toBeLessThan(initial.indexOf('for="settings-hae-file-input"'));

    await configure();
    await upload();
    await syncHealthAutoExportFromRelay(db, { now: T0 });
    const html = await renderSettingsView(state());
    expect(html).toContain(`value="${BASE}"`);
    expect(html).toMatch(/id="hae-relay-token"[^>]*placeholder="Sync code \(saved\)"/s);
    expect(html).toMatch(/id="hae-relay-token"|type="password"/);
    expect(html).toContain('data-action="hae-relay-clear"');
    expect(html).toContain(">Disconnect<");
    expect(html).toContain("data-hae-advanced");
    expect(html).not.toContain("Relay deployment instructions");
    expect(html).not.toContain("github.com");
    expect(html).toContain("Synced 2 metrics, 1 workouts");
    expect(html).toContain("Last check:");
    expect(html).toContain("data-hae-manual-setup");
    expect(html).toContain("Set up manually");
    expect(html).toContain(BASE + "/sync");
    expect(html).toContain("Health Metrics automation");
    expect(html).toContain("<em>JSON</em>");
    expect(html).toContain("Workouts automation");
    expect(html).toContain("<code>Authorization</code>");
    expect((html.match(/data-action="copy-text"/g) ?? []).length).toBeGreaterThanOrEqual(2);
    expect(html).toContain("Import Health Auto Export JSON…");
    expect(html).not.toContain(TOKEN);
  });

  it("wires Save & Test, Sync Now, and Clear controls to persistent settings", async () => {
    class Element {
      value = "";
      disabled = false;
      textContent = "";
      listeners = new Map<string, (event: { preventDefault(): void }) => void>();
      addEventListener(name: string, listener: (event: { preventDefault(): void }) => void) {
        this.listeners.set(name, listener);
      }
      querySelector(selector: string): Element | null { return elements.get(selector) ?? null; }
      querySelectorAll() { return [save, sync, clear]; }
    }
    const form = new Element();
    const url = new Element();
    const token = new Element();
    const save = new Element();
    const sync = new Element();
    const clear = new Element();
    const elements = new Map<string, Element>([
      ['[data-form="hae-relay"]', form],
      ['[name="hae_relay_url"]', url],
      ['[name="hae_relay_token"]', token],
      ['[data-action="hae-relay-sync"]', sync],
      ['[data-action="hae-relay-clear"]', clear]
    ]);
    const app = state();
    const render = vi.fn(async () => undefined);
    wireHealthRelayHandlers({ root: form, state: app, render } as unknown as HandlerContext);
    await upload();
    url.value = BASE + "/";
    token.value = TOKEN;

    form.listeners.get("submit")!({ preventDefault() {} });
    await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(1));
    expect((await loadIntegrationSettings(db)).hae_relay_url).toBe(BASE);

    token.value = "";
    url.value = BASE;
    sync.listeners.get("click")!({ preventDefault() {} });
    await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(2));
    expect(app.notice?.text).toContain("Apple Health synced");

    clear.listeners.get("click")!({ preventDefault() {} });
    await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(3));
    expect(await getSecret(db, "hae_relay_token")).toBeNull();
  });

  it("connects background sync to startup and foreground resume", () => {
    const main = readFileSync(new URL("../main.ts", import.meta.url), "utf8");
    expect(main).toContain("syncHealthAutoExportFromRelay(state.db)");
    expect(main).toMatch(/visibilitychange[\s\S]*document.visibilityState === "visible"[\s\S]*backgroundHealthSync\(\)/);
    expect(main).toContain("autoSyncOuraIfDue(state.db)");
    expect(main).toContain("healthSyncCallbacks.get(state)?.()");
  });
});

describe("beta readiness: Apple Health sync token and status", () => {
  let bdb: FitnessDb;
  beforeEach(async () => {
    bdb = await FitnessDb.open(DB_NAME, new IDBFactory());
    await seedParametersAndProfile(bdb);
  });
  afterEach(() => bdb.close());

  it("strips Authorization and Bearer prefixes and whitespace from pasted tokens", async () => {
    const { cleanToken } = await import("./healthAutoExportSync.ts");
    expect(cleanToken("  abc123 ")).toBe("abc123");
    expect(cleanToken("Bearer abc123")).toBe("abc123");
    expect(cleanToken("bearer   abc123")).toBe("abc123");
    expect(cleanToken("Authorization: Bearer abc123")).toBe("abc123");
    expect(cleanToken("authorization:bearer abc123")).toBe("abc123");
    expect(() => cleanToken("Bearer ")).toThrow(/personal sync token/);
  });

  it("stores only the clean token when a Bearer header is pasted", async () => {
    const result = await saveAndTestHealthAutoExportRelay(bdb, DEFAULT_HAE_RELAY_URL, "Authorization: Bearer " + TOKEN).catch(() => null);
    const saved = await getSecret(bdb, "hae_relay_token");
    expect(saved?.value).toBe(TOKEN);
    void result;
  });

  it("shows Connected only after a verified test or sync", async () => {
    const { isAppleHealthSyncVerified } = await import("../ui/healthRelayView.ts");
    const base = { hae_last_sync_status: null } as unknown as Awaited<ReturnType<typeof loadIntegrationSettings>>;
    expect(isAppleHealthSyncVerified(base, true)).toBe(false);
    expect(isAppleHealthSyncVerified({ ...base, hae_last_sync_status: "Connection test failed: nope" }, true)).toBe(false);
    expect(isAppleHealthSyncVerified({ ...base, hae_last_sync_status: "Sync failed: nope" }, true)).toBe(false);
    expect(isAppleHealthSyncVerified({ ...base, hae_last_sync_status: "Connected. Your Apple Health data is ready to sync." }, true)).toBe(true);
    // "Up to date" alone does not prove data arrived; a recorded sync does.
    expect(isAppleHealthSyncVerified({ ...base, hae_last_sync_status: "Up to date" }, true)).toBe(false);
    expect(isAppleHealthSyncVerified({ ...base, hae_last_sync_status: "Up to date", hae_last_synced_at: "2026-12-28T10:00:00-08:00" }, true)).toBe(true);
    expect(isAppleHealthSyncVerified({ ...base, hae_last_sync_status: "Connected. Waiting for the first upload from Health Auto Export." }, true)).toBe(false);
    expect(isAppleHealthSyncVerified({ ...base, hae_last_sync_status: "Waiting for data. Nothing has arrived from Health Auto Export yet." }, true)).toBe(false);
    // A later temporary failure keeps an already-working connection.
    expect(isAppleHealthSyncVerified({ ...base, hae_last_sync_status: "Sync failed: offline", hae_last_synced_at: "2026-12-28T10:00:00-08:00" }, true)).toBe(true);
    expect(isAppleHealthSyncVerified({ ...base, hae_last_sync_status: "Synced 2 metrics, 1 workouts" }, true)).toBe(true);
    expect(isAppleHealthSyncVerified({ ...base, hae_last_sync_status: "Up to date" }, false)).toBe(false);
  });
});
