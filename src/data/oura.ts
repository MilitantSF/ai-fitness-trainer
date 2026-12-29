import { FitnessDb } from "../db/client.ts";
import { addDaysIso, formatIsoWithOffset, toLocalIsoDate } from "../db/dates.ts";
import type { OuraDailyRecord } from "../db/schema.ts";
import { appendDebugLog } from "../debug-log/logger.ts";
import { getEffectiveParameters } from "../parameters/engine.ts";
import { deleteSecret, getSecret, hasSecret, setSecret } from "../secrets/store.ts";
import { DEFAULT_HAE_RELAY_URL, normalizeRelayUrl } from "./healthAutoExportSync.ts";
import { getAppSetting, setAppSetting, type OuraConnectionStatus } from "./settingsStore.ts";

export const OURA_AUTHORIZE_URL = "https://cloud.ouraring.com/oauth/authorize";
export const OURA_TOKEN_URL = `${DEFAULT_HAE_RELAY_URL}/oura/token`;
export const OURA_API_BASE = `${DEFAULT_HAE_RELAY_URL}/oura/v2/usercollection`;

async function getOuraRelayBase(db: FitnessDb): Promise<string> {
  const configured = await getAppSetting<string>(db, "hae_relay_url", "");
  const value = typeof configured === "string" ? configured.trim() : "";
  return normalizeRelayUrl(value || DEFAULT_HAE_RELAY_URL);
}

/**
 * Shared public Oura App ID (a Client ID is not a secret). Leave empty to ask each user for
 * the App ID they were given; set it to make Connect Oura Ring a one-tap sign-in.
 */
export const DEFAULT_OURA_CLIENT_ID = "898d2bd1-1838-4f51-8bf4-e3f743334682";

export const OURA_SCOPES = "daily personal";

const PKCE_STORAGE_KEY = "fitness_oura_pkce_v1";

export interface OuraPkceSession {
  verifier: string;
  state: string;
  clientId: string;
  redirectUri: string;
  createdAt: string;
}

export interface OuraSyncResult {
  ok: boolean;
  daysSynced: number;
  status: OuraConnectionStatus;
  error: string | null;
  corsBlocked: boolean;
}

export interface OuraSuspectParams {
  timeInBedMinHours: number;
  sleepMinHours: number;
  efficiencyAbovePct: number;
  sleepScoreBelow: number;
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function generateCodeVerifier(length = 64): string {
  const bytes = new Uint8Array(length);
  globalThis.crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes).slice(0, 96);
}

export async function generateCodeChallenge(verifier: string): Promise<string> {
  const data = new TextEncoder().encode(verifier);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", data);
  return base64UrlEncode(new Uint8Array(digest));
}

export function generateOAuthState(): string {
  const bytes = new Uint8Array(24);
  globalThis.crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

export function getOuraRedirectUri(): string {
  if (typeof window === "undefined" || !window.location) {
    return "https://localhost/";
  }
  return window.location.origin + window.location.pathname;
}

export async function buildOuraAuthUrl(
  clientId: string,
  redirectUri: string = getOuraRedirectUri()
): Promise<{ url: string; session: OuraPkceSession }> {
  const trimmedClientId = clientId.trim() || DEFAULT_OURA_CLIENT_ID;
  if (!trimmedClientId) {
    throw new Error("Enter your Oura App ID before connecting.");
  }

  const verifier = generateCodeVerifier();
  const challenge = await generateCodeChallenge(verifier);
  const state = generateOAuthState();

  const params = new URLSearchParams({
    response_type: "code",
    client_id: trimmedClientId,
    redirect_uri: redirectUri,
    scope: OURA_SCOPES,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256"
  });

  const session: OuraPkceSession = {
    verifier,
    state,
    clientId: trimmedClientId,
    redirectUri,
    createdAt: formatIsoWithOffset()
  };

  if (typeof window !== "undefined" && window.sessionStorage) {
    window.sessionStorage.setItem(PKCE_STORAGE_KEY, JSON.stringify(session));
  }

  return {
    url: `${OURA_AUTHORIZE_URL}?${params.toString()}`,
    session
  };
}

export function readStoredPkceSession(): OuraPkceSession | null {
  if (typeof window === "undefined" || !window.sessionStorage) return null;
  const raw = window.sessionStorage.getItem(PKCE_STORAGE_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as OuraPkceSession;
  } catch {
    return null;
  }
}

export function clearStoredPkceSession(): void {
  if (typeof window !== "undefined" && window.sessionStorage) {
    window.sessionStorage.removeItem(PKCE_STORAGE_KEY);
  }
}

function isLikelyCorsOrNetworkError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (/illegal invocation|can only call window\.fetch/i.test(err.message)) {
    return false;
  }
  if (/failed to fetch|networkerror|load failed|cors/i.test(err.message)) {
    return true;
  }
  if (err instanceof TypeError) {
    return /^(?:fetch(?: failed| error| failure| request failed)?|network (?:error|failure|request failed)|the network connection was lost\.?)?$/i.test(err.message.trim());
  }
  return false;
}

