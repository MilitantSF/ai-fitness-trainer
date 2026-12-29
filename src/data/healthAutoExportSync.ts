import type { FitnessDb } from "../db/client.ts";
import { getDataEpoch } from "../db/dataEpoch.ts";
import { formatIsoWithOffset } from "../db/dates.ts";
import { appendDebugLog } from "../debug-log/logger.ts";
import { deleteSecret, getSecret, setSecret } from "../secrets/store.ts";
import { importHealthAutoExportJson, type HaeImportResult } from "./healthAutoExport.ts";
import { getAppSetting, setAppSetting } from "./settingsStore.ts";

export const DEFAULT_HAE_RELAY_URL = "https://fitness-ai-health-relay.militantsf.workers.dev";
export const HAE_SYNC_INTERVAL_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 30_000;

export type HaeSyncResult =
  | { status: "unconfigured" }
  | { status: "throttled" }
  | { status: "up_to_date" }
  | { status: "synced"; imported: HaeImportResult }
  | { status: "error"; message: string };

export function normalizeRelayUrl(raw: string): string {
  const value = raw.trim();
  if (!value) throw new Error("Enter your relay URL.");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Enter a valid relay URL starting with https://.");
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new Error("The relay URL must use https://.");
  }
  if (url.username || url.password) {
    throw new Error("The relay URL cannot contain a username or password.");
  }
  if (url.search || url.hash || value.includes("?") || value.includes("#")) {
    throw new Error("The relay URL cannot contain a query or fragment.");
  }
  const path = url.pathname.replace(/\/+$/, "").replace(/\/sync$/, "").replace(/\/+$/, "");
  return url.origin + path;
}

function cleanToken(raw: string): string {
  const token = raw.trim();
  if (!token) throw new Error("Enter your relay sync token.");
  if (!/^[\x21-\x7e]+$/.test(token)) {
    throw new Error("The sync token cannot contain spaces or unsupported characters.");
  }
  return token;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

class RelayError extends Error {}

async function logRelay(
  db: FitnessDb,
  status: number | null,
  started: number,
  metadata: Record<string, unknown>
): Promise<void> {
  try {
    // Only metadata is logged; health readings and request headers never are.
    await appendDebugLog(db, {
      service: "health-auto-export-relay",
      endpoint: "GET /sync",
      http_status: status,
      latency_ms: Math.max(0, Date.now() - started),
      zdr_header: null,
      raw_response: JSON.stringify(metadata)
    });
  } catch {
    // Logging must not prevent a health sync or turn a successful sync into an error.
  }
}

function httpMessage(status: number): string {
  if (status === 401 || status === 403) return "The relay rejected the sync token. Check the token and try again.";
  if (status === 503) return "The relay is unavailable or its SYNC_TOKENS or SYNC_TOKEN secret is not configured correctly.";
  if (status === 404) return "Relay endpoint not found. Check the relay URL.";
  return `The relay returned an error (HTTP ${status}).`;
}

async function requestRelay(db: FitnessDb, base: string, token: string, since?: string | null): Promise<Record<string, unknown>> {
  const started = Date.now();
  const endpoint = new URL(base + "/sync");
  if (since) endpoint.searchParams.set("since", since);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let controllers = activeRequests.get(db);
  if (!controllers) {
    controllers = new Set();
    activeRequests.set(db, controllers);
  }
  controllers.add(controller);
  let status: number | null = null;
  try {
    let response: Response;
    try {
      response = await fetch(endpoint.toString(), {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
        referrerPolicy: "no-referrer",
        signal: controller.signal
      });
    } catch {
      throw new RelayError(
        controller.signal.aborted
          ? "The relay took too long to respond. Try again."
          : "Could not reach the relay. Check your internet connection and relay URL."
      );
    }
    status = response.status;
    if (!response.ok) throw new RelayError(httpMessage(response.status));

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new RelayError(
        controller.signal.aborted
          ? "The relay took too long to respond. Try again."
          : "The relay returned an invalid response. Check the relay URL."
      );
    }
    if (!isObject(body) || body.ok !== true || typeof body.has_update !== "boolean") {
      throw new RelayError("This URL did not respond like a Fitness AI health relay.");
    }
    await logRelay(db, status, started, {
      has_update: body.has_update,
      updated_at: typeof body.updated_at === "string" && !Number.isNaN(Date.parse(body.updated_at))
        ? body.updated_at
        : null
    });
    return body;
  } catch (error) {
    const message = error instanceof RelayError ? error.message : "Could not contact the health relay.";
    await logRelay(db, status, started, { error: message });
    throw new RelayError(message);
  } finally {
    clearTimeout(timer);
    controllers.delete(controller);
  }
}

