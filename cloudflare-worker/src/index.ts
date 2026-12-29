interface KVNamespaceBinding {
  get(key: string, type: "json"): Promise<unknown>;
  put(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface Env {
  HEALTH_SYNC_KV: KVNamespaceBinding;
  SYNC_TOKEN?: string;
  SYNC_TOKENS?: string;
  ALLOWED_ORIGIN?: string;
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
  if (tokens.length === 0) {
    throw new HttpError(503, "The relay sync token is not configured.");
  }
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
  if (!authenticated) throw new HttpError(401, "Missing or invalid sync token.");

  // The storage namespace is derived only from the authenticated token's SHA-256 hash.
  const hex = Array.from(a.slice(0, 16), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return { latest: "u:" + hex + ":latest", meta: "u:" + hex + ":meta" };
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

  const workouts = new Map<string, unknown>();
  const addWorkouts = (list: unknown[], isNew: boolean) => {
    for (const workout of list) {
      if (!isNew && isObject(workout)) {
        const ms = parseHealthDate(workout.end ?? workout.start);
        if (!Number.isNaN(ms) && ms < cutoff) continue;
      }
      const key =
        isObject(workout) && typeof workout.start === "string"
          ? JSON.stringify([workout.name ?? workout.type ?? "Workout", workout.start, workout.end ?? workout.start])
          : JSON.stringify(workout);
      workouts.set(key, workout);
    }
  };
  if (!(previousAge > RETENTION_MS)) addWorkouts(old.workouts, false);
  addWorkouts(incoming.workouts, true);

  const metrics: unknown[] = [];
  for (const group of groups.values()) {
    if (group.entries.size > 0) {
      metrics.push({ ...group.base, data: Array.from(group.entries.values()) });
    }
  }
  metrics.push(...otherMetrics);
  return { data: { metrics, workouts: Array.from(workouts.values()) } };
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

async function storeExport(request: Request, env: Env, keys: UserKeys): Promise<JsonObject> {
  const incoming = validatePayload(await readJsonBody(request));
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
    if (previous) {
      const prior = extract(previous.payload);
      if (prior.metrics.length > 0 || prior.workouts.length > 0) {
        payload = mergeExports(previous.payload, previous.updated_at, incoming, Date.now());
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

    if (path === "/oura" || path.startsWith("/oura/")) {
      if (origin && !cors["Access-Control-Allow-Origin"]) {
        return json({ ok: false, error: "Origin not allowed." }, 403);
      }

      if (path === "/oura/token") {
        if (request.method !== "POST") {
          return json({ ok: false, error: "Method not allowed." }, 405, { Allow: "POST, OPTIONS" });
        }
        const body = await readOuraFormBody(request);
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
