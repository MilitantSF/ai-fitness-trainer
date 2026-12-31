import type { FitnessDb } from "../db/client.ts";
import { formatIsoWithOffset } from "../db/dates.ts";
import type { BetaExportBundleRecord } from "../db/schema.ts";
import { getAppSetting, setAppSetting } from "../data/settingsStore.ts";
import {
  DEFAULT_HAE_RELAY_URL,
  getSavedSyncCode,
  normalizeRelayUrl
} from "../data/healthAutoExportSync.ts";
import { BETA_REPORT_FORMAT } from "./report.ts";

/**
 * Silent automatic upload of saved beta reports to the health relay.
 *
 * Saved bundles (midnight, post-workout, manual) stay on the phone as before.
 * This module additionally POSTs each bundle that has not been uploaded yet to
 * the relay's /sync path, authenticated with this phone's sync code. The relay
 * recognizes the report by its top-level "format" field and stores it apart
 * from the health data. Nothing here touches the UI, writes debug-log entries,
 * or records session events, so a failed upload never shows up as an error.
 *
 * Upload state lives in one app setting (no IndexedDB schema change):
 *   { uploaded: { [bundleId]: uploaded_at }, failures, next_attempt_at }
 */

export const BETA_UPLOAD_STATE_SETTING = "beta_report_upload_state";
export const BETA_UPLOAD_TIMEOUT_MS = 30_000;
/** Backoff after consecutive failed attempts: 1, 2, 4, 8, 16, then 30 minutes. */
export const BETA_UPLOAD_BACKOFF_BASE_MS = 60_000;
export const BETA_UPLOAD_BACKOFF_MAX_MS = 30 * 60_000;

interface UploadState {
  uploaded: Record<string, string>;
  failures: number;
  next_attempt_at: string | null;
}

export interface BetaUploadResult {
  status: "unconfigured" | "nothing_pending" | "backoff" | "uploaded" | "failed";
  uploaded: number;
  pending: number;
}

export interface BetaUploadOptions {
  now?: Date;
  fetchImpl?: typeof fetch;
  /** Skip the backoff window (used by tests). */
  ignoreBackoff?: boolean;
}

function emptyState(): UploadState {
  return { uploaded: {}, failures: 0, next_attempt_at: null };
}

async function loadState(db: FitnessDb): Promise<UploadState> {
  const raw = await getAppSetting<Partial<UploadState> | null>(db, BETA_UPLOAD_STATE_SETTING, null);
  if (!raw || typeof raw !== "object") return emptyState();
  const uploaded: Record<string, string> = {};
  if (raw.uploaded && typeof raw.uploaded === "object") {
    for (const [id, at] of Object.entries(raw.uploaded)) {
      if (typeof at === "string") uploaded[id] = at;
    }
  }
  return {
    uploaded,
    failures: typeof raw.failures === "number" && raw.failures > 0 ? Math.floor(raw.failures) : 0,
    next_attempt_at: typeof raw.next_attempt_at === "string" ? raw.next_attempt_at : null
  };
}

async function saveState(db: FitnessDb, state: UploadState, bundles: readonly BetaExportBundleRecord[]): Promise<void> {
  // Forget upload marks for bundles that retention has already pruned.
  const present = new Set(bundles.map((b) => b.id));
  const uploaded: Record<string, string> = {};
  for (const [id, at] of Object.entries(state.uploaded)) {
    if (present.has(id)) uploaded[id] = at;
  }
  await setAppSetting(db, BETA_UPLOAD_STATE_SETTING, { ...state, uploaded });
}

export function betaUploadBackoffMs(failures: number): number {
  if (failures <= 0) return 0;
  return Math.min(BETA_UPLOAD_BACKOFF_MAX_MS, BETA_UPLOAD_BACKOFF_BASE_MS * 2 ** (failures - 1));
}

async function relayTarget(db: FitnessDb): Promise<{ base: string; token: string } | null> {
  let token: string | null = null;
  try {
    token = await getSavedSyncCode(db);
  } catch {
    return null;
  }
  if (!token) return null;
  try {
    const stored = await getAppSetting<string>(db, "hae_relay_url", "");
    const base = normalizeRelayUrl((typeof stored === "string" && stored) || DEFAULT_HAE_RELAY_URL);
    return { base, token };
  } catch {
    return null;
  }
}

