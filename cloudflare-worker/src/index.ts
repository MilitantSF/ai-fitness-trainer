interface KVNamespaceBinding {
  get(key: string): Promise<string | null>;
  get(key: string, type: "json"): Promise<unknown>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
  list?(options?: { prefix?: string; cursor?: string; limit?: number }): Promise<{
    keys: { name: string }[];
    list_complete: boolean;
    cursor?: string;
  }>;
}

export interface Env {
  HEALTH_SYNC_KV: KVNamespaceBinding;
  SYNC_TOKEN?: string;
  SYNC_TOKENS?: string;
  ALLOWED_ORIGIN?: string;
  OURA_CLIENT_SECRET?: string;
}

type JsonObject = Record<string, unknown>;

interface StoredExport {
  updated_at: string;
  payload: JsonObject;
}

const DEFAULT_ORIGIN = "https://militantsf.github.io";
const MAX_BODY_BYTES = 10 * 1024 * 1024;
const MAX_STORED_BYTES = 20 * 1024 * 1024;
const RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const encoder = new TextEncoder();

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function corsHeaders(request: Request, env: Env): Record<string, string> {
  const headers: Record<string, string> = {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    Vary: "Origin"
  };
  const origin = request.headers.get("Origin");
  if (!origin) return headers;

  const configured = env.ALLOWED_ORIGIN?.trim() || DEFAULT_ORIGIN;
  const local = /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/.test(origin);
  if ((configured !== "*" && origin === configured) || local) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Access-Control-Allow-Methods"] = "GET, POST, DELETE, OPTIONS";
    headers["Access-Control-Allow-Headers"] = "Authorization, Content-Type";
    headers["Access-Control-Max-Age"] = "86400";
  }
  return headers;
}

interface UserKeys {
  latest: string;
  meta: string;
  /** Prefix for this user's stored beta reports: u:<hash>:beta: */
  betaPrefix: string;
}

function configuredTokens(env: Env): string[] {
  const tokens: string[] = [];
  const raw = env.SYNC_TOKENS?.trim() ?? "";
  if (raw) {
    if (raw.startsWith("{") || raw.startsWith("[") || raw.startsWith('"')) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new HttpError(503, "The relay sync tokens are not configured correctly.");
      }
      if (!isObject(parsed) && !Array.isArray(parsed)) {
        throw new HttpError(503, "The relay sync tokens are not configured correctly.");
      }
      const values = Array.isArray(parsed) ? parsed : Object.values(parsed);
      const seen = new Set<string>();
      for (const value of values) {
        if (typeof value !== "string") {
          throw new HttpError(503, "The relay sync tokens are not configured correctly.");
        }
        const token = value.trim();
        if (!token) continue;
        // Two different user labels must never share the same token and health data.
        if (isObject(parsed) && seen.has(token)) {
          throw new HttpError(503, "The relay sync tokens are not configured correctly.");
        }
        seen.add(token);
        tokens.push(token);
      }
    } else {
      for (const entry of raw.split(/[,\r\n]+/)) {
        const token = entry.trim();
        if (token) tokens.push(token);
      }
    }
  }
  if (env.SYNC_TOKEN?.trim()) tokens.push(env.SYNC_TOKEN);
  return Array.from(new Set(tokens));
}

async function authenticate(request: Request, env: Env): Promise<UserKeys> {
  const tokens = configuredTokens(env);
  const header = request.headers.get("Authorization") ?? "";
  const match = /^Bearer[ ]+(\S+)$/i.exec(header);
  if (!match?.[1]) throw new HttpError(401, "Missing or invalid sync token.");

  const a = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(match[1])));
  const expected = await Promise.all(
    tokens.map(async (token) => new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(token))))
  );
  let authenticated = 0;
  for (const b of expected) {
    let difference = 0;
    for (let i = 0; i < a.length; i++) difference |= (a[i] ?? 0) ^ (b[i] ?? 0);
    // Avoid ending the comparison early when a matching token is found.
    authenticated |= Number(difference === 0);
  }
  if (!authenticated) {
    // Self-registered users: the phone registers only the SHA-256 of its token.
    const fullHex = Array.from(a, (byte) => byte.toString(16).padStart(2, "0")).join("");
    const registration = await env.HEALTH_SYNC_KV.get(REGISTERED_PREFIX + fullHex);
    if (registration !== null && registration !== undefined) authenticated = 1;
  }
  if (!authenticated) {
    if (tokens.length === 0) throw new HttpError(503, "The relay sync token is not configured.");
    throw new HttpError(401, "Missing or invalid sync token.");
  }

  // The storage namespace is derived only from the authenticated token's SHA-256 hash.
  const hex = Array.from(a.slice(0, 16), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return { latest: "u:" + hex + ":latest", meta: "u:" + hex + ":meta", betaPrefix: "u:" + hex + ":beta:" };
}