export async function handleOuraOAuthCallback(
  db: FitnessDb,
  search: string,
  options?: {
    fetchImpl?: typeof fetch;
    pkceSession?: OuraPkceSession | null;
    now?: Date;
  }
): Promise<{ handled: boolean; ok: boolean; error: string | null; corsBlocked?: boolean }> {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const code = params.get("code");
  const state = params.get("state");
  const oauthError = params.get("error");

  if (!code && !oauthError) {
    return { handled: false, ok: false, error: null };
  }

  if (oauthError) {
    await setAppSetting(db, "oura_status", "needs_reauth");
    await setAppSetting(db, "oura_last_error", oauthError === "access_denied" ? "Oura sign-in was cancelled. Tap Connect Oura Ring when you are ready." : "Oura could not complete sign-in. Tap Connect Oura Ring to try again.");
    clearStoredPkceSession();
    return { handled: true, ok: false, error: oauthError === "access_denied" ? "Oura sign-in was cancelled. Tap Connect Oura Ring when you are ready." : "Oura could not complete sign-in. Tap Connect Oura Ring to try again." };
  }

  const session = options?.pkceSession !== undefined ? options.pkceSession : readStoredPkceSession();
  if (!session) {
    return {
      handled: true,
      ok: false,
      error: "Your Oura sign-in timed out. Tap Connect Oura Ring to try again."
    };
  }
  if (!state || state !== session.state) {
    clearStoredPkceSession();
    return {
      handled: true,
      ok: false,
      error: "Your Oura sign-in could not be verified. Tap Connect Oura Ring to try again."
    };
  }

  const fetchFn = options?.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const now = options?.now ?? new Date();
  const started = Date.now();

  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: code!,
    redirect_uri: session.redirectUri,
    client_id: session.clientId,
    code_verifier: session.verifier
  });

  try {
    const relayBase = await getOuraRelayBase(db);
    const resp = await fetchFn(`${relayBase}/oura/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString()
    });
    const text = await resp.text();
    const latency = Date.now() - started;

    await appendDebugLog(
      db,
      {
        service: "oura",
        endpoint: "/oauth/token",
        http_status: resp.status,
        latency_ms: latency,
        zdr_header: null,
        raw_response: resp.ok ? JSON.stringify({ ok: true, token_type: "bearer" }) : text.slice(0, 1000)
      },
      now
    );

    clearStoredPkceSession();

    if (!resp.ok) {
      const msg =
        resp.status === 400 || resp.status === 401
          ? "Oura could not finish connecting. Check your Oura App ID and tap Connect Oura Ring to try again."
          : "Oura is having trouble right now. Please try connecting again in a few minutes.";
      await setAppSetting(db, "oura_status", "needs_reauth");
      await setAppSetting(db, "oura_last_error", msg);
      return { handled: true, ok: false, error: msg };
    }

    const parsed = JSON.parse(text) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
    };

    if (!parsed.access_token) {
      await setAppSetting(db, "oura_status", "needs_reauth");
      await setAppSetting(db, "oura_last_error", "Oura did not finish connecting. Tap Connect Oura Ring to try again.");
      return { handled: true, ok: false, error: "Oura did not finish connecting. Tap Connect Oura Ring to try again." };
    }

    const expiresAt = parsed.expires_in
      ? formatIsoWithOffset(new Date(now.getTime() + parsed.expires_in * 1000))
      : null;

    await setSecret(db, "oura_access_token", parsed.access_token, expiresAt);
    if (parsed.refresh_token) {
      await setSecret(db, "oura_refresh_token", parsed.refresh_token, null);
    }
    await setAppSetting(db, "oura_client_id", session.clientId);
    await setAppSetting(db, "oura_status", "connected");
    await setAppSetting(db, "oura_last_error", null);

    return { handled: true, ok: true, error: null };
  } catch (err) {
    clearStoredPkceSession();
    const corsBlocked = isLikelyCorsOrNetworkError(err);
    const msg = corsBlocked
      ? "Could not reach Oura. Check your internet connection and try again. You can also import Apple Health data in the meantime."
      : err instanceof Error
        ? err.message
        : String(err);
    await setAppSetting(db, "oura_status", corsBlocked ? "cors_blocked" : "needs_reauth");
    await setAppSetting(db, "oura_last_error", msg);
    return { handled: true, ok: false, error: msg, corsBlocked };
  }
}

/**
 * Single-use refresh token rotation: saves the new token pair BEFORE returning
 * so the next API call uses the fresh access token (§2.3).
 */
export async function refreshOuraToken(
  db: FitnessDb,
  options?: {
    fetchImpl?: typeof fetch;
    now?: Date;
  }
): Promise<{ ok: boolean; accessToken: string | null; error: string | null; corsBlocked?: boolean }> {
  const [refreshSecret, clientId] = await Promise.all([
    getSecret(db, "oura_refresh_token"),
    getAppSetting<string>(db, "oura_client_id", "")
  ]);

  if (!refreshSecret?.value || !clientId.trim()) {
    await setAppSetting(db, "oura_status", "needs_reauth");
    await setAppSetting(db, "oura_last_error", "Your Oura connection expired. Tap Reconnect Oura to sign in again.");
    return { ok: false, accessToken: null, error: "Your Oura connection expired. Tap Reconnect Oura to sign in again." };
  }

  const fetchFn = options?.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const now = options?.now ?? new Date();
  const started = Date.now();

  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshSecret.value,
    client_id: clientId.trim()
  });

  try {
    const relayBase = await getOuraRelayBase(db);
    const resp = await fetchFn(`${relayBase}/oura/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString()
    });
    const text = await resp.text();
    const latency = Date.now() - started;

    await appendDebugLog(
      db,
      {
        service: "oura",
        endpoint: "/oauth/token (refresh)",
        http_status: resp.status,
        latency_ms: latency,
        zdr_header: null,
        raw_response: resp.ok ? JSON.stringify({ ok: true, refreshed: true }) : text.slice(0, 1000)
      },
      now
    );

    if (!resp.ok) {
      await setAppSetting(db, "oura_status", "needs_reauth");
      await setAppSetting(db, "oura_last_error", "Your Oura connection expired. Tap Reconnect Oura to sign in again.");
      return { ok: false, accessToken: null, error: "Your Oura connection expired. Tap Reconnect Oura to sign in again." };
    }

    const parsed = JSON.parse(text) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
    };

    if (!parsed.access_token) {
      await setAppSetting(db, "oura_status", "needs_reauth");
      return { ok: false, accessToken: null, error: "Your Oura connection expired. Tap Reconnect Oura to sign in again." };
    }

    const expiresAt = parsed.expires_in
      ? formatIsoWithOffset(new Date(now.getTime() + parsed.expires_in * 1000))
      : null;

    // Single-use refresh tokens: persist the new pair before any subsequent data call.
    await setSecret(db, "oura_access_token", parsed.access_token, expiresAt);
    if (parsed.refresh_token) {
      await setSecret(db, "oura_refresh_token", parsed.refresh_token, null);
    }
    await setAppSetting(db, "oura_status", "connected");
    await setAppSetting(db, "oura_last_error", null);

    return { ok: true, accessToken: parsed.access_token, error: null };
  } catch (err) {
    const corsBlocked = isLikelyCorsOrNetworkError(err);
    const msg = corsBlocked
      ? "Could not reach Oura to refresh your connection. Check your internet connection and try Sync Now again."
      : err instanceof Error
        ? err.message
        : String(err);
    await setAppSetting(db, "oura_status", corsBlocked ? "cors_blocked" : "needs_reauth");
    await setAppSetting(db, "oura_last_error", msg);
    return { ok: false, accessToken: null, error: msg, corsBlocked };
  }
}

