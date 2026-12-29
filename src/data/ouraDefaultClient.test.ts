import { afterEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { FitnessDb } from "../db/client.ts";
import { DB_NAME } from "../db/schema.ts";
import { seedParametersAndProfile } from "../parameters/engine.ts";
import { setSecret } from "../secrets/store.ts";
import { renderOnboardingView } from "../ui/onboardingView.ts";
import { renderSettingsView } from "../ui/settingsView.ts";
import type { AppState } from "../ui/state.ts";
import { buildOuraAuthUrl, DEFAULT_OURA_CLIENT_ID, handleOuraOAuthCallback, refreshOuraToken } from "./oura.ts";
import { loadIntegrationSettings, setAppSetting } from "./settingsStore.ts";

const EXPECTED_DEFAULT = "898d2bd1-1838-4f51-8bf4-e3f743334682";

describe("default Oura Client ID", () => {
  let db: FitnessDb | null = null;
  afterEach(() => {
    db?.close();
    db = null;
  });

  async function openFresh(): Promise<FitnessDb> {
    db = await FitnessDb.open(DB_NAME, new IDBFactory());
    await seedParametersAndProfile(db);
    return db;
  }

  it.each(["", "previous-custom-client"])("places the App ID under collapsed Advanced in both views (saved: %j)", async (saved) => {
    const d = await openFresh();
    if (saved) await setAppSetting(d, "oura_client_id", saved);
    expect((await loadIntegrationSettings(d)).oura_client_id).toBe(saved);
    const profile = (await d.getAll("profile"))[0]!;
    const state = {
      db: d,
      tab: "settings",
      settingsSubmenu: "integrations",
      onboardingStep: 4,
      standalone: true,
      persistence: { persisted: true, status: "persisted" },
      swStatus: { state: "active", message: "" },
      parametersVersion: profile.parameters_version,
      parameters: {},
      profileDraft: null,
      profileError: null,
      restTimer: { status: "idle" },
      expandedHistoryLogId: null
    } as unknown as AppState;
    const pages = [await renderOnboardingView(state), await renderSettingsView(state)];
    for (const html of pages) {
      const match = html.match(/<form[^>]*data-form="oura-connect"[^>]*>([\s\S]*?)<\/form>/);
      expect(match).not.toBeNull();
      const form = match![1]!;
      const advanced = form.match(/<details class="fold" data-oura-advanced>\s*<summary>Advanced<\/summary>([\s\S]*?)<\/details>/);
      expect(advanced).not.toBeNull();
      const input = advanced![1]!.match(/<input[^>]*name="oura_client_id"[^>]*>/)?.[0] ?? "";
      expect(input).toContain(`value="${saved || EXPECTED_DEFAULT}"`);
      expect(input).not.toMatch(/\brequired\b/);
      expect(form.match(/name="oura_client_id"/g)).toHaveLength(1);
      expect(form).toContain(">Connect Oura Ring</button>");
    }
  });

  it.each([
    ["", EXPECTED_DEFAULT],
    ["   ", EXPECTED_DEFAULT],
    ["previous-custom-client", "previous-custom-client"]
  ])("connects and refreshes with entered Client ID %j", async (entered, expected) => {
    const d = await openFresh();
    expect(DEFAULT_OURA_CLIENT_ID).toBe(EXPECTED_DEFAULT);
    const bodies: URLSearchParams[] = [];
    const fetchImpl: typeof fetch = async (_input, init) => {
      bodies.push(new URLSearchParams(String(init?.body)));
      return new Response(JSON.stringify({ access_token: "access", refresh_token: "refresh", expires_in: 3600 }));
    };
    const { url, session } = await buildOuraAuthUrl(entered, "https://example.github.io/app/");
    expect(new URL(url).searchParams.get("client_id")).toBe(expected);
    expect((await handleOuraOAuthCallback(d, "?code=abc&state=" + session.state, { fetchImpl, pkceSession: session })).ok).toBe(true);
    expect((await loadIntegrationSettings(d)).oura_client_id).toBe(expected);
    expect((await refreshOuraToken(d, { fetchImpl })).ok).toBe(true);
    expect(bodies.map((b) => b.get("grant_type"))).toEqual(["authorization_code", "refresh_token"]);
    expect(bodies.map((b) => b.get("client_id"))).toEqual([expected, expected]);
  });

  it("refreshes an existing connection using its previously saved custom Client ID", async () => {
    const d = await openFresh();
    await setAppSetting(d, "oura_client_id", "previous-custom-client");
    await setSecret(d, "oura_refresh_token", "existing-refresh");
    let sent: URLSearchParams | null = null;
    const fetchImpl: typeof fetch = async (_input, init) => {
      sent = new URLSearchParams(String(init?.body));
      return new Response(JSON.stringify({ access_token: "access", refresh_token: "refresh", expires_in: 3600 }));
    };
    expect((await refreshOuraToken(d, { fetchImpl })).ok).toBe(true);
    expect((sent as URLSearchParams | null)?.get("client_id")).toBe("previous-custom-client");
    expect((await loadIntegrationSettings(d)).oura_client_id).toBe("previous-custom-client");
  });
});