const REGISTERED_PREFIX = "reg:";
const REGISTER_COUNT_KEY = "regcount:total";
const REGISTER_IP_PREFIX = "regip:";
/** Maximum self-registered users. */
export const MAX_SELF_REGISTERED_USERS = 25;
/** Maximum new registrations per IP address per 24 hours. */
export const MAX_REGISTRATIONS_PER_IP_PER_DAY = 5;
const REGISTER_WINDOW_SECONDS = 24 * 60 * 60;
const MAX_REGISTER_BODY_BYTES = 4096;

function registrationOriginAllowed(origin: string | null, env: Env): boolean {
  if (!origin) return false;
  const configured = env.ALLOWED_ORIGIN?.trim() || DEFAULT_ORIGIN;
  if (configured !== "*" && origin === configured) return true;
  return /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/.test(origin);
}

function parseCount(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, Math.floor(value));
  if (typeof value === "string") {
    const n = Number(value);
    if (Number.isFinite(n)) return Math.max(0, Math.floor(n));
  }
  if (isObject(value) && typeof value.count === "number") return Math.max(0, Math.floor(value.count));
  return 0;
}

async function readSmallJsonBody(request: Request): Promise<unknown> {
  const length = request.headers.get("Content-Length");
  if (length !== null && Number(length) > MAX_REGISTER_BODY_BYTES) throw new HttpError(413, "Request body is too large.");
  if (!request.body) throw new HttpError(400, "Request body must be valid JSON.");
  const text = await request.text();
  if (encoder.encode(text).byteLength > MAX_REGISTER_BODY_BYTES) throw new HttpError(413, "Request body is too large.");
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new HttpError(400, "Request body must be valid JSON.");
  }
}

/**
 * Self-service registration. The phone generates its own token and sends only
 * its SHA-256 hash, so the raw token never reaches the relay until it is used
 * as a Bearer header on /sync. Nothing secret is returned or logged.
 */
async function handleRegister(request: Request, env: Env): Promise<JsonObject> {
  if (!registrationOriginAllowed(request.headers.get("Origin"), env)) {
    throw new HttpError(403, "Origin not allowed.");
  }
  if (request.method !== "POST") throw new HttpError(405, "Method not allowed.");

  const body = await readSmallJsonBody(request);
  const tokenHash = isObject(body) ? body.token_hash : undefined;
  if (typeof tokenHash !== "string" || !/^[0-9a-f]{64}$/.test(tokenHash)) {
    throw new HttpError(400, "token_hash must be a 64-character lowercase hex SHA-256 hash.");
  }

  return serialized(async () => {
    const kv = env.HEALTH_SYNC_KV;
    const regKey = REGISTERED_PREFIX + tokenHash;
    if ((await kv.get(regKey)) !== null) return { ok: true };

    const ip = (request.headers.get("CF-Connecting-IP") ?? "unknown").trim() || "unknown";
    const ipKey = REGISTER_IP_PREFIX + (await sha256Hex(ip)).slice(0, 32);
    const ipCount = parseCount(await kv.get(ipKey));
    if (ipCount >= MAX_REGISTRATIONS_PER_IP_PER_DAY) {
      throw new HttpError(429, "Too many new sync codes were created from this network today. Please try again tomorrow.");
    }

    const total = parseCount(await kv.get(REGISTER_COUNT_KEY));
    if (total >= MAX_SELF_REGISTERED_USERS) {
      throw new HttpError(503, "New sign-ups are full right now.");
    }

    await kv.put(regKey, JSON.stringify({ created_at: new Date().toISOString() }));
    await kv.put(REGISTER_COUNT_KEY, JSON.stringify(total + 1));
    await kv.put(ipKey, JSON.stringify(ipCount + 1), { expirationTtl: REGISTER_WINDOW_SECONDS });
    return { ok: true };
  });
}

async function readJsonBody(request: Request): Promise<unknown> {
  const length = request.headers.get("Content-Length");
  if (length !== null && Number(length) > MAX_BODY_BYTES) {
    throw new HttpError(413, "Health export exceeds the 10 MB limit.");
  }
  if (!request.body) throw new HttpError(400, "Request body must be valid JSON.");

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel();
        throw new HttpError(413, "Health export exceeds the 10 MB limit.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes)) as unknown;
  } catch {
    throw new HttpError(400, "Request body must be valid JSON.");
  }
}