export function evaluateSuspectNight(
  record: Pick<OuraDailyRecord, "total_sleep_sec" | "stage_seconds" | "efficiency" | "sleep_score">,
  params: OuraSuspectParams
): { suspect: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const totalSleepHours = record.total_sleep_sec !== null ? record.total_sleep_sec / 3600 : null;
  const timeInBedSec =
    record.stage_seconds && typeof record.stage_seconds.time_in_bed === "number"
      ? record.stage_seconds.time_in_bed
      : record.total_sleep_sec !== null && record.efficiency && record.efficiency > 0
        ? Math.round(record.total_sleep_sec / (record.efficiency / 100))
        : null;
  const timeInBedHours = timeInBedSec !== null ? timeInBedSec / 3600 : null;

  if (timeInBedHours !== null && timeInBedHours < params.timeInBedMinHours) {
    reasons.push(`Time in bed (${timeInBedHours.toFixed(1)}h) below ${params.timeInBedMinHours}h`);
  }
  if (totalSleepHours !== null && totalSleepHours < params.sleepMinHours) {
    reasons.push(`Total sleep (${totalSleepHours.toFixed(1)}h) below ${params.sleepMinHours}h`);
  }
  if (
    record.efficiency !== null &&
    record.sleep_score !== null &&
    record.efficiency > params.efficiencyAbovePct &&
    record.sleep_score < params.sleepScoreBelow
  ) {
    reasons.push(
      `Efficiency (${record.efficiency}%) above ${params.efficiencyAbovePct}% while sleep score (${record.sleep_score}) below ${params.sleepScoreBelow}`
    );
  }

  return { suspect: reasons.length > 0, reasons };
}

