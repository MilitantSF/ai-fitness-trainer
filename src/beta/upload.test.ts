import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FitnessDb } from "../db/client.ts";
import { DB_NAME } from "../db/schema.ts";
import { seedParametersAndProfile } from "../parameters/engine.ts";
import { setSecret } from "../secrets/store.ts";
import { getAppSetting } from "../data/settingsStore.ts";
import { listDebugLogs } from "../debug-log/logger.ts";
import {
  listBetaBundles,
  runMidnightBetaSnapshot,
  runPostWorkoutBetaSnapshot,
  saveManualBetaBundle
} from "./snapshots.ts";
import {
  BETA_UPLOAD_STATE_SETTING,
  betaUploadBackoffMs,
  scheduleBetaReportUpload,
  uploadPendingBetaReports
} from "./upload.ts";

const TOKEN = "phone-sync-code-abc123";
let db: FitnessDb | null = null;

async function openDb(): Promise<FitnessDb> {
  db = await FitnessDb.open(DB_NAME, new IDBFactory());
  await seedParametersAndProfile(db);
  return db;
}

afterEach(() => {
  db?.close();
  db = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function relayOk(): ReturnType<typeof vi.fn> {
  return vi.fn(async () => new Response(JSON.stringify({ ok: true, beta_report: true, stored_at: "x" }), { status: 200 }));
}

async function uploadState(d: FitnessDb): Promise<{ uploaded: Record<string, string>; failures: number; next_attempt_at: string | null }> {
  return getAppSetting(d, BETA_UPLOAD_STATE_SETTING, { uploaded: {}, failures: 0, next_attempt_at: null });
}

const tick = () => new Promise((r) => setTimeout(r, 20));

describe("beta report automatic upload", () => {
  it("uploads a missed (pending) midnight bundle on app open and marks it uploaded", async () => {
    const d = await openDb();
    await setSecret(d, "hae_relay_token", TOKEN);
    const midnight = await runMidnightBetaSnapshot(d, new Date(2026, 11, 30, 7, 0));
    expect(midnight.created).toBe(true);
    const [bundle] = await listBetaBundles(d);

    const fetchSpy = relayOk();
    vi.stubGlobal("fetch", fetchSpy);
    // Launch hook: waits for the midnight catch-up, then uploads.
    scheduleBetaReportUpload(d, runMidnightBetaSnapshot(d, new Date(2026, 11, 30, 7, 0)));
    for (let i = 0; i < 50 && fetchSpy.mock.calls.length === 0; i++) await tick();
    await uploadPendingBetaReports(d); // joins the serialized chain

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://fitness-ai-health-relay.militantsf.workers.dev/sync");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer " + TOKEN);
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.format).toBe("fitness-ai-beta-report-1");
    expect(body.beta_trigger).toBe("midnight");
    expect(String(init.body)).not.toContain(TOKEN);

    const state = await uploadState(d);
    expect(state.uploaded[bundle!.id]).toBeTruthy();
    expect(state.failures).toBe(0);
  });

  it("uploads a post-workout bundle immediately after it is saved", async () => {
    const d = await openDb();
    await setSecret(d, "hae_relay_token", TOKEN);
    const fetchSpy = relayOk();
    vi.stubGlobal("fetch", fetchSpy);

    const saved = await runPostWorkoutBetaSnapshot(d, new Date(2026, 11, 31, 18, 0));
    expect(saved?.trigger).toBe("post_workout");
    await uploadPendingBetaReports(d);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String((fetchSpy.mock.calls[0] as [string, RequestInit])[1].body)) as Record<string, unknown>;
    expect(body.beta_trigger).toBe("post_workout");
    expect((await uploadState(d)).uploaded[saved!.id]).toBeTruthy();
  });

  it("uploads a manual export right away too", async () => {
    const d = await openDb();
    await setSecret(d, "hae_relay_token", TOKEN);
    const fetchSpy = relayOk();
    vi.stubGlobal("fetch", fetchSpy);
    const saved = await saveManualBetaBundle(d, new Date(2026, 11, 31, 19, 0));
    await uploadPendingBetaReports(d);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect((await uploadState(d)).uploaded[saved.id]).toBeTruthy();
  });

  it("keeps a failed upload pending and retries on the next open after backoff", async () => {
    const d = await openDb();
    await setSecret(d, "hae_relay_token", TOKEN);
    await runMidnightBetaSnapshot(d, new Date(2026, 11, 30, 7, 0));
    const [bundle] = await listBetaBundles(d);
    const t0 = new Date(2026, 11, 30, 7, 1);

    const failing = vi.fn(async () => {
      throw new TypeError("network down");
    });
    vi.stubGlobal("fetch", failing);
    const first = await uploadPendingBetaReports(d, { now: t0 });
    expect(first.status).toBe("failed");
    expect((await uploadState(d)).uploaded[bundle!.id]).toBeUndefined();

    // Server error also stays pending.
    const serverError = vi.fn(async () => new Response("{}", { status: 503 }));
    vi.stubGlobal("fetch", serverError);
    const later = new Date(t0.getTime() + betaUploadBackoffMs(1) + 1000);
    expect((await uploadPendingBetaReports(d, { now: later })).status).toBe("failed");
    expect((await uploadState(d)).failures).toBe(2);

    // Within the backoff window nothing is sent, so one launch cannot hammer.
    const ok = relayOk();
    vi.stubGlobal("fetch", ok);
    const soon = new Date(later.getTime() + 1000);
    expect((await uploadPendingBetaReports(d, { now: soon })).status).toBe("backoff");
    expect(ok).not.toHaveBeenCalled();

    // Next open after the backoff retries and succeeds.
    const nextOpen = new Date(later.getTime() + betaUploadBackoffMs(2) + 1000);
    const retry = await uploadPendingBetaReports(d, { now: nextOpen });
    expect(retry).toMatchObject({ status: "uploaded", uploaded: 1 });
    expect(ok).toHaveBeenCalledTimes(1);
    expect((await uploadState(d)).uploaded[bundle!.id]).toBeTruthy();

    // Failures never write debug-log entries that would show up as report errors.
    expect(await listDebugLogs(d)).toHaveLength(0);
  });

  it("does not treat an older relay's health-upload reply as a stored beta report", async () => {
    const d = await openDb();
    await setSecret(d, "hae_relay_token", TOKEN);
    await runMidnightBetaSnapshot(d, new Date(2026, 11, 30, 7, 0));
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ ok: true, updated_at: "x" }), { status: 200 })));
    // Old relay would reject the body with 400; even a 200 without the beta ack is not success.
    expect((await uploadPendingBetaReports(d)).status).toBe("failed");
    const [bundle] = await listBetaBundles(d);
    expect((await uploadState(d)).uploaded[bundle!.id]).toBeUndefined();
  });

  it("makes no network call when no sync code is configured", async () => {
    const d = await openDb();
    await runMidnightBetaSnapshot(d, new Date(2026, 11, 30, 7, 0));
    await runPostWorkoutBetaSnapshot(d, new Date(2026, 11, 30, 18, 0));
    const fetchSpy = relayOk();
    vi.stubGlobal("fetch", fetchSpy);
    const result = await uploadPendingBetaReports(d);
    expect(result.status).toBe("unconfigured");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("does not resend bundles that were already uploaded", async () => {
    const d = await openDb();
    await setSecret(d, "hae_relay_token", TOKEN);
    await runMidnightBetaSnapshot(d, new Date(2026, 11, 30, 7, 0));
    const fetchSpy = relayOk();
    vi.stubGlobal("fetch", fetchSpy);
    expect((await uploadPendingBetaReports(d)).uploaded).toBe(1);
    expect((await uploadPendingBetaReports(d)).status).toBe("nothing_pending");
    scheduleBetaReportUpload(d);
    await uploadPendingBetaReports(d);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // A new bundle uploads alone.
    await runMidnightBetaSnapshot(d, new Date(2026, 11, 31, 7, 0));
    await uploadPendingBetaReports(d);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("sends each bundle once when launch and post-workout triggers overlap", async () => {
    const d = await openDb();
    await setSecret(d, "hae_relay_token", TOKEN);
    await runMidnightBetaSnapshot(d, new Date(2026, 11, 30, 7, 0));
    const fetchSpy = relayOk();
    vi.stubGlobal("fetch", fetchSpy);
    await Promise.all([uploadPendingBetaReports(d), uploadPendingBetaReports(d), uploadPendingBetaReports(d)]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
