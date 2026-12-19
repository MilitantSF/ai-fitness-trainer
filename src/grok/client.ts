import { FitnessDb } from "../db/client.ts";
import { formatIsoWithOffset } from "../db/dates.ts";
import { appendDebugLog } from "../debug-log/logger.ts";
import { getAppSetting, setAppSetting } from "../data/settingsStore.ts";
import { getSecret } from "../secrets/store.ts";
import {
  DEFAULT_GROK_MODEL,
  GROK_ENDPOINT,
  WORKOUT_V2_RESPONSE_SCHEMA
} from "./config.ts";
import type { GrokRequestPayload } from "./requestBuilder.ts";

export type GrokErrorClass =
  | "transport_timeout"
  | "transport_conn"
  | "http_429"
  | "http_5xx"
  | "http_auth"
  | "http_request"
  | "incomplete"
  | "parse";

export interface GrokCallResult {
  ok: boolean;
  parsed: unknown | null;
  rawText: string | null;
  httpStatus: number | null;
  latencyMs: number;
  zdrHeader: string | null;
  zdrConfirmed: boolean;
  model: string;
  tokens: Record<string, number> | null;
  errorClass: GrokErrorClass | null;
  errorMessage: string | null;
}

export interface XaiConnectionTestResult {
  ok: boolean;
  httpStatus: number | null;
  latencyMs: number;
  zdrHeader: string | null;
  zdrConfirmed: boolean;
  message: string;
  errorClass: GrokErrorClass | null;
}

/**
 * Extracts text from xAI Responses API output:
 * output item type === "message" -> content item type === "output_text" -> .text (§3.8).
 */
export function extractResponsesOutputText(body: unknown): {
  text: string | null;
  tokens: Record<string, number> | null;
} {
  if (!body || typeof body !== "object") return { text: null, tokens: null };
  const obj = body as {
    output?: Array<{
      type?: string;
      content?: Array<{ type?: string; text?: string }>;
    }>;
    output_text?: string;
    usage?: Record<string, number>;
  };

  const tokens = obj.usage && typeof obj.usage === "object" ? obj.usage : null;

  if (Array.isArray(obj.output)) {
    for (const item of obj.output) {
      if (item?.type === "message" && Array.isArray(item.content)) {
        for (const c of item.content) {
          if (c?.type === "output_text" && typeof c.text === "string" && c.text.trim().length > 0) {
            return { text: c.text, tokens };
          }
        }
      }
    }
  }

  if (typeof obj.output_text === "string" && obj.output_text.trim().length > 0) {
    return { text: obj.output_text, tokens };
  }

  return { text: null, tokens };
}

function classifyHttpStatus(status: number): GrokErrorClass {
  if (status === 401 || status === 403) return "http_auth";
  if (status === 429) return "http_429";
  if (status >= 500) return "http_5xx";
  return "http_request";
}

export async function getConfiguredGrokModel(db: FitnessDb): Promise<string> {
  const custom = await getAppSetting<string | null>(db, "grok_model", null);
  return custom && custom.trim().length > 0 ? custom.trim() : DEFAULT_GROK_MODEL;
}

/**
 * Calls POST https://api.x.ai/v1/responses directly from the phone (§3.8, §3.11):
 * - store: false (never sends previous_response_id)
 * - strict JSON schema workout_v2
 * - checks x-zero-data-retention response header
 * - logs raw redacted response to debug_log (never logs request headers or API key)
 */