function validatePayload(value: unknown): { payload: JsonObject; metrics: unknown[]; workouts: unknown[] } {
  if (!isObject(value)) throw new HttpError(400, "Expected a Health Auto Export JSON object.");
  if (value.data !== undefined && value.data !== null && !isObject(value.data)) {
    throw new HttpError(400, "Expected data to be a Health Auto Export object.");
  }
  const data = isObject(value.data) ? value.data : {};
  const metrics = data.metrics ?? value.metrics;
  const workouts = data.workouts ?? value.workouts;
  if (metrics === undefined && workouts === undefined) {
    // Health Auto Export can omit data types that have no readings for the period.
    if (isObject(value.data) && Object.keys(value.data).length === 0) {
      return { payload: value, metrics: [], workouts: [] };
    }
    throw new HttpError(400, "Expected Health Auto Export metrics or workouts arrays.");
  }
  if (metrics !== undefined && !Array.isArray(metrics)) {
    throw new HttpError(400, "Metrics must be an array.");
  }
  if (workouts !== undefined && !Array.isArray(workouts)) {
    throw new HttpError(400, "Workouts must be an array.");
  }
  return {
    payload: value,
    metrics: (metrics as unknown[] | undefined) ?? [],
    workouts: (workouts as unknown[] | undefined) ?? []
  };
}

function parseHealthDate(value: unknown): number {
  if (typeof value !== "string") return NaN;
  const normalized = value
    .trim()
    .replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})\s*([+-]\d{2})(\d{2})$/, "$1T$2$3:$4")
    .replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})$/, "$1T$2");
  return Date.parse(normalized);
}

function extract(payload: JsonObject): { metrics: unknown[]; workouts: unknown[] } {
  return validatePayload(payload);
}

function workoutSyncIdentifier(workout: JsonObject): string | undefined {
  const metadata = isObject(workout.metadata) ? workout.metadata : null;
  if (!metadata) return undefined;
  for (const value of [metadata.HKMetadataKeySyncIdentifier, metadata.HKExternalUUID]) {
    if (typeof value === "string" && value.trim() !== "") return value;
  }
  return undefined;
}

