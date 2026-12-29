interface KVNamespaceBinding {
  get(key: string, type: "json"): Promise<unknown>;
  put(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface Env {
  HEALTH_SYNC_KV: KVNamespaceBinding;
  SYNC_TOKEN?: string;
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

async function authenticate(request: Request, env: Env): Promise<void> {
  if (!env.SYNC_TOKEN) {
    throw new HttpError(503, "The relay sync token is not configured.");
  }
  const header = request.headers.get("Authorization") ?? "";
  const match = /^Bearer[ ]+(\S+)$/i.exec(header);
  if (!match?.[1]) throw new HttpError(401, "Missing or invalid sync token.");

  const [provided, expected] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(match[1])),
    crypto.subtle.digest("SHA-256", encoder.encode(env.SYNC_TOKEN))
  ]);
  const a = new Uint8Array(provided);
  const b = new Uint8Array(expected);
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= (a[i] ?? 0) ^ (b[i] ?? 0);
  if (difference !== 0) throw new HttpError(401, "Missing or invalid sync token.");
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

async function readLatest(env: Env): Promise<StoredExport | null> {
  return (await env.HEALTH_SYNC_KV.get("latest", "json")) as StoredExport | null;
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

async function storeExport(request: Request, env: Env): Promise<JsonObject> {
  const incoming = validatePayload(await readJsonBody(request));
  const metricsCount = incoming.metrics.reduce<number>(
    (count, group) => count + (isObject(group) && Array.isArray(group.data) ? group.data.length : 0),
    0
  );

  return serialized(async () => {
    const previous = await readLatest(env);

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

    await env.HEALTH_SYNC_KV.put("latest", serializedValue);
    await env.HEALTH_SYNC_KV.put("meta", JSON.stringify({ updated_at: updatedAt }));
    return {
      ok: true,
      updated_at: updatedAt,
      metrics_count: metricsCount,
      workouts_count: incoming.workouts.length
    };
  });
}

async function getExport(url: URL, env: Env): Promise<JsonObject> {
  const since = url.searchParams.get("since");
  let sinceMs: number | null = null;
  if (since !== null && since !== "") {
    sinceMs = Date.parse(since);
    if (Number.isNaN(sinceMs)) throw new HttpError(400, "The since parameter must be an ISO timestamp.");
  }

  const meta = (await env.HEALTH_SYNC_KV.get("meta", "json")) as { updated_at: string } | null;
  if (meta && sinceMs !== null && Date.parse(meta.updated_at) <= sinceMs) {
    return { ok: true, has_update: false, updated_at: meta.updated_at };
  }

  // Fall back to latest if a metadata write was interrupted.
  const latest = await readLatest(env);
  if (!latest) return { ok: true, has_update: false, updated_at: null };
  if (sinceMs !== null && Date.parse(latest.updated_at) <= sinceMs) {
    return { ok: true, has_update: false, updated_at: latest.updated_at };
  }
  return { ok: true, has_update: true, updated_at: latest.updated_at, payload: latest.payload };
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
    if (path === "/health") {
      if (request.method !== "GET") return json({ ok: false, error: "Method not allowed." }, 405, { Allow: "GET, OPTIONS" });
      return json({ ok: true, service: "fitness-ai-health-relay" });
    }

    if (path !== "/" && path !== "/sync" && path !== "/sync/") {
      return json({ ok: false, error: "Not found." }, 404);
    }

    await authenticate(request, env);

    if (request.method === "POST") return json(await storeExport(request, env));
    if (request.method === "GET") return json(await getExport(url, env));
    if (request.method === "DELETE" && path !== "/") {
      await serialized(async () => {
        await env.HEALTH_SYNC_KV.delete("latest");
        await env.HEALTH_SYNC_KV.delete("meta");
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