export async function callGrokResponsesApi(
  db: FitnessDb,
  instructions: string,
  requestPayload: GrokRequestPayload,
  options?: {
    timeoutSec?: number;
    fetchImpl?: typeof fetch;
    now?: Date;
    modelOverride?: string;
  }
): Promise<GrokCallResult> {
  const keySecret = await getSecret(db, "xai_api_key");
  const model = options?.modelOverride ?? (await getConfiguredGrokModel(db));

  if (!keySecret?.value) {
    return {
      ok: false,
      parsed: null,
      rawText: null,
      httpStatus: null,
      latencyMs: 0,
      zdrHeader: null,
      zdrConfirmed: false,
      model,
      tokens: null,
      errorClass: "http_auth",
      errorMessage: "No xAI API key stored on this device."
    };
  }

  const fetchFn = options?.fetchImpl ?? globalThis.fetch;
  const now = options?.now ?? new Date();
  const timeoutMs = Math.max(5, options?.timeoutSec ?? 120) * 1000;

  const requestBody = {
    model,
    store: false,
    temperature: 0.3,
    instructions,
    input: JSON.stringify(requestPayload),
    text: {
      format: {
        type: "json_schema",
        name: "workout_v2",
        schema: WORKOUT_V2_RESPONSE_SCHEMA,
        strict: true
      }
    },
    max_output_tokens: 8000
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = Date.now();

  try {
    const resp = await fetchFn(GROK_ENDPOINT, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${keySecret.value}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(requestBody),
      signal: controller.signal
    });
    clearTimeout(timer);

    const latencyMs = Date.now() - started;
    const rawBody = await resp.text();
    const zdrHeader = resp.headers.get("x-zero-data-retention");
    const zdrConfirmed = (zdrHeader ?? "").toLowerCase() === "true";

    await appendDebugLog(
      db,
      {
        service: "xai",
        endpoint: "/v1/responses",
        http_status: resp.status,
        latency_ms: latencyMs,
        zdr_header: zdrHeader,
        raw_response: rawBody.slice(0, 12000)
      },
      now
    );

    await setAppSetting(db, "zdr_confirmed", zdrConfirmed);
    await setAppSetting(db, "zdr_last_checked_at", formatIsoWithOffset(now));

    if (!resp.ok) {
      const errorClass = classifyHttpStatus(resp.status);
      const errorMessage =
        errorClass === "http_auth"
          ? "API key problem (HTTP " + resp.status + "). Check your xAI API key in Settings."
          : errorClass === "http_request"
            ? "Config error (HTTP " + resp.status + ")."
            : "xAI API returned HTTP " + resp.status + ".";
      if (errorClass === "http_auth") {
        await setAppSetting(db, "xai_last_error", errorMessage);
      }
      return {
        ok: false,
        parsed: null,
        rawText: rawBody,
        httpStatus: resp.status,
        latencyMs,
        zdrHeader,
        zdrConfirmed,
        model,
        tokens: null,
        errorClass,
        errorMessage
      };
    }

    let envelope: unknown;
    try {
      envelope = JSON.parse(rawBody);
    } catch {
      return {
        ok: false,
        parsed: null,
        rawText: rawBody,
        httpStatus: resp.status,
        latencyMs,
        zdrHeader,
        zdrConfirmed,
        model,
        tokens: null,
        errorClass: "parse",
        errorMessage: "Responses API envelope was not valid JSON."
      };
    }

    const { text, tokens } = extractResponsesOutputText(envelope);
    if (!text) {
      return {
        ok: false,
        parsed: null,
        rawText: rawBody,
        httpStatus: resp.status,
        latencyMs,
        zdrHeader,
        zdrConfirmed,
        model,
        tokens,
        errorClass: "incomplete",
        errorMessage: "Responses API returned no output_text message."
      };
    }

    try {
      const parsed = JSON.parse(text);
      await setAppSetting(db, "xai_last_error", null);
      return {
        ok: true,
        parsed,
        rawText: text,
        httpStatus: resp.status,
        latencyMs,
        zdrHeader,
        zdrConfirmed,
        model,
        tokens,
        errorClass: null,
        errorMessage: null
      };
    } catch {
      return {
        ok: false,
        parsed: null,
        rawText: text,
        httpStatus: resp.status,
        latencyMs,
        zdrHeader,
        zdrConfirmed,
        model,
        tokens,
        errorClass: "parse",
        errorMessage: "Model output_text was not valid JSON."
      };
    }
  } catch (err) {
    clearTimeout(timer);
    const latencyMs = Date.now() - started;
    const isTimeout = err instanceof DOMException && err.name === "AbortError";
    const errorClass: GrokErrorClass = isTimeout ? "transport_timeout" : "transport_conn";
    const errorMessage = isTimeout
      ? `Request timed out after ${options?.timeoutSec ?? 120}s.`
      : err instanceof Error
        ? err.message
        : "Network or CORS error calling xAI.";

    await appendDebugLog(
      db,
      {
        service: "xai",
        endpoint: "/v1/responses",
        http_status: null,
        latency_ms: latencyMs,
        zdr_header: null,
        raw_response: JSON.stringify({ error_class: errorClass, message: errorMessage })
      },
      now
    );

    return {
      ok: false,
      parsed: null,
      rawText: null,
      httpStatus: null,
      latencyMs,
      zdrHeader: null,
      zdrConfirmed: false,
      model,
      tokens: null,
      errorClass,
      errorMessage
    };
  }
}

