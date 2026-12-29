import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import worker, { type Env } from "../../cloudflare-worker/src/index.ts";
import { FitnessDb } from "../db/client.ts";
import { DB_NAME, DB_VERSION } from "../db/schema.ts";
import { seedParametersAndProfile } from "../parameters/engine.ts";
import { getSecret, setSecret } from "../secrets/store.ts";
import { renderHealthRelaySettings } from "../ui/healthRelayView.ts";
import { wireHealthRelayHandlers } from "../ui/handlers/healthRelayHandlers.ts";
import type { HandlerContext } from "../ui/handlers/context.ts";
import {
  flushBetaSessionEvents,
  listBetaSessionEvents,
  recordBetaSessionEvent
} from "../beta/sessionEvents.ts";
import {
  DEFAULT_HAE_RELAY_URL,
  generateAndRegisterSyncToken,
  saveAndTestHealthAutoExportRelay,
  syncCodeHeaderValue,
  syncHealthAutoExportFromRelay
} from "./healthAutoExportSync.ts";
import { loadIntegrationSettings } from "./settingsStore.ts";

const ORIGIN = "https://militantsf.github.io";
const MANUAL = "existing-manual-token-abc123";

describe("Self-service Apple Health sync code", () => {
  let db: FitnessDb;
  let kv: Map<string, string>;
  let env: Env;
  let registerBodies: string[];
  const versionBefore = DB_VERSION;

  beforeEach(async () => {
    db = await FitnessDb.open(DB_NAME, new IDBFactory());
    await seedParametersAndProfile(db);
    kv = new Map();
    registerBodies = [];
    env = {
      SYNC_TOKENS: JSON.stringify({ primary: MANUAL }),
      ALLOWED_ORIGIN: ORIGIN,
      HEALTH_SYNC_KV: {
        get: async (key) => (kv.has(key) ? JSON.parse(kv.get(key)!) : null),
        put: async (key, value) => { kv.set(key, value); },
        delete: async (key) => { kv.delete(key); }
      }
    };
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      // Node's fetch does not add the browser Origin header; simulate the GitHub Pages origin.
      if (!headers.has("Origin")) headers.set("Origin", ORIGIN);
      if (url.endsWith("/register")) registerBodies.push(String(init?.body ?? ""));
      return worker.fetch(new Request(url, { ...init, headers }), env);
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    db.close();
  });

  it("creates a random 32-byte code, registers only its hash, saves it encrypted, and passes the connection test", async () => {
    const result = await generateAndRegisterSyncToken(db);
    expect(result.ok).toBe(true);
    const saved = await getSecret(db, "hae_relay_token");
    expect(saved?.value).toMatch(/^[0-9a-f]{64}$/);
    expect(registerBodies).toHaveLength(1);
    const body = JSON.parse(registerBodies[0]!) as { token_hash: string };
    expect(Object.keys(body)).toEqual(["token_hash"]);
    expect(body.token_hash).toBe(createHash("sha256").update(saved!.value).digest("hex"));
    expect(registerBodies[0]).not.toContain(saved!.value);
    expect(kv.has("reg:" + body.token_hash)).toBe(true);
    expect((await loadIntegrationSettings(db)).hae_relay_url).toBe(DEFAULT_HAE_RELAY_URL);
    expect((await loadIntegrationSettings(db)).hae_last_sync_status).toMatch(/^Waiting for data/);

    // Health Auto Export uploads with the new code land in this user's bucket and sync into the app.
    const now = new Date().toISOString();
    const upload = await worker.fetch(new Request(DEFAULT_HAE_RELAY_URL + "/sync", {
      method: "POST",
      headers: { Authorization: "Bearer " + saved!.value, "Content-Type": "application/json" },
      body: JSON.stringify({ data: { metrics: [{ name: "resting_heart_rate", units: "bpm", data: [{ date: now, qty: 57 }] }] } })
    }), env);
    expect(upload.status).toBe(200);
    const synced = await syncHealthAutoExportFromRelay(db, { force: true });
    expect(synced.status).toBe("synced");
    expect(DB_VERSION).toBe(versionBefore);
  });

  it("generates a different code each time", async () => {
    await generateAndRegisterSyncToken(db);
    const first = (await getSecret(db, "hae_relay_token"))!.value;
    const other = await FitnessDb.open(DB_NAME, new IDBFactory());
    await seedParametersAndProfile(other);
    await generateAndRegisterSyncToken(other);
    expect((await getSecret(other, "hae_relay_token"))!.value).not.toBe(first);
    other.close();
  });

  it("does not replace a sync code that is already saved", async () => {
    await setSecret(db, "hae_relay_token", MANUAL);
    const result = await generateAndRegisterSyncToken(db);
    expect(result.ok).toBe(false);
    expect((await getSecret(db, "hae_relay_token"))!.value).toBe(MANUAL);
    expect(registerBodies).toHaveLength(0);
  });

  it("keeps existing manually entered codes working", async () => {
    const result = await saveAndTestHealthAutoExportRelay(db, DEFAULT_HAE_RELAY_URL, "Bearer " + MANUAL);
    expect(result.ok).toBe(true);
    expect((await getSecret(db, "hae_relay_token"))!.value).toBe(MANUAL);
    expect((await syncHealthAutoExportFromRelay(db, { force: true })).status).not.toBe("unconfigured");
  });

  it("reports plain-English errors and saves nothing when registration fails", async () => {
    const cases: Array<[number, unknown, RegExp]> = [
      [503, { ok: false, error: "New sign-ups are full right now." }, /New sign-ups are full right now/],
      [429, { ok: false, error: "Too many" }, /Too many new sync codes/],
      [403, { ok: false, error: "Origin not allowed." }, /can't be created from this address/]
    ];
    for (const [status, body, pattern] of cases) {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status })));
      const result = await generateAndRegisterSyncToken(db);
      expect(result.ok).toBe(false);
      expect(result.message).toMatch(pattern);
      expect(result.message).not.toMatch(/relay|SYNC_TOKENS/i);
      expect(await getSecret(db, "hae_relay_token")).toBeNull();
    }
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("offline"); }));
    const offline = await generateAndRegisterSyncToken(db);
    expect(offline.ok).toBe(false);
    expect(offline.message).toMatch(/internet connection/);
    expect(await getSecret(db, "hae_relay_token")).toBeNull();
  });

  it("formats the copied header value as 'Bearer <code>'", () => {
    expect(syncCodeHeaderValue("abc123")).toBe("Bearer abc123");
  });

  it("shows Create my sync code when none is saved, and the masked code with Show/Copy once saved", async () => {
    const integrations = await loadIntegrationSettings(db);
    const empty = renderHealthRelaySettings(db, integrations, false);
    expect(empty).toContain("Create my sync code");
    expect(empty).toContain("I already have a sync code");
    expect(empty).not.toMatch(/personal sync token/i);
    const order = [
      "Install Health Auto Export",
      "Set up Health Metrics",
      "Set up Workouts",
      "Come back to Fitness AI",
      "Set up manually"
    ].map((text) => empty.indexOf(text));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(empty).toContain("Set up manually");

    const token = "f".repeat(64);
    const saved = renderHealthRelaySettings(db, integrations, true);
    expect(saved).not.toContain("Create my sync code</button>");
    expect(saved).toContain('data-action="hae-sync-code-toggle"');
    expect(saved).toContain('data-action="hae-sync-code-copy"');
    expect(saved).toContain('data-action="hae-relay-sync"');
    expect(saved).toContain("I already have a sync code");
    expect(saved).not.toContain(token);
  });

  it("copies 'Bearer <code>' and never records the code in beta session events", async () => {
    const created = await generateAndRegisterSyncToken(db);
    expect(created.ok).toBe(true);
    const token = (await getSecret(db, "hae_relay_token"))!.value;

    const copied: string[] = [];
    vi.stubGlobal("navigator", { clipboard: { writeText: async (t: string) => { copied.push(t); } } });
    vi.stubGlobal("window", { setTimeout: () => 0 });

    class El {
      textContent = "";
      disabled = false;
      dataset: Record<string, string> = {};
      attrs = new Map<string, string>();
      listeners = new Map<string, (ev: unknown) => void>();
      parentElement = null;
      addEventListener(name: string, fn: (ev: unknown) => void) { this.listeners.set(name, fn); }
      setAttribute(k: string, v: string) { this.attrs.set(k, v); }
      getAttribute(k: string) { return this.attrs.get(k) ?? null; }
      querySelector(sel: string) { return elements.get(sel) ?? null; }
      querySelectorAll() { return []; }
    }
    const form = new El();
    const copy = new El();
    const toggle = new El();
    const display = new El();
    display.textContent = "••••••••••••";
    const elements = new Map<string, El>([
      ['[data-form="hae-relay"]', form],
      ['[data-action="hae-sync-code-copy"]', copy],
      ['[data-action="hae-sync-code-toggle"]', toggle],
      ["[data-hae-sync-code-display]", display]
    ]);
    form.querySelector = (sel: string) => elements.get(sel) ?? null;
    const state = { db, notice: null } as unknown as HandlerContext["state"];
    wireHealthRelayHandlers({ root: form, state, render: async () => undefined } as unknown as HandlerContext);

    copy.listeners.get("click")!({ currentTarget: copy });
    await vi.waitFor(() => expect(copied).toHaveLength(1));
    expect(copied[0]).toBe("Bearer " + token);

    toggle.listeners.get("click")!({ currentTarget: toggle });
    await vi.waitFor(() => expect(display.textContent).toBe("Bearer " + token));

    // Beta session capture records the taps and the revealed screen text, but redacts the code.
    recordBetaSessionEvent({ category: "interaction", name: "tap", detail: { tag: "button", action: "hae-create-sync-code", label: "Create my sync code" } }, db);
    recordBetaSessionEvent({ category: "interaction", name: "tap", detail: { tag: "button", action: "hae-sync-code-copy", label: "Copy" } }, db);
    recordBetaSessionEvent({ category: "screen", name: "visible_output", detail: { text: "Your sync code Header value " + display.textContent } }, db);
    await flushBetaSessionEvents();
    const events = await listBetaSessionEvents(db);
    const json = JSON.stringify(events);
    expect(json).toContain("hae-create-sync-code");
    expect(json).toContain("hae-sync-code-copy");
    expect(json).toContain("[REDACTED]");
    expect(json).not.toContain(token);
    const logs = JSON.stringify(await db.getAll("debug_log").catch(() => []));
    expect(logs).not.toContain(token);
  });
});