interface RawOuraSleepPeriod {
  day?: string;
  type?: string;
  total_sleep_duration?: number | null;
  time_in_bed?: number | null;
  deep_sleep_duration?: number | null;
  rem_sleep_duration?: number | null;
  light_sleep_duration?: number | null;
  awake_time?: number | null;
  efficiency?: number | null;
  average_hrv?: number | null;
  lowest_heart_rate?: number | null;
  deleted?: boolean;
}

/**
 * Selects the non-deleted sleep period with the largest total sleep per day,
 * preferring long_sleep over other period types (§2.3).
 */
export function selectPrimarySleepPeriod(
  periods: RawOuraSleepPeriod[]
): Map<string, RawOuraSleepPeriod> {
  const byDay = new Map<string, RawOuraSleepPeriod[]>();
  for (const p of periods) {
    if (!p.day || p.deleted) continue;
    const list = byDay.get(p.day) ?? [];
    list.push(p);
    byDay.set(p.day, list);
  }

  const chosen = new Map<string, RawOuraSleepPeriod>();
  for (const [day, list] of byDay.entries()) {
    const longSleeps = list.filter((p) => p.type === "long_sleep");
    const pool = longSleeps.length > 0 ? longSleeps : list;
    pool.sort((a, b) => (b.total_sleep_duration ?? 0) - (a.total_sleep_duration ?? 0));
    if (pool[0]) chosen.set(day, pool[0]);
  }
  return chosen;
}

