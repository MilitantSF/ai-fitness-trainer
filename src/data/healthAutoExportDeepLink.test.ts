import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FitnessDb } from "../db/client.ts";
import { DB_NAME } from "../db/schema.ts";
import { getSecret, setSecret } from "../secrets/store.ts";
import { loadIntegrationSettings, setAppSetting } from "./settingsStore.ts";
import {
  DEFAULT_HAE_RELAY_URL,
  ensureSyncCode,
  generateAndRegisterSyncToken,
  syncHealthAutoExportFromRelay,
  WAITING_FOR_DATA_STATUS
} from "./healthAutoExportSync.ts";
import { buildHaeSetupLink, HAE_SETUP_METRICS } from "./healthAutoExportDeepLink.ts";
import {
  appleHealthConnectionState,
  isAppleHealthSyncVerified,
  renderHealthRelaySettings
} from "../ui/healthRelayView.ts";

const TOKEN = "ab".repeat(32);

function params(link: string): Array<[string, string]> {
  const query = link.slice(link.indexOf("?") + 1);
  return query.split("&").map((pair) => {
    const i = pair.indexOf("=");
    return [pair.slice(0, i), pair.slice(i + 1)];
  });
}

describe("Health Auto Export one-tap setup links", () => {
  it("builds the Health Metrics link with documented parameters in the documented order", () => {
    const link = buildHaeSetupLink("metrics", TOKEN, DEFAULT_HAE_RELAY_URL);
    expect(link.startsWith("com.HealthExport://automation?")).toBe(true);
    const list = params(link);
    expect(list.map(([k]) => k)).toEqual([
      "url", "name", "headers", "enabled", "datatype", "format", "exportversion", "period",
      "metrics", "aggregatedata", "interval", "aggregatesleep",
      "syncinterval", "syncquantity", "notifyonupdate", "notifywhenrun"
    ]);
    const p = Object.fromEntries(list);
    expect(decodeURIComponent(p.url!)).toBe(DEFAULT_HAE_RELAY_URL + "/sync");
    expect(p.url).toBe("https%3A%2F%2Ffitness-ai-health-relay.militantsf.workers.dev%2Fsync");
    expect(decodeURIComponent(p.name!)).toBe("Fitness AI Health Metrics");
    expect(p.enabled).toBe("true");
    expect(p.datatype).toBe("healthMetrics");
    expect(p.format).toBe("json");
    expect(p.exportversion).toBe("v2");
    expect(p.period).toBe("none");
    expect(p.aggregatedata).toBe("true");
    expect(p.interval).toBe("days");
    expect(p.aggregatesleep).toBe("true");
    expect(p.syncinterval).toBe("hours");
    expect(p.syncquantity).toBe("1");
    expect(p.notifyonupdate).toBe("false");
    expect(p.notifywhenrun).toBe("false");
    expect(p).not.toHaveProperty("batchrequests");
  });

  it("restricts metrics to the exact supported names Fitness AI uses", () => {
    const p = Object.fromEntries(params(buildHaeSetupLink("metrics", TOKEN)));
    const names = p.metrics!.split(",").map(decodeURIComponent);
    expect(names).toEqual([
      "Weight & Body Mass",
      "Body Fat Percentage",
      "Lean Body Mass",
      "Sleep Analysis",
      "Heart Rate Variability",
      "Resting Heart Rate"
    ]);
    expect([...HAE_SETUP_METRICS]).toEqual(names);
    expect(p.metrics).toContain("Weight%20%26%20Body%20Mass");
  });

  it("builds the Workouts link without routes, workout metrics, or health-metric aggregation options", () => {
    const link = buildHaeSetupLink("workouts", TOKEN, DEFAULT_HAE_RELAY_URL);
    const list = params(link);
    expect(list.map(([k]) => k)).toEqual([
      "url", "name", "headers", "enabled", "datatype", "format", "exportversion", "period",
      "includeroutes", "includeworkoutmetadata",
      "syncinterval", "syncquantity", "notifyonupdate", "notifywhenrun"
    ]);
    const p = Object.fromEntries(list);
    expect(p.datatype).toBe("workouts");
    expect(decodeURIComponent(p.name!)).toBe("Fitness AI Workouts");
    expect(p.includeroutes).toBe("false");
    expect(p.includeworkoutmetadata).toBe("false");
    expect(p.format).toBe("json");
    expect(p.exportversion).toBe("v2");
    expect(p.period).toBe("none");
  });

  it("encodes the Authorization header with %20 and escapes reserved characters in the code", () => {
    const p = Object.fromEntries(params(buildHaeSetupLink("metrics", TOKEN)));
    expect(p.headers).toBe("Authorization,Bearer%20" + TOKEN);
    expect(p.headers).not.toContain("+");
    const odd = Object.fromEntries(params(buildHaeSetupLink("workouts", "a+b&c d")));
    expect(odd.headers).toBe("Authorization,Bearer%20a%2Bb%26c%20d");
    for (const link of [buildHaeSetupLink("metrics", TOKEN), buildHaeSetupLink("workouts", TOKEN)]) {
      expect(link).not.toMatch(/\s/);
      expect(link).not.toContain("+");
    }
  });

  it("uses a custom sync service URL when one is saved", () => {
    const p = Object.fromEntries(params(buildHaeSetupLink("metrics", TOKEN, "https://example.test/relay/")));
    expect(decodeURIComponent(p.url!)).toBe("https://example.test/relay/sync");
  });
});