/**
 * One-tap live verification call (§1.2, §1.3):
 * Runs a lightweight Responses API call with store: false, verifies x-zero-data-retention,
 * returns "API key problem" on 401/403, and switches app_mode from "fixture" -> "live" on success.
 */
export async function testXaiConnection(
  db: FitnessDb,
  options?: { fetchImpl?: typeof fetch; now?: Date; modelOverride?: string }
): Promise<XaiConnectionTestResult> {
  const keySecret = await getSecret(db, "xai_api_key");
  const model = options?.modelOverride ?? (await getConfiguredGrokModel(db));
  const now = options?.now ?? new Date();

  if (!keySecret?.value) {
    return {
      ok: false,
      httpStatus: null,
      latencyMs: 0,
      zdrHeader: null,
      zdrConfirmed: false,
      message: "Save your xAI API key first before testing the connection.",
      errorClass: "http_auth"
    };
  }

  const fetchFn = options?.fetchImpl ?? globalThis.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  const started = Date.now();

  try {
    const resp = await fetchFn(GROK_ENDPOINT, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${keySecret.value}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model,
        store: false,
        temperature: 0,
        instructions: 'Reply only with {"ok":true}',
        input: "ping",
        max_output_tokens: 32
      }),
      signal: controller.signal
    });
    clearTimeout(timer);

    const latencyMs = Date.now() - started;
    const rawBody = await resp.text();
    const zdrHeader = resp.headers.get("x-zero-data-retention");
    const zdrConfirmed = (zdrHeader ?? "").toLowerCase() === "true";

    await appendDebugLog(
      db,
      {
        service: "xai",
        endpoint: "/v1/responses (connection-test)",
        http_status: resp.status,
        latency_ms: latencyMs,
        zdr_header: zdrHeader,
        raw_response: rawBody.slice(0, 2000)
      },
      now
    );

    await setAppSetting(db, "xai_last_test_at", formatIsoWithOffset(now));
    await setAppSetting(db, "zdr_confirmed", zdrConfirmed);
    await setAppSetting(db, "zdr_last_checked_at", formatIsoWithOffset(now));

    if (!resp.ok) {
      const errorClass = classifyHttpStatus(resp.status);
      const message =
        errorClass === "http_auth"
          ? "API key problem — xAI rejected the key (HTTP " + resp.status + ")."
          : "xAI connection test failed (HTTP " + resp.status + ").";
      await setAppSetting(db, "xai_last_error", message);
      return {
        ok: false,
        httpStatus: resp.status,
        latencyMs,
        zdrHeader,
        zdrConfirmed,
        message,
        errorClass
      };
    }

    await setAppSetting(db, "app_mode", "live");
    await setAppSetting(db, "xai_last_error", null);
    await setAppSetting(db, "zdr_warning_dismissed", false);

    return {
      ok: true,
      httpStatus: resp.status,
      latencyMs,
      zdrHeader,
      zdrConfirmed,
      message: zdrConfirmed
        ? `Connected to xAI (${latencyMs}ms). Zero Data Retention confirmed. Switched to Live mode.`
        : `Connected to xAI (${latencyMs}ms). Switched to Live mode (ZDR header not confirmed).`,
      errorClass: null
    };
  } catch (err) {
    clearTimeout(timer);
    const latencyMs = Date.now() - started;
    const isTimeout = err instanceof DOMException && err.name === "AbortError";
    const errorClass: GrokErrorClass = isTimeout ? "transport_timeout" : "transport_conn";
    const message = isTimeout
      ? "xAI connection test timed out."
      : err instanceof Error
        ? err.message
        : "Network error reaching xAI.";

    await setAppSetting(db, "xai_last_error", message);
    return {
      ok: false,
      httpStatus: null,
      latencyMs,
      zdrHeader: null,
      zdrConfirmed: false,
      message,
      errorClass
    };
  }
}