function workoutSyncVersion(workout: JsonObject): number | undefined {
  const value = isObject(workout.metadata) ? workout.metadata.HKMetadataKeySyncVersion : undefined;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function workoutFallbackKey(workout: JsonObject): string {
  const duration =
    typeof workout.duration === "number" && Number.isFinite(workout.duration) && workout.duration > 0
      ? Math.round(workout.duration)
      : Math.max(
          0,
          Math.round((parseHealthDate(workout.end ?? workout.start) - parseHealthDate(workout.start)) / 1000)
        );
  return JSON.stringify(["fallback", workout.name ?? workout.type ?? "Workout", workout.start, duration]);
}

/**
 * Keep one version of an identified workout. Remember earlier descriptions so the
 * phone can also remove records imported before it stored workout identifiers.
 */
function combineIdentifiedWorkouts(existing: JsonObject, incoming: JsonObject): JsonObject {
  const existingVersion = workoutSyncVersion(existing);
  const incomingVersion = workoutSyncVersion(incoming);
  const useExisting =
    existingVersion !== undefined && incomingVersion !== undefined && incomingVersion < existingVersion;
  const winner = useExisting ? existing : incoming;
  const winnerKey = typeof winner.start === "string" ? workoutFallbackKey(winner) : null;

  const previous = new Map<string, JsonObject>();
  const remember = (candidate: unknown) => {
    if (!isObject(candidate) || typeof candidate.start !== "string") return;
    const key = workoutFallbackKey(candidate);
    if (key === winnerKey || previous.has(key)) return;
    previous.set(key, {
      name: candidate.name ?? candidate.type ?? "Workout",
      start: candidate.start,
      end: candidate.end ?? candidate.start,
      ...(typeof candidate.duration === "number" ? { duration: candidate.duration } : {})
    });
  };
  for (const workout of [existing, incoming]) {
    if (Array.isArray(workout.fitness_ai_previous_workouts)) {
      for (const item of workout.fitness_ai_previous_workouts) remember(item);
    }
    remember(workout);
  }

  if (previous.size === 0) {
    if ("fitness_ai_previous_workouts" in winner) {
      const { fitness_ai_previous_workouts: _removed, ...rest } = winner;
      return rest;
    }
    return winner;
  }
  return { ...winner, fitness_ai_previous_workouts: Array.from(previous.values()) };
}

function mergeWorkouts(
  previous: unknown[],
  incoming: unknown[],
  cutoff: number
): unknown[] {
  const workouts = new Map<string, unknown>();
  const addWorkouts = (list: unknown[], isNew: boolean) => {
    for (const workout of list) {
      if (!isNew && isObject(workout)) {
        const ms = parseHealthDate(workout.end ?? workout.start);
        if (!Number.isNaN(ms) && ms < cutoff) continue;
      }
      const identifier = isObject(workout) ? workoutSyncIdentifier(workout) : undefined;
      const key =
        identifier !== undefined
          ? JSON.stringify(["id", identifier])
          : isObject(workout) && typeof workout.start === "string"
            ? workoutFallbackKey(workout)
            : JSON.stringify(workout);
      const existing = workouts.get(key);
      if (identifier !== undefined && isObject(existing) && isObject(workout)) {
        workouts.set(key, combineIdentifiedWorkouts(existing, workout));
      } else {
        workouts.set(key, workout);
      }
    }
  };
  addWorkouts(previous, false);
  addWorkouts(incoming, true);
  return Array.from(workouts.values());
}

/**
 * Health Auto Export sends metrics and workouts from separate automations and can
 * split an export into batches. Keep recent uploads together so none are lost
 * before the phone opens Fitness AI.
 */
function mergeExports(
  previous: JsonObject,
  previousUpdatedAt: string,
  incoming: ReturnType<typeof validatePayload>,
  now: number
): JsonObject {
  const old = extract(previous);
  const cutoff = now - RETENTION_MS;

  type Group = { base: JsonObject; entries: Map<string, unknown> };
  const groups = new Map<string, Group>();
  const otherMetrics: unknown[] = [];

  const addMetrics = (metrics: unknown[], isNew: boolean) => {
    for (const group of metrics) {
      if (!isObject(group) || typeof group.name !== "string" || !Array.isArray(group.data)) {
        if (isNew) otherMetrics.push(group);
        continue;
      }
      const key = JSON.stringify([group.name, group.units ?? ""]);
      let target = groups.get(key);
      if (!target) {
        target = { base: group, entries: new Map() };
        groups.set(key, target);
      } else if (isNew) {
        target.base = group;
      }
      for (const entry of group.data) {
        const date = isObject(entry) ? (entry.date ?? entry.startDate) : undefined;
        if (!isNew) {
          const ms = parseHealthDate(date);
          if (!Number.isNaN(ms) && ms < cutoff) continue;
        }
        const entryKey =
          isObject(entry) && typeof date === "string"
            ? JSON.stringify([date, entry.source ?? ""])
            : JSON.stringify(entry);
        target.entries.set(entryKey, entry);
      }
    }
  };

  const previousAge = now - Date.parse(previousUpdatedAt);
  if (!(previousAge > RETENTION_MS)) addMetrics(old.metrics, false);
  addMetrics(incoming.metrics, true);

  const workouts = mergeWorkouts(
    !(previousAge > RETENTION_MS) ? old.workouts : [],
    incoming.workouts,
    cutoff
  );

  const metrics: unknown[] = [];
  for (const group of groups.values()) {
    if (group.entries.size > 0) {
      metrics.push({ ...group.base, data: Array.from(group.entries.values()) });
    }
  }
  metrics.push(...otherMetrics);
  return { data: { metrics, workouts } };
}

async function readLatest(env: Env, keys: UserKeys): Promise<StoredExport | null> {
  return (await env.HEALTH_SYNC_KV.get(keys.latest, "json")) as StoredExport | null;
}

// Serialize writes within one Worker isolate. KV is eventually consistent across regions.
let writeQueue: Promise<unknown> = Promise.resolve();
function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const task = writeQueue.then(fn, fn);
  writeQueue = task.catch(() => undefined);
  return task;
}

function nextTimestamp(previous: string | undefined): string {
  const now = Date.now();
  const prev = previous ? Date.parse(previous) : NaN;
  return new Date(!Number.isNaN(prev) && prev >= now ? prev + 1 : now).toISOString();
}

const BETA_REPORT_FORMAT = "fitness-ai-beta-report-1";
export const BETA_REPORT_RETENTION = 14;

function isBetaReport(value: unknown): value is JsonObject {
  return isObject(value) && value.format === BETA_REPORT_FORMAT;
}

/** Sortable UTC key part, so the newest reports sort last regardless of the phone's UTC offset. */
function betaReportKeySuffix(report: JsonObject, receivedAt: Date): string {
  const exported = typeof report.exported_at === "string" ? Date.parse(report.exported_at) : NaN;
  const stamp = new Date(Number.isNaN(exported) ? receivedAt.getTime() : exported).toISOString();
  const trigger =
    typeof report.beta_trigger === "string" && /^[a-z_]{1,32}$/.test(report.beta_trigger) ? report.beta_trigger : "report";
  return stamp + ":" + trigger;
}