export async function testHealthAutoExportRelay(
  db: FitnessDb,
  relayUrl: string,
  token: string
): Promise<{ ok: boolean; message: string }> {
  try {
    const base = normalizeRelayUrl(relayUrl);
    const clean = cleanToken(token);
    const body = await requestRelay(db, base, clean, "9999-01-01T00:00:00.000Z");
    return {
      ok: true,
      message: body.updated_at
        ? "Relay connected. Health data is available to sync."
        : "Relay connected. Waiting for the first export from Health Auto Export."
    };
  } catch (error) {
    return { ok: false, message: error instanceof Error && (error instanceof RelayError || /^(Enter |The relay URL|The sync token)/.test(error.message))
      ? error.message
      : "Could not test the health relay." };
  }
}

const activeRequests = new WeakMap<FitnessDb, Set<AbortController>>();
const inFlight = new WeakMap<FitnessDb, Promise<HaeSyncResult>>();
const generations = new WeakMap<FitnessDb, number>();

function generation(db: FitnessDb): number {
  return (generations.get(db) ?? 0) + getDataEpoch(db);
}

class ConfigurationChanged extends Error {}

function invalidateHealthAutoExportSync(db: FitnessDb): void {
  generations.set(db, (generations.get(db) ?? 0) + 1);
  for (const controller of activeRequests.get(db) ?? []) controller.abort();
}

async function runSync(db: FitnessDb, options: { force?: boolean; now?: Date }): Promise<HaeSyncResult> {
  const gen = generation(db);
  let attempted = false;

  const checkConfiguration = async (baseUrl: string, token: string) => {
    if (generation(db) !== gen) throw new ConfigurationChanged();
    const [storedCurrentUrl, currentToken] = await Promise.all([
      getAppSetting<string>(db, "hae_relay_url", ""),
      getSecret(db, "hae_relay_token")
    ]);
    const currentUrl = storedCurrentUrl || DEFAULT_HAE_RELAY_URL;
    if (generation(db) !== gen || currentUrl !== baseUrl || currentToken?.value !== token) {
      throw new ConfigurationChanged();
    }
  };

  try {
    const storedUrl = await getAppSetting<string>(db, "hae_relay_url", "");
    if (storedUrl && typeof storedUrl !== "string") return { status: "unconfigured" };
    const rawUrl = storedUrl || DEFAULT_HAE_RELAY_URL;
    const secret = await getSecret(db, "hae_relay_token");
    if (!secret?.value) return { status: "unconfigured" };

    const now = options.now ?? new Date();
    const lastChecked = await getAppSetting<string | null>(db, "hae_last_checked_at", null);
    if (!options.force && lastChecked) {
      const elapsed = now.getTime() - Date.parse(lastChecked);
      if (elapsed >= 0 && elapsed < HAE_SYNC_INTERVAL_MS) return { status: "throttled" };
    }

    await checkConfiguration(rawUrl, secret.value);
    attempted = true;
    await setAppSetting(db, "hae_last_checked_at", formatIsoWithOffset(now));

    const base = normalizeRelayUrl(rawUrl);
    const token = cleanToken(secret.value);
    const since = options.force ? null : await getAppSetting<string | null>(db, "hae_last_synced_at", null);
    const body = await requestRelay(db, base, token, since);
    await checkConfiguration(rawUrl, token);

    if (body.has_update === false) {
      await setAppSetting(db, "hae_last_sync_status", "Up to date");
      return { status: "up_to_date" };
    }

    if (
      !isObject(body.payload) ||
      typeof body.updated_at !== "string" ||
      Number.isNaN(Date.parse(body.updated_at))
    ) {
      throw new RelayError("The relay returned an incomplete health export.");
    }
    const payload = body.payload;
    const data = isObject(payload.data) ? payload.data : {};
    const metrics = data.metrics ?? payload.metrics;
    const workouts = data.workouts ?? payload.workouts;
    if (
      (metrics === undefined && workouts === undefined) ||
      (metrics !== undefined && !Array.isArray(metrics)) ||
      (workouts !== undefined && !Array.isArray(workouts))
    ) {
      throw new RelayError("The relay returned an invalid health export.");
    }

    let imported: HaeImportResult;
    try {
      imported = await importHealthAutoExportJson(db, JSON.stringify(payload), "Health Auto Export automatic sync", now);
    } catch {
      throw new RelayError("Could not save the imported health data on this device. Sync again to retry.");
    }
    await checkConfiguration(rawUrl, token);
    await setAppSetting(db, "hae_last_synced_at", body.updated_at);
    await setAppSetting(
      db,
      "hae_last_sync_status",
      `Synced ${imported.summary.metrics_added} metrics, ${imported.summary.workouts_added} workouts`
    );
    return { status: "synced", imported };
  } catch (error) {
    if (error instanceof ConfigurationChanged || generation(db) !== gen) {
      return { status: "error", message: "Relay settings changed during sync. Sync again if needed." };
    }
    const message = error instanceof RelayError
      ? error.message
      : error instanceof Error && /^(Enter |The relay URL|The sync token)/.test(error.message)
        ? error.message
        : "Automatic health sync failed. Check your relay settings and try again.";
    if (attempted) {
      try {
        await setAppSetting(db, "hae_last_sync_status", `Sync failed: ${message}`);
      } catch {
        // The database may have been closed while the app was shutting down.
      }
    }
    return { status: "error", message };
  }
}

