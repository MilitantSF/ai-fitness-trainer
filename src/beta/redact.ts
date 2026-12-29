import type { FitnessDb } from "../db/client.ts";
import { redactSecretsFromText } from "../debug-log/logger.ts";
import { getStoredSecretValuesForRedaction } from "../secrets/store.ts";

/** Keys whose values are always secrets, whatever they look like. */
const SECRET_KEY_RE =
  /^(?:.*[_-])?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|sync[_-]?token|relay[_-]?token|token|secret|password|authorization|code[_-]?verifier|bearer)$/i;

const EXTRA_PATTERNS: readonly RegExp[] = [
  /([?&#](?:access_token|refresh_token|token|api_key|apikey|code|client_secret)=)[^&\s"']+/gi,
  /("(?:access_token|refresh_token|id_token|client_secret|code_verifier)"\s*:\s*")[^"]+/gi
];

export function redactBetaText(text: string, secretValues: readonly string[]): string {
  let out = redactSecretsFromText(text, secretValues);
  for (const pattern of EXTRA_PATTERNS) {
    out = out.replace(pattern, (_m, prefix: string) => prefix + "[REDACTED]");
  }
  return out;
}

/** Deep-copies a value, redacting secret-looking keys and every string. */
export function redactBetaValue(value: unknown, secretValues: readonly string[], depth = 0): unknown {
  if (depth > 24) return "[TRUNCATED]";
  if (typeof value === "string") return redactBetaText(value, secretValues);
  if (value === null || typeof value !== "object") return value;
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value) || value instanceof CryptoKey) return "[BINARY]";
  if (Array.isArray(value)) return value.map((v) => redactBetaValue(v, secretValues, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_KEY_RE.test(key) && typeof v === "string" && v.length > 0) {
      out[key] = "[REDACTED]";
    } else {
      out[key] = redactBetaValue(v, secretValues, depth + 1);
    }
  }
  return out;
}

export async function loadRedactionSecrets(db: FitnessDb): Promise<string[]> {
  try {
    return await getStoredSecretValuesForRedaction(db);
  } catch {
    return [];
  }
}

/** Final pass over a serialized bundle: exact stored secrets and token patterns. */
export function redactSerialized(json: string, secretValues: readonly string[]): string {
  return redactBetaText(json, secretValues);
}

export function newId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 12);
}

/** Deletes the oldest records (by created_at) beyond the cap. */
export async function pruneOldest<S extends "grok_workout_captures" | "beta_session_events" | "beta_export_bundles">(
  db: FitnessDb,
  store: S,
  cap: number
): Promise<number> {
  const all = (await db.getAll(store)) as Array<{ id: string; created_at: string }>;
  if (all.length <= cap) return 0;
  all.sort((a, b) => a.created_at.localeCompare(b.created_at));
  const excess = all.slice(0, all.length - cap);
  for (const rec of excess) await db.delete(store, rec.id);
  return excess.length;
}