async function fetchOuraEndpointWithRetry(
  db: FitnessDb,
  endpoint: string,
  query: URLSearchParams,
  tokenRef: { accessToken: string },
  options: {
    fetchImpl: typeof fetch;
    delayImpl: (ms: number) => Promise<void>;
    now: Date;
  }
): Promise<{ ok: boolean; data: unknown[]; status: number | null; error: string | null; corsBlocked?: boolean; authFailed?: boolean; permissionError?: boolean }> {
  let url: string;
  try {
    const relayBase = await getOuraRelayBase(db);
    url = `${relayBase}/oura/v2/usercollection/${encodeURIComponent(endpoint)}?${query.toString()}`;
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    await setAppSetting(db, "oura_last_error", error);
    return { ok: false, data: [], status: null, error };
  }
  const backoff5xx = [5000, 30000, 120000];
  let refreshedOnce = false;
  let rateLimitTries = 0;
  let serverErrorTries = 0;

  while (true) {
    const started = Date.now();
    try {
      const fetchFn = options.fetchImpl;
      const resp = await fetchFn(url, {
        method: "GET",
        headers: { Authorization: `Bearer ${tokenRef.accessToken}` }
      });
      const text = await resp.text();
      const latency = Date.now() - started;

      await appendDebugLog(
        db,
        {
          service: "oura",
          endpoint: `/v2/usercollection/${endpoint}`,
          http_status: resp.status,
          latency_ms: latency,
          zdr_header: null,
          raw_response: text.slice(0, 4000)
        },
        options.now
      );

      if (resp.ok) {
        const parsed = JSON.parse(text) as { data?: unknown[] };
        return { ok: true, data: Array.isArray(parsed.data) ? parsed.data : [], status: resp.status, error: null };
      }

      if (resp.status === 401) {
        if (!refreshedOnce) {
          refreshedOnce = true;
          const refreshed = await refreshOuraToken(db, { fetchImpl: options.fetchImpl, now: options.now });
          if (refreshed.ok && refreshed.accessToken) {
            tokenRef.accessToken = refreshed.accessToken;
            continue;
          }
          return {
            ok: false,
            data: [],
            status: 401,
            error: "Your Oura connection expired. Tap Reconnect Oura to sign in again.",
            authFailed: true,
            corsBlocked: refreshed.corsBlocked
          };
        }
        await setAppSetting(db, "oura_status", "needs_reauth");
        await setAppSetting(db, "oura_last_error", "Your Oura connection expired. Tap Reconnect Oura to sign in again.");
        return { ok: false, data: [], status: 401, error: "Your Oura connection expired. Tap Reconnect Oura to sign in again.", authFailed: true };
      }

      if (resp.status === 403) {
        const msg = "Oura did not allow access to your data. Check that your Oura membership is active, then reconnect.";
        await setAppSetting(db, "oura_status", "permission_error");
        await setAppSetting(db, "oura_last_error", msg);
        return { ok: false, data: [], status: 403, error: msg, permissionError: true };
      }

      if (resp.status === 429 && rateLimitTries < 3) {
        rateLimitTries += 1;
        const retryAfterSec = Number(resp.headers.get("Retry-After") ?? "5");
        const waitMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? retryAfterSec * 1000 : 5000;
        await options.delayImpl(waitMs);
        continue;
      }

      if (resp.status >= 500 && serverErrorTries < backoff5xx.length) {
        const waitMs = backoff5xx[serverErrorTries]!;
        serverErrorTries += 1;
        await options.delayImpl(waitMs);
        continue;
      }

      return { ok: false, data: [], status: resp.status, error: `Oura API returned HTTP ${resp.status}` };
    } catch (err) {
      const corsBlocked = isLikelyCorsOrNetworkError(err);
      if (!corsBlocked && serverErrorTries < backoff5xx.length) {
        const waitMs = backoff5xx[serverErrorTries]!;
        serverErrorTries += 1;
        await options.delayImpl(waitMs);
        continue;
      }
      const msg = corsBlocked
        ? "Could not reach Oura. Check your internet connection and try Sync Now again."
        : err instanceof Error
          ? err.message
          : String(err);
      if (corsBlocked) {
        await setAppSetting(db, "oura_status", "cors_blocked");
      }
      await setAppSetting(db, "oura_last_error", msg);
      return { ok: false, data: [], status: null, error: msg, corsBlocked };
    }
  }
}