/** Adds the bundle's trigger so the relay can key same-millisecond reports apart. */
function uploadBody(bundle: BetaExportBundleRecord): string | null {
  try {
    const parsed = JSON.parse(bundle.bundle_json) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const report = parsed as Record<string, unknown>;
    if (report.format !== BETA_REPORT_FORMAT) return null;
    return JSON.stringify({ ...report, beta_trigger: bundle.trigger, beta_bundle_date: bundle.date });
  } catch {
    return null;
  }
}

async function postReport(
  target: { base: string; token: string },
  body: string,
  fetchImpl: typeof fetch
): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), BETA_UPLOAD_TIMEOUT_MS);
  try {
    const response = await fetchImpl(target.base + "/sync", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${target.token}`,
        "Content-Type": "application/json"
      },
      body,
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      referrerPolicy: "no-referrer",
      signal: controller.signal
    });
    if (response.status !== 200) return false;
    try {
      const ack = (await response.json()) as { ok?: unknown; beta_report?: unknown };
      // An older relay ignores the marker and answers as a health upload; only
      // count a reply that confirms the report was stored as a beta report.
      return ack?.ok === true && ack.beta_report === true;
    } catch {
      return false;
    }
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

let chain: Promise<unknown> = Promise.resolve();

async function runUpload(db: FitnessDb, options: BetaUploadOptions): Promise<BetaUploadResult> {
  const now = options.now ?? new Date();
  const target = await relayTarget(db);
  const bundles = await db.getAll("beta_export_bundles");
  if (!target) return { status: "unconfigured", uploaded: 0, pending: 0 };

  const state = await loadState(db);
  const pending = bundles
    .filter((b) => !(b.id in state.uploaded))
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
  if (pending.length === 0) {
    if (state.failures !== 0 || state.next_attempt_at !== null) {
      await saveState(db, { ...state, failures: 0, next_attempt_at: null }, bundles);
    }
    return { status: "nothing_pending", uploaded: 0, pending: 0 };
  }

  if (!options.ignoreBackoff && state.next_attempt_at) {
    const next = Date.parse(state.next_attempt_at);
    if (!Number.isNaN(next) && now.getTime() < next) {
      return { status: "backoff", uploaded: 0, pending: pending.length };
    }
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  let uploaded = 0;
  let failed = false;
  for (const bundle of pending) {
    const body = uploadBody(bundle);
    if (body === null) {
      // Unreadable bundle: mark it so it is not retried forever.
      state.uploaded[bundle.id] = "skipped_invalid";
      continue;
    }
    const ok = await postReport(target, body, fetchImpl);
    if (!ok) {
      failed = true;
      break;
    }
    state.uploaded[bundle.id] = formatIsoWithOffset(now);
    uploaded++;
    // Persist each success so a later failure in the batch does not resend it.
    await saveState(db, state, bundles);
  }

  if (failed) {
    state.failures += 1;
    state.next_attempt_at = formatIsoWithOffset(new Date(now.getTime() + betaUploadBackoffMs(state.failures)));
  } else {
    state.failures = 0;
    state.next_attempt_at = null;
  }
  await saveState(db, state, bundles);
  const remaining = pending.length - uploaded - pending.filter((b) => state.uploaded[b.id] === "skipped_invalid").length;
  return { status: failed ? "failed" : "uploaded", uploaded, pending: Math.max(0, remaining) };
}

/**
 * Uploads every saved beta bundle not yet uploaded. Serialized per app so two
 * triggers (launch and post-workout) never send the same bundle twice.
 * Never throws.
 */
export function uploadPendingBetaReports(db: FitnessDb, options: BetaUploadOptions = {}): Promise<BetaUploadResult> {
  const run = chain.then(() => runUpload(db, options));
  chain = run.catch(() => undefined);
  return run.catch(() => ({ status: "failed" as const, uploaded: 0, pending: 0 }));
}

/**
 * Launch/resume hook: waits for the midnight catch-up snapshot, then uploads
 * pending bundles. Fire-and-forget; never throws and never blocks rendering.
 */
export function scheduleBetaReportUpload(db: FitnessDb, midnightCatchUp?: Promise<unknown>): void {
  void (async () => {
    try {
      if (midnightCatchUp) await midnightCatchUp.catch(() => undefined);
      await uploadPendingBetaReports(db);
    } catch {
      // Silent by design.
    }
  })();
}