export async function syncHealthAutoExportFromRelay(
  db: FitnessDb,
  options: { force?: boolean; now?: Date } = {}
): Promise<HaeSyncResult> {
  const current = inFlight.get(db);
  if (current) {
    if (!options.force) return { status: "throttled" };
    await current;
    return syncHealthAutoExportFromRelay(db, options);
  }

  const task = (async (): Promise<HaeSyncResult> => {
    if (typeof navigator !== "undefined" && navigator.locks) {
      const result = await navigator.locks.request(
        "fitness-ai-hae-sync-" + db.raw.name,
        { ifAvailable: !options.force },
        async (lock): Promise<HaeSyncResult> => {
          if (!lock) return { status: "throttled" };
          return runSync(db, options);
        }
      );
      return result;
    }
    return runSync(db, options);
  })().catch((): HaeSyncResult => ({
    status: "error",
    message: "Automatic health sync failed. Try again."
  }));

  inFlight.set(db, task);
  try {
    return await task;
  } finally {
    if (inFlight.get(db) === task) inFlight.delete(db);
  }
}

async function stopPendingSync(db: FitnessDb): Promise<void> {
  invalidateHealthAutoExportSync(db);
  const active = inFlight.get(db);
  if (active) await active;
}

export async function saveAndTestHealthAutoExportRelay(
  db: FitnessDb,
  relayUrl: string,
  enteredToken: string
): Promise<{ ok: boolean; message: string }> {
  let base: string;
  let token: string;
  try {
    base = normalizeRelayUrl(relayUrl);
    const previousUrl = (await getAppSetting<string>(db, "hae_relay_url", "")) || DEFAULT_HAE_RELAY_URL;
    const saved = await getSecret(db, "hae_relay_token");
    if (!enteredToken.trim() && saved && previousUrl && previousUrl !== base) {
      throw new RelayError("Enter the sync token again to use a different relay URL.");
    }
    token = cleanToken(enteredToken.trim() || saved?.value || "");
    await stopPendingSync(db);

    const changed = previousUrl !== base || saved?.value !== token;
    await setSecret(db, "hae_relay_token", token);
    await setAppSetting(db, "hae_relay_url", base);
    if (changed) {
      await setAppSetting(db, "hae_last_synced_at", null);
      await setAppSetting(db, "hae_last_checked_at", null);
    }
  } catch (error) {
    if (
      error instanceof RelayError ||
      (error instanceof Error && /^(Enter |The relay URL|The sync token)/.test(error.message))
    ) {
      return { ok: false, message: error.message };
    }
    return { ok: false, message: "Could not save the relay settings securely on this device." };
  }

  const gen = generation(db);
  const result = await testHealthAutoExportRelay(db, base, token);
  if (generation(db) !== gen) return { ok: false, message: "Relay settings changed during the connection test." };
  await setAppSetting(
    db,
    "hae_last_sync_status",
    result.ok ? result.message : `Connection test failed: ${result.message}`
  );
  if (!result.ok) return result;

  const synced = await syncHealthAutoExportFromRelay(db, { force: true });
  if (synced.status === "error") {
    return { ok: false, message: `Relay saved and connected, but sync failed: ${synced.message}` };
  }
  return result;
}

/** Disconnects this device. Already imported health data and the remote relay are unchanged. */
export async function clearHealthAutoExportRelay(db: FitnessDb): Promise<void> {
  await stopPendingSync(db);
  await deleteSecret(db, "hae_relay_token");
  await setAppSetting(db, "hae_relay_url", "");
  await setAppSetting(db, "hae_last_synced_at", null);
  await setAppSetting(db, "hae_last_checked_at", null);
  await setAppSetting(db, "hae_last_sync_status", null);
}