export async function syncOuraData(
  db: FitnessDb,
  options?: {
    fetchImpl?: typeof fetch;
    delayImpl?: (ms: number) => Promise<void>;
    now?: Date;
    daysBack?: number;
  }
): Promise<OuraSyncResult> {
  const tokenSecret = await getSecret(db, "oura_access_token");
  if (!tokenSecret?.value) {
    return {
      ok: false,
      daysSynced: 0,
      status: "disconnected",
      error: "Oura Ring is not connected.",
      corsBlocked: false
    };
  }

  const now = options?.now ?? new Date();
  const fetchImpl = options?.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const delayImpl = options?.delayImpl ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));

  const params = await getEffectiveParameters(db);
  const paramMap = new Map(params.map((p) => [p.definition.key, p]));
  const baselineNights = options?.daysBack ?? (paramMap.get("baseline_nights")?.value ?? 30);
  const suspectParams: OuraSuspectParams = {
    timeInBedMinHours: paramMap.get("suspect_time_in_bed_min_hours")?.value ?? 4,
    sleepMinHours: paramMap.get("suspect_sleep_min_hours")?.value ?? 3,
    efficiencyAbovePct: paramMap.get("suspect_efficiency_above_pct")?.value ?? 90,
    sleepScoreBelow: paramMap.get("suspect_sleep_score_below")?.value ?? 50
  };

  const endDate = toLocalIsoDate(now);
  const startDate = addDaysIso(endDate, -Math.max(7, Math.round(baselineNights)));
  const query = new URLSearchParams({ start_date: startDate, end_date: endDate });

  const tokenRef = { accessToken: tokenSecret.value };

  const readinessRes = await fetchOuraEndpointWithRetry(db, "daily_readiness", query, tokenRef, {
    fetchImpl,
    delayImpl,
    now
  });
  if (!readinessRes.ok) {
    return {
      ok: false,
      daysSynced: 0,
      status: readinessRes.corsBlocked
        ? "cors_blocked"
        : readinessRes.permissionError
          ? "permission_error"
          : readinessRes.authFailed
            ? "needs_reauth"
            : "connected",
      error: readinessRes.error,
      corsBlocked: Boolean(readinessRes.corsBlocked)
    };
  }

  const dailySleepRes = await fetchOuraEndpointWithRetry(db, "daily_sleep", query, tokenRef, {
    fetchImpl,
    delayImpl,
    now
  });
  if (!dailySleepRes.ok) {
    return {
      ok: false,
      daysSynced: 0,
      status: dailySleepRes.corsBlocked
        ? "cors_blocked"
        : dailySleepRes.permissionError
          ? "permission_error"
          : dailySleepRes.authFailed
            ? "needs_reauth"
            : "connected",
      error: dailySleepRes.error,
      corsBlocked: Boolean(dailySleepRes.corsBlocked)
    };
  }

  const sleepRes = await fetchOuraEndpointWithRetry(db, "sleep", query, tokenRef, {
    fetchImpl,
    delayImpl,
    now
  });
  if (!sleepRes.ok) {
    return {
      ok: false,
      daysSynced: 0,
      status: sleepRes.corsBlocked
        ? "cors_blocked"
        : sleepRes.permissionError
          ? "permission_error"
          : sleepRes.authFailed
            ? "needs_reauth"
            : "connected",
      error: sleepRes.error,
      corsBlocked: Boolean(sleepRes.corsBlocked)
    };
  }

  const readinessByDay = new Map<string, { score?: number | null; temperature_deviation?: number | null }>();
  for (const item of readinessRes.data as Array<{ day?: string; score?: number | null; temperature_deviation?: number | null }>) {
    if (item.day) readinessByDay.set(item.day, item);
  }

  const dailySleepByDay = new Map<string, { score?: number | null }>();
  for (const item of dailySleepRes.data as Array<{ day?: string; score?: number | null }>) {
    if (item.day) dailySleepByDay.set(item.day, item);
  }

  const sleepByDay = selectPrimarySleepPeriod(sleepRes.data as RawOuraSleepPeriod[]);

  const allDays = new Set<string>([
    ...readinessByDay.keys(),
    ...dailySleepByDay.keys(),
    ...sleepByDay.keys()
  ]);

  const existingRecords = await db.getAll("oura_daily");
  const existingByDay = new Map(existingRecords.map((r) => [r.day, r]));
  const fetchedAt = formatIsoWithOffset(now);
  let daysSynced = 0;

  for (const day of [...allDays].sort()) {
    const r = readinessByDay.get(day);
    const ds = dailySleepByDay.get(day);
    const sp = sleepByDay.get(day);

    const stageSeconds: Record<string, number> | null = sp
      ? {
          ...(typeof sp.deep_sleep_duration === "number" ? { deep: sp.deep_sleep_duration } : {}),
          ...(typeof sp.rem_sleep_duration === "number" ? { rem: sp.rem_sleep_duration } : {}),
          ...(typeof sp.light_sleep_duration === "number" ? { light: sp.light_sleep_duration } : {}),
          ...(typeof sp.awake_time === "number" ? { awake: sp.awake_time } : {}),
          ...(typeof sp.time_in_bed === "number" ? { time_in_bed: sp.time_in_bed } : {})
        }
      : null;

    const candidate: OuraDailyRecord = {
      ...(existingByDay.get(day)?.id !== undefined ? { id: existingByDay.get(day)!.id } : {}),
      day,
      readiness_score: typeof r?.score === "number" ? r.score : null,
      sleep_score: typeof ds?.score === "number" ? ds.score : null,
      hrv_avg: typeof sp?.average_hrv === "number" ? sp.average_hrv : null,
      resting_hr: typeof sp?.lowest_heart_rate === "number" ? sp.lowest_heart_rate : null,
      total_sleep_sec: typeof sp?.total_sleep_duration === "number" ? sp.total_sleep_duration : null,
      stage_seconds: stageSeconds && Object.keys(stageSeconds).length > 0 ? stageSeconds : null,
      efficiency: typeof sp?.efficiency === "number" ? sp.efficiency : null,
      temp_deviation: typeof r?.temperature_deviation === "number" ? r.temperature_deviation : null,
      suspect: false,
      suspect_reasons: [],
      oura_status: "ok",
      raw_json: { readiness: r ?? null, daily_sleep: ds ?? null, sleep: sp ?? null },
      fetched_at: fetchedAt
    };

    const suspectCheck = evaluateSuspectNight(candidate, suspectParams);
    candidate.suspect = suspectCheck.suspect;
    candidate.suspect_reasons = suspectCheck.reasons;

    await db.put("oura_daily", candidate);
    daysSynced += 1;
  }

  await setAppSetting(db, "oura_status", "connected");
  await setAppSetting(db, "oura_last_sync_at", fetchedAt);
  await setAppSetting(db, "oura_last_error", null);

  return {
    ok: true,
    daysSynced,
    status: "connected",
    error: null,
    corsBlocked: false
  };
}