describe("Apple Health connected status", () => {
  let db: FitnessDb;
  beforeEach(async () => {
    db = await FitnessDb.open(DB_NAME, new IDBFactory());
  });
  afterEach(() => {
    db.close();
    vi.unstubAllGlobals();
  });

  it("shows waiting, not connected, after creating a code before any upload", async () => {
    const base = { hae_last_sync_status: null, hae_last_synced_at: null } as unknown as Awaited<ReturnType<typeof loadIntegrationSettings>>;
    expect(appleHealthConnectionState(base, false)).toBe("none");
    expect(appleHealthConnectionState({ ...base, hae_last_sync_status: "Connected. Waiting for the first upload from Health Auto Export." }, true)).toBe("waiting");
    expect(appleHealthConnectionState({ ...base, hae_last_sync_status: WAITING_FOR_DATA_STATUS }, true)).toBe("waiting");
    expect(appleHealthConnectionState({ ...base, hae_last_sync_status: "Up to date" }, true)).toBe("waiting");
    expect(appleHealthConnectionState({ ...base, hae_last_synced_at: "2026-12-28T10:00:00-08:00", hae_last_sync_status: "Sync failed: x" }, true)).toBe("connected");
    const html = renderHealthRelaySettings(db, { ...base, hae_last_sync_status: WAITING_FOR_DATA_STATUS }, true);
    expect(html).toContain('data-hae-setup-state="waiting"');
    expect(html).not.toContain('data-hae-setup-state="connected"');
  });

  it("does not record 'Up to date' when the service has never received an upload", async () => {
    await setSecret(db, "hae_relay_token", TOKEN);
    await setAppSetting(db, "hae_relay_url", DEFAULT_HAE_RELAY_URL);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ ok: true, has_update: false, updated_at: null }), { status: 200 })));
    expect((await syncHealthAutoExportFromRelay(db, { force: true })).status).toBe("up_to_date");
    const settings = await loadIntegrationSettings(db);
    expect(settings.hae_last_sync_status).toBe(WAITING_FOR_DATA_STATUS);
    expect(isAppleHealthSyncVerified(settings, true)).toBe(false);
  });

  it("reuses a saved sync code and never registers a new one", async () => {
    await setSecret(db, "hae_relay_token", TOKEN);
    const fetchMock = vi.fn(async () => { throw new Error("should not register"); });
    vi.stubGlobal("fetch", fetchMock);
    const result = await ensureSyncCode(db);
    expect(result).toMatchObject({ ok: true, token: TOKEN, created: false });
    expect(fetchMock).not.toHaveBeenCalled();
    const again = await generateAndRegisterSyncToken(db);
    expect(again.ok).toBe(false);
    expect((await getSecret(db, "hae_relay_token"))?.value).toBe(TOKEN);
  });

  it("never renders the setup link or the sync code into the page markup", async () => {
    await setSecret(db, "hae_relay_token", TOKEN);
    const integrations = await loadIntegrationSettings(db);
    for (const hasToken of [false, true]) {
      const html = renderHealthRelaySettings(db, integrations, hasToken, { idPrefix: "onb-hae" });
      expect(html).toContain("Set up Health Metrics");
      expect(html).toContain("Set up Workouts");
      expect(html).not.toContain("com.HealthExport");
      expect(html).not.toContain(TOKEN);
      expect(html).not.toMatch(/\bbelow\b/);
      expect(html).not.toContain("free Health Auto Export");
      expect(html).toContain("Premium");
    }
  });

  it("keeps the onboarding connection rows open across re-renders", () => {
    const onboarding = readFileSync(new URL("../ui/onboardingView.ts", import.meta.url), "utf8");
    for (const conn of ["xai", "apple-health", "oura"]) {
      expect(onboarding).toContain('data-conn="' + conn + '" data-persist-open="onb-conn-' + conn + '"');
    }
  });

  it("pulls Apple Health data on return during onboarding", () => {
    const main = readFileSync(new URL("../main.ts", import.meta.url), "utf8");
    expect(main).not.toMatch(/const backgroundHealthSync = \(\) => \{\s*if \(!state\.onboardingCompleted\) return;/);
    expect(main).toContain("duringOnboarding");
  });
});
