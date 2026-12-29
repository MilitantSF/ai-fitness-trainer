import { FitnessDb } from "../db/client.ts";
import { formatIsoWithOffset } from "../db/dates.ts";

export type AppMode = "fixture" | "live";
export type OuraConnectionStatus = "disconnected" | "connected" | "needs_reauth" | "permission_error" | "cors_blocked";

export interface HaeLastImportSummary {
  imported_at: string;
  filename: string;
  metrics_added: number;
  metrics_skipped: number;
  workouts_added: number;
  workouts_skipped: number;
  latest_measured_at: string | null;
}

export interface IntegrationSettings {
  oura_client_id: string;
  oura_status: OuraConnectionStatus;
  oura_last_sync_at: string | null;
  oura_last_error: string | null;
  hae_last_import: HaeLastImportSummary | null;
  hae_relay_url?: string;
  hae_last_synced_at?: string | null;
  hae_last_sync_status?: string | null;
  hae_last_checked_at?: string | null;
  app_mode: AppMode;
  zdr_confirmed: boolean | null;
  zdr_last_checked_at: string | null;
  zdr_warning_dismissed: boolean;
  grok_model: string | null;
  xai_last_test_at: string | null;
  xai_last_error: string | null;
}

const KEY_PREFIX = "__setting__:";

export async function getAppSetting<T>(db: FitnessDb, key: string, fallback: T): Promise<T> {
  const rec = await db.get("onboarding_responses", KEY_PREFIX + key);
  if (!rec || rec.answer === undefined) return fallback;
  return rec.answer as T;
}

export async function setAppSetting<T>(db: FitnessDb, key: string, value: T): Promise<void> {
  await db.put("onboarding_responses", {
    question_key: KEY_PREFIX + key,
    answer: value,
    answered_at: formatIsoWithOffset()
  });
}

export async function loadIntegrationSettings(db: FitnessDb): Promise<IntegrationSettings> {
  const [
    oura_client_id,
    oura_status,
    oura_last_sync_at,
    oura_last_error,
    hae_last_import,
    app_mode,
    zdr_confirmed,
    zdr_last_checked_at,
    zdr_warning_dismissed,
    grok_model,
    xai_last_test_at,
    xai_last_error,
    hae_relay_url,
    hae_last_synced_at,
    hae_last_sync_status,
    hae_last_checked_at
  ] = await Promise.all([
    getAppSetting<string>(db, "oura_client_id", ""),
    getAppSetting<OuraConnectionStatus>(db, "oura_status", "disconnected"),
    getAppSetting<string | null>(db, "oura_last_sync_at", null),
    getAppSetting<string | null>(db, "oura_last_error", null),
    getAppSetting<HaeLastImportSummary | null>(db, "hae_last_import", null),
    getAppSetting<AppMode>(db, "app_mode", "fixture"),
    getAppSetting<boolean | null>(db, "zdr_confirmed", null),
    getAppSetting<string | null>(db, "zdr_last_checked_at", null),
    getAppSetting<boolean>(db, "zdr_warning_dismissed", false),
    getAppSetting<string | null>(db, "grok_model", null),
    getAppSetting<string | null>(db, "xai_last_test_at", null),
    getAppSetting<string | null>(db, "xai_last_error", null),
    getAppSetting<string>(db, "hae_relay_url", ""),
    getAppSetting<string | null>(db, "hae_last_synced_at", null),
    getAppSetting<string | null>(db, "hae_last_sync_status", null),
    getAppSetting<string | null>(db, "hae_last_checked_at", null)
  ]);

  return {
    oura_client_id,
    oura_status,
    oura_last_sync_at,
    oura_last_error,
    hae_last_import,
    app_mode,
    zdr_confirmed,
    zdr_last_checked_at,
    zdr_warning_dismissed,
    grok_model,
    xai_last_test_at,
    xai_last_error,
    hae_relay_url: typeof hae_relay_url === "string" ? hae_relay_url : "",
    hae_last_synced_at: typeof hae_last_synced_at === "string" ? hae_last_synced_at : null,
    hae_last_sync_status: typeof hae_last_sync_status === "string" ? hae_last_sync_status : null,
    hae_last_checked_at: typeof hae_last_checked_at === "string" ? hae_last_checked_at : null
  };
}