export async function disconnectOura(db: FitnessDb): Promise<void> {
  await deleteSecret(db, "oura_access_token");
  await deleteSecret(db, "oura_refresh_token");
  await setAppSetting(db, "oura_status", "disconnected");
  await setAppSetting(db, "oura_last_error", null);
  clearStoredPkceSession();
}

export const OURA_AUTO_SYNC_INTERVAL_MS = 15 * 60 * 1000;

/**
 * Background Oura sync on app launch or resume. Runs only when Oura is connected and the last
 * sync is older than the throttle interval, so opening the app repeatedly does not hammer Oura.
 */
export async function autoSyncOuraIfDue(
  db: FitnessDb,
  options: { now?: Date; sync?: (db: FitnessDb) => Promise<OuraSyncResult> } = {}
): Promise<OuraSyncResult | null> {
  const connected = await hasSecret(db, "oura_access_token");
  if (!connected) return null;
  const last = await getAppSetting<string | null>(db, "oura_last_sync_at", null);
  const now = options.now ?? new Date();
  if (typeof last === "string" && last) {
    const elapsed = now.getTime() - Date.parse(last);
    if (Number.isFinite(elapsed) && elapsed >= 0 && elapsed < OURA_AUTO_SYNC_INTERVAL_MS) return null;
  }
  return (options.sync ?? ((d: FitnessDb) => syncOuraData(d)))(db);
}