async function listBetaReportKeys(env: Env, keys: UserKeys): Promise<string[]> {
  const names: string[] = [];
  const list = env.HEALTH_SYNC_KV.list;
  if (!list) return names;
  let cursor: string | undefined;
  do {
    const page = await list.call(env.HEALTH_SYNC_KV, { prefix: keys.betaPrefix, cursor, limit: 1000 });
    for (const key of page.keys) names.push(key.name);
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return names.sort();
}

/**
 * Stores one beta report under the authenticated user's own beta prefix and
 * keeps only the newest BETA_REPORT_RETENTION reports. Never reads or writes
 * the user's health export (:latest) or its metadata (:meta).
 */
async function storeBetaReport(report: JsonObject, env: Env, keys: UserKeys): Promise<JsonObject> {
  const receivedAt = new Date();
  const key = keys.betaPrefix + betaReportKeySuffix(report, receivedAt);
  const value = JSON.stringify({ received_at: receivedAt.toISOString(), report });
  if (encoder.encode(value).byteLength > MAX_BODY_BYTES) {
    throw new HttpError(413, "Beta report exceeds the 10 MB limit.");
  }
  return serialized(async () => {
    await env.HEALTH_SYNC_KV.put(key, value);
    const stored = await listBetaReportKeys(env, keys);
    const excess = stored.length - BETA_REPORT_RETENTION;
    if (excess > 0) {
      for (const old of stored.slice(0, excess)) {
        await env.HEALTH_SYNC_KV.delete(old);
      }
    }
    return { ok: true, beta_report: true, stored_at: receivedAt.toISOString() };
  });
}

async function storeExport(request: Request, env: Env, keys: UserKeys): Promise<JsonObject> {
  const body = await readJsonBody(request);
  if (isBetaReport(body)) return storeBetaReport(body, env, keys);
  const incoming = validatePayload(body);
  const metricsCount = incoming.metrics.reduce<number>(
    (count, group) => count + (isObject(group) && Array.isArray(group.data) ? group.data.length : 0),
    0
  );

  return serialized(async () => {
    const previous = await readLatest(env, keys);

    // An empty export must not change or replace previously stored health data.
    if (previous && incoming.metrics.length === 0 && incoming.workouts.length === 0) {
      return { ok: true, updated_at: previous.updated_at, metrics_count: 0, workouts_count: 0 };
    }

    const updatedAt = nextTimestamp(previous?.updated_at);
    let payload = incoming.payload;
    let merged = false;
    if (previous) {
      const prior = extract(previous.payload);
      if (prior.metrics.length > 0 || prior.workouts.length > 0) {
        payload = mergeExports(previous.payload, previous.updated_at, incoming, Date.now());
        merged = true;
      }
    }
    if (!merged) {
      const unique = mergeWorkouts([], incoming.workouts, Date.now() - RETENTION_MS);
      if (unique.length !== incoming.workouts.length) {
        const data = payload.data;
        if (isObject(data) && data.workouts !== undefined && data.workouts !== null) {
          payload = { ...payload, data: { ...data, workouts: unique } };
        } else {
          payload = { ...payload, workouts: unique };
        }
      }
    }

    let serializedValue = JSON.stringify({ updated_at: updatedAt, payload });
    if (encoder.encode(serializedValue).byteLength > MAX_STORED_BYTES) {
      // Try a shorter retention window, keeping the current upload intact.
      if (previous) {
        payload = mergeExports(previous.payload, previous.updated_at, incoming, Date.now() + 76 * 24 * 60 * 60 * 1000);
        serializedValue = JSON.stringify({ updated_at: updatedAt, payload });
      }
      if (encoder.encode(serializedValue).byteLength > MAX_STORED_BYTES) {
        throw new HttpError(413, "Stored health exports exceed the relay storage limit. Reduce the export size or clear the relay.");
      }
    }

    await env.HEALTH_SYNC_KV.put(keys.latest, serializedValue);
    await env.HEALTH_SYNC_KV.put(keys.meta, JSON.stringify({ updated_at: updatedAt }));
    return {
      ok: true,
      updated_at: updatedAt,
      metrics_count: metricsCount,
      workouts_count: incoming.workouts.length
    };
  });
}

async function getExport(url: URL, env: Env, keys: UserKeys): Promise<JsonObject> {
  const since = url.searchParams.get("since");
  let sinceMs: number | null = null;
  if (since !== null && since !== "") {
    sinceMs = Date.parse(since);
    if (Number.isNaN(sinceMs)) throw new HttpError(400, "The since parameter must be an ISO timestamp.");
  }

  const meta = (await env.HEALTH_SYNC_KV.get(keys.meta, "json")) as { updated_at: string } | null;
  if (meta && sinceMs !== null && Date.parse(meta.updated_at) <= sinceMs) {
    return { ok: true, has_update: false, updated_at: meta.updated_at };
  }

  // Fall back to latest if a metadata write was interrupted.
  const latest = await readLatest(env, keys);
  if (!latest) return { ok: true, has_update: false, updated_at: null };
  if (sinceMs !== null && Date.parse(latest.updated_at) <= sinceMs) {
    return { ok: true, has_update: false, updated_at: latest.updated_at };
  }
  return { ok: true, has_update: true, updated_at: latest.updated_at, payload: latest.payload };
}

const OURA_MAX_BODY_BYTES = 64 * 1024;
const OURA_COLLECTION_PREFIX = "/oura/v2/usercollection/";
const OURA_ENDPOINTS = new Set([
  "daily_readiness",
  "daily_sleep",
  "sleep",
  "daily_activity",
  "daily_stress",
  "heartrate",
  "personal_info"
]);

async function readOuraFormBody(request: Request): Promise<string> {
  const contentType = (request.headers.get("Content-Type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (contentType !== "application/x-www-form-urlencoded") {
    throw new HttpError(415, "Oura token requests must use application/x-www-form-urlencoded.");
  }
  const length = request.headers.get("Content-Length");
  if (length !== null && Number(length) > OURA_MAX_BODY_BYTES) {
    throw new HttpError(413, "Oura token request exceeds the 64 KB limit.");
  }

  let body = "";
  if (request.body) {
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > OURA_MAX_BODY_BYTES) {
          await reader.cancel();
          throw new HttpError(413, "Oura token request exceeds the 64 KB limit.");
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    try {
      body = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new HttpError(400, "Oura token request body must be valid UTF-8.");
    }
  }

  // An empty form is forwarded so Oura can return its own missing-parameter error.
  if (body.length > 0) {
    const grants = new URLSearchParams(body).getAll("grant_type");
    if (grants.length !== 1 || (grants[0] !== "authorization_code" && grants[0] !== "refresh_token")) {
      throw new HttpError(400, "Unsupported OAuth grant type.");
    }
  }
  return body;
}

async function forwardToOura(
  target: string,
  init: { method: "GET" | "POST"; headers: Record<string, string>; body?: string },
  cors: Record<string, string>
): Promise<Response> {
  try {
    // Tokens and health data pass through memory only; never store or log them.
    const upstream = await fetch(target, {
      method: init.method,
      headers: init.headers,
      ...(init.body !== undefined ? { body: init.body } : {}),
      redirect: "manual"
    });
    const text = await upstream.text();
    const headers: Record<string, string> = {
      ...cors,
      "Cache-Control": "no-store",
      "Content-Type": "application/json; charset=utf-8"
    };
    const retryAfter = upstream.headers.get("Retry-After");
    if (retryAfter !== null) {
      headers["Retry-After"] = retryAfter;
      if (cors["Access-Control-Allow-Origin"]) headers["Access-Control-Expose-Headers"] = "Retry-After";
    }

    if (upstream.status >= 300 && upstream.status < 400) {
      return new Response(JSON.stringify({ ok: false, error: "Oura returned an unexpected redirect." }), {
        status: 502,
        headers
      });
    }
    if (upstream.status === 204 || upstream.status === 205) {
      return new Response(null, { status: upstream.status, headers });
    }

    let validJson = false;
    try {
      JSON.parse(text);
      validJson = true;
    } catch {
      // Preserve Oura's status while ensuring the client receives JSON.
    }
    return new Response(
      validJson ? text : JSON.stringify({ ok: false, error: "Oura returned a non-JSON response." }),
      { status: upstream.status, headers }
    );
  } catch {
    return new Response(JSON.stringify({ ok: false, error: "The relay could not reach Oura." }), {
      status: 502,
      headers: { ...cors, "Cache-Control": "no-store", "Content-Type": "application/json; charset=utf-8" }
    });
  }
}

const OURA_SECRET_KEY = "config:oura_client_secret";
const OURA_SETUP_HASH_KEY = "setup:oura_secret_hash";

/** Resolves the relay-held Oura client secret. The value is never logged or returned. */
async function ouraClientSecret(env: Env): Promise<string> {
  const fromEnv = env.OURA_CLIENT_SECRET?.trim() ?? "";
  if (fromEnv) return fromEnv;
  const fromKv = await env.HEALTH_SYNC_KV.get(OURA_SECRET_KEY);
  return typeof fromKv === "string" ? fromKv.trim() : "";
}

/**
 * Oura only supports confidential clients, so the relay adds the client secret
 * server-side. An empty probe body is forwarded unchanged.
 */
async function withOuraClientSecret(body: string, env: Env): Promise<string> {
  if (body.length === 0) return body;
  const params = new URLSearchParams(body);
  const configured = await ouraClientSecret(env);
  if (configured) {
    params.set("client_secret", configured);
    return params.toString();
  }
  if (!params.get("client_secret")) {
    throw new HttpError(503, "Oura client secret is not configured on the relay yet.");
  }
  return body;
}

async function sha256Hex(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}

/** True only while the stored single-use setup hash matches the presented token. */
async function validSetupToken(token: string, env: Env): Promise<boolean> {
  if (!/^[a-f0-9]{64}$/.test(token)) return false;
  const stored = await env.HEALTH_SYNC_KV.get(OURA_SETUP_HASH_KEY);
  if (typeof stored !== "string") return false;
  const expected = stored.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(expected)) return false;
  return constantTimeEqual(await sha256Hex(token), expected);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function setupPage(title: string, content: string, status: number): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 24px 16px;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #eef2f7;
    background: radial-gradient(1200px 600px at 20% -10%, #1d2b4f 0%, transparent 60%), radial-gradient(900px 500px at 110% 110%, #123b3a 0%, transparent 60%), #070a12; }
  main { width: 100%; max-width: 420px; padding: 28px 22px; border-radius: 22px;
    background: rgba(255, 255, 255, 0.06); border: 1px solid rgba(255, 255, 255, 0.12);
    box-shadow: 0 20px 60px rgba(0, 0, 0, 0.45); backdrop-filter: blur(18px); -webkit-backdrop-filter: blur(18px); }
  h1 { margin: 0 0 18px; font-size: 1.25rem; line-height: 1.35; }
  p { margin: 14px 0 0; font-size: 0.92rem; line-height: 1.5; color: #b8c2d1; }
  label { display: block; margin-bottom: 8px; font-size: 0.9rem; color: #cfd7e3; }
  input[type="password"] { width: 100%; padding: 14px; font-size: 16px; border-radius: 12px; color: #fff;
    background: rgba(0, 0, 0, 0.35); border: 1px solid rgba(255, 255, 255, 0.18); outline: none; }
  input[type="password"]:focus { border-color: #5eead4; }
  button { width: 100%; margin-top: 16px; padding: 14px; font-size: 1rem; font-weight: 600; border: 0; border-radius: 12px;
    color: #04121a; background: linear-gradient(135deg, #5eead4, #60a5fa); }
</style>
</head>
<body>
<main>
${content}
</main>
</body>
</html>
`;
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Frame-Options": "DENY",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'"
    }
  });
}

function setupExpiredPage(): Response {
  return setupPage(
    "Fitness AI — Setup Link Unavailable",
    `<h1>This setup link has expired or has already been used.</h1>`,
    410
  );
}

function setupFormPage(token: string, message = ""): Response {
  return setupPage(
    "Fitness AI — Oura Client Secret Setup",
    `<h1>Fitness AI — Oura Client Secret Setup</h1>
${message ? `<p>${escapeHtml(message)}</p>` : ""}
<form method="post" action="/oura/setup" autocomplete="off">
<label for="client_secret">Oura Client Secret</label>
<input id="client_secret" type="password" name="client_secret" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" required placeholder="Paste your Oura Client Secret">
<input type="hidden" name="token" value="${escapeHtml(token)}">
<button type="submit">Save Secret</button>
</form>
<p>Saved securely on your private Cloudflare relay and never shown again. This one-time link stops working immediately after you save.</p>`,
    message ? 400 : 200
  );
}

async function readSetupForm(request: Request): Promise<URLSearchParams | null> {
  const contentType = (request.headers.get("Content-Type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (contentType !== "application/x-www-form-urlencoded") return null;
  const length = request.headers.get("Content-Length");
  if (length !== null && Number(length) > 4096) return null;
  if (!request.body) return new URLSearchParams();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 4096) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new URLSearchParams(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return null;
  }
}

async function handleOuraSetup(request: Request, url: URL, env: Env): Promise<Response> {
  if (request.method === "GET") {
    const token = url.searchParams.get("token") ?? "";
    if (!(await validSetupToken(token, env))) return setupExpiredPage();
    return setupFormPage(token);
  }
  if (request.method !== "POST") {
    const response = setupPage("Fitness AI — Setup", `<h1>Method not allowed.</h1>`, 405);
    response.headers.set("Allow", "GET, POST");
    return response;
  }

  const form = await readSetupForm(request);
  const token = form?.get("token") ?? "";
  if (!form || !(await validSetupToken(token, env))) return setupExpiredPage();

  const secret = (form.get("client_secret") ?? "").trim();
  if (secret.length < 8 || secret.length > 512 || /[\s\u0000-\u001f\u007f-\u009f]/.test(secret)) {
    // A typo must not burn the one-time link; show the form again.
    return setupFormPage(
      token,
      "That doesn't look like an Oura Client Secret. Go back and paste the exact Oura Client Secret."
    );
  }

  await env.HEALTH_SYNC_KV.put(OURA_SECRET_KEY, secret);
  await env.HEALTH_SYNC_KV.delete(OURA_SETUP_HASH_KEY);
  return setupPage(
    "Fitness AI — Oura Client Secret Saved",
    `<h1>Saved!</h1>
<p>Your Oura Client Secret is now stored on your Cloudflare relay, and this one-time link has been disabled. Go back to Fitness AI and tap Connect Oura Ring.</p>`,
    200
  );
}

async function handle(request: Request, env: Env): Promise<Response> {
  const cors = corsHeaders(request, env);
  const json = (body: unknown, status = 200, extra: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { ...cors, "Content-Type": "application/json; charset=utf-8", ...extra }
    });

  try {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");

    if (request.method === "OPTIONS") {
      if (origin && !cors["Access-Control-Allow-Origin"]) {
        return json({ ok: false, error: "Origin not allowed." }, 403);
      }
      return new Response(null, { status: 204, headers: cors });
    }

    const path = url.pathname;

    // The setup form is a top-level page on the relay's own origin, so it is
    // handled before the app-origin CORS check.
    if (path === "/oura/setup") return await handleOuraSetup(request, url, env);

    if (path === "/oura" || path.startsWith("/oura/")) {
      if (origin && !cors["Access-Control-Allow-Origin"]) {
        return json({ ok: false, error: "Origin not allowed." }, 403);
      }

      if (path === "/oura/token") {
        if (request.method !== "POST") {
          return json({ ok: false, error: "Method not allowed." }, 405, { Allow: "POST, OPTIONS" });
        }
        const body = await withOuraClientSecret(await readOuraFormBody(request), env);
        return await forwardToOura(
          "https://api.ouraring.com/oauth/token",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/x-www-form-urlencoded",
              Accept: "application/json"
            },
            body
          },
          cors
        );
      }

      if (path.startsWith(OURA_COLLECTION_PREFIX)) {
        const endpoint = path.slice(OURA_COLLECTION_PREFIX.length);
        if (!OURA_ENDPOINTS.has(endpoint)) return json({ ok: false, error: "Not found." }, 404);
        if (request.method !== "GET") {
          return json({ ok: false, error: "Method not allowed." }, 405, { Allow: "GET, OPTIONS" });
        }
        const authorization = request.headers.get("Authorization") ?? "";
        if (!/^Bearer[ ]+\S+$/i.test(authorization)) {
          throw new HttpError(401, "Missing or invalid Oura access token.");
        }
        const target = new URL("https://api.ouraring.com/v2/usercollection/" + endpoint);
        target.search = url.searchParams.toString();
        return await forwardToOura(
          target.toString(),
          { method: "GET", headers: { Authorization: authorization, Accept: "application/json" } },
          cors
        );
      }

      return json({ ok: false, error: "Not found." }, 404);
    }
    if (path === "/register" || path === "/register/") {
      if (request.method !== "POST") {
        if (!registrationOriginAllowed(origin, env)) return json({ ok: false, error: "Origin not allowed." }, 403);
        return json({ ok: false, error: "Method not allowed." }, 405, { Allow: "POST, OPTIONS" });
      }
      return json(await handleRegister(request, env));
    }

    if (path === "/health") {
      if (request.method !== "GET") return json({ ok: false, error: "Method not allowed." }, 405, { Allow: "GET, OPTIONS" });
      return json({ ok: true, service: "fitness-ai-health-relay" });
    }

    if (path !== "/" && path !== "/sync" && path !== "/sync/") {
      return json({ ok: false, error: "Not found." }, 404);
    }

    const keys = await authenticate(request, env);

    if (request.method === "POST") return json(await storeExport(request, env, keys));
    if (request.method === "GET") return json(await getExport(url, env, keys));
    if (request.method === "DELETE" && path !== "/") {
      await serialized(async () => {
        await env.HEALTH_SYNC_KV.delete(keys.latest);
        await env.HEALTH_SYNC_KV.delete(keys.meta);
      });
      return json({ ok: true, cleared: true });
    }
    return json(
      { ok: false, error: "Method not allowed." },
      405,
      { Allow: path === "/" ? "GET, POST, OPTIONS" : "GET, POST, DELETE, OPTIONS" }
    );
  } catch (error) {
    if (error instanceof HttpError) {
      return json(
        { ok: false, error: error.message },
        error.status,
        error.status === 401 ? { "WWW-Authenticate": "Bearer" } : {}
      );
    }
    // Do not log or return health data or authorization details.
    return json({ ok: false, error: "The health relay could not complete the request." }, 500);
  }
}

export default { fetch: handle };
