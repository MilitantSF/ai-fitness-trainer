import { FitnessDb } from "../db/client.ts";
import { formatIsoWithOffset } from "../db/dates.ts";
import type { DebugLogRecord } from "../db/schema.ts";
import { getStoredSecretValuesForRedaction } from "../secrets/store.ts";

export const DEBUG_LOG_RETENTION_DAYS = 30;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface DebugLogWriteInput {
  service: string;
  endpoint: string;
  http_status: number | null;
  latency_ms: number | null;
  zdr_header: string | null;
  raw_response: string;
  timestamp?: string;
}

const REDACTION_PATTERNS: readonly RegExp[] = [
  /(Authorization\s*[:=]\s*)(?:Bearer\s+)?[^\s",;}\]]+/gi,
  /(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
  /(["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|x-api-key|sync[_-]?token|hae[_-]?relay[_-]?token)["']?\s*[:=]\s*["']?)[^\s"',;}\]]+/gi,
  /\bxai-[A-Za-z0-9_-]{8,}\b/g,
  /\bsk-[A-Za-z0-9_-]{12,}\b/g
];

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Redacts Authorization/Bearer/API-key patterns and all stored on-device secret
 * values from a string so secrets never appear in the debug log (§1.2, §1.4).
 */
export function redactSecretsFromText(text: string, secretValues: readonly string[]): string {
  let out = text;

  // Replace exact stored secret values first (longest first to avoid partial leaks)
  const sortedSecrets = [...secretValues]
    .filter((v) => v.length >= 4)
    .sort((a, b) => b.length - a.length);

  for (const secret of sortedSecrets) {
    out = out.replace(new RegExp(escapeRegExp(secret), "g"), "[REDACTED]");
  }

  // Replace common header/token patterns
  for (const pattern of REDACTION_PATTERNS) {
    out = out.replace(pattern, (match, prefix?: string) => {
      if (typeof prefix === "string" && prefix.length > 0 && match.startsWith(prefix)) {
        return `${prefix}[REDACTED]`;
      }
      return "[REDACTED]";
    });
  }

  return out;
}

/**
 * Prunes debug_log entries strictly older than 30 days relative to `now` (§1.4).
 */
export async function pruneDebugLog(db: FitnessDb, now: Date = new Date()): Promise<number> {
  const cutoffMs = now.getTime() - DEBUG_LOG_RETENTION_DAYS * MS_PER_DAY;
  const entries = await db.getAll("debug_log");
  let pruned = 0;

  for (const entry of entries) {
    const entryMs = Date.parse(entry.timestamp);
    if (!Number.isNaN(entryMs) && entryMs < cutoffMs && entry.id !== undefined) {
      await db.delete("debug_log", entry.id);
      pruned += 1;
    }
  }

  return pruned;
}

/**
 * Appends a redacted API response entry to debug_log and automatically prunes
 * entries older than 30 days. Never accepts or logs request headers (§1.4).
 */
export async function appendDebugLog(
  db: FitnessDb,
  input: DebugLogWriteInput,
  now: Date = new Date()
): Promise<DebugLogRecord> {
  const secretValues = await getStoredSecretValuesForRedaction(db);
  const record: DebugLogRecord = {
    timestamp: input.timestamp ?? formatIsoWithOffset(now),
    service: input.service,
    endpoint: redactSecretsFromText(input.endpoint, secretValues),
    http_status: input.http_status,
    latency_ms: input.latency_ms,
    zdr_header: input.zdr_header,
    raw_response: redactSecretsFromText(input.raw_response, secretValues)
  };

  const id = await db.add("debug_log", record);
  record.id = Number(id);

  await pruneDebugLog(db, now);
  return record;
}

export async function listDebugLogs(db: FitnessDb): Promise<DebugLogRecord[]> {
  const entries = await db.getAll("debug_log");
  return entries.sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
}
