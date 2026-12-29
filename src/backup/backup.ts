import { FitnessDb, reqPromise } from "../db/client.ts";
import { DEFAULT_HAE_RELAY_URL } from "../data/healthAutoExportSync.ts";
import { advanceDataEpoch } from "../db/dataEpoch.ts";
import { waitForHealthAutoExportImports } from "../data/healthAutoExport.ts";
import { formatIsoWithOffset, formatTrainingDate } from "../db/dates.ts";
import {
  ALL_STORE_NAMES,
  type BackupSnapshotRecord,
  type StoreName
} from "../db/schema.ts";
import type { EquipmentRecord, GoalRecord } from "../db/schema.ts";
import { normalizeGoalRecord } from "../onboarding/goals.ts";
import { validateRecordForWrite } from "../db/schema.ts";

export const BACKUP_FORMAT_VERSION = "backup-1";
export const DAILY_SNAPSHOT_RETENTION = 14;

const EXCLUDED_FROM_BACKUP: ReadonlySet<StoreName> = new Set<StoreName>([
  "secrets",
  "backup_snapshots",
  // Local beta diagnostics: shared only through the beta report, and kept across a restore.
  "grok_workout_captures",
  "beta_session_events",
  "beta_export_bundles"
]);

export const EXPORTABLE_STORE_NAMES: readonly StoreName[] = ALL_STORE_NAMES.filter(
  (name) => !EXCLUDED_FROM_BACKUP.has(name)
);

export interface BackupPayload {
  format_version: typeof BACKUP_FORMAT_VERSION;
  exported_at: string;
  stores: Record<string, unknown[]>;
}

export class BackupValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BackupValidationError";
  }
}

function byteLength(str: string): number {
  return new TextEncoder().encode(str).byteLength;
}

/**
 * Builds the backup JSON payload containing every store EXCEPT secrets and backup_snapshots (§1.4, §5.4).
 */
export async function buildBackupPayload(
  db: FitnessDb,
  now: Date = new Date()
): Promise<BackupPayload> {
  const stores: Record<string, unknown[]> = {};
  for (const storeName of EXPORTABLE_STORE_NAMES) {
    stores[storeName] = await db.getAll(storeName);
  }
  // CL-20: export goals with the full normalized priorities shape so legacy
  // records (saved before priority_order existed) round-trip with every field.
  stores.goals = ((stores.goals ?? []) as GoalRecord[]).map((g) => ({
    ...g,
    ...normalizeGoalRecord(g)
  }));

  return {
    format_version: BACKUP_FORMAT_VERSION,
    exported_at: formatIsoWithOffset(now),
    stores
  };
}

/**
 * Exports all non-secret stores to a formatted JSON string and optionally records
 * a manual_export snapshot in backup_snapshots.
 */
export async function exportBackupJson(
  db: FitnessDb,
  options: { recordSnapshot?: boolean; now?: Date } = {}
): Promise<{ json: string; payload: BackupPayload; filename: string }> {
  const now = options.now ?? new Date();
  const payload = await buildBackupPayload(db, now);
  const json = JSON.stringify(payload, null, 2);

  if (options.recordSnapshot) {
    const snapshot: BackupSnapshotRecord = {
      created_at: payload.exported_at,
      kind: "manual_export",
      data_json: json,
      size_bytes: byteLength(json)
    };
    await db.add("backup_snapshots", snapshot);
  }

  const filename = `fitness-ai-backup-${formatTrainingDate(now)}.json`;
  return { json, payload, filename };
}

/**
 * Shares a backup JSON file via Web Share API (iOS share sheet / Files) with
 * automatic fallback to a browser file download (§1.4, §5.4).
 */
export async function shareOrDownloadBackup(
  json: string,
  filename: string
): Promise<"shared" | "downloaded"> {
  const blob = new Blob([json], { type: "application/json" });

  if (typeof navigator !== "undefined" && typeof navigator.share === "function") {
    try {
      const file = new File([blob], filename, { type: "application/json" });
      if (typeof navigator.canShare !== "function" || navigator.canShare({ files: [file] })) {
        await navigator.share({
          title: "Fitness AI Backup",
          files: [file]
        });
        return "shared";
      }
    } catch (err) {
      // If user explicitly cancelled the share sheet, rethrow; otherwise fall back to download
      if (err instanceof DOMException && err.name === "AbortError") {
        throw err;
      }
    }
  }

  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    anchor.style.display = "none";
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
  } finally {
    URL.revokeObjectURL(url);
  }
  return "downloaded";
}

/**
 * Validates raw backup JSON text and returns the parsed BackupPayload.
 * Throws BackupValidationError without modifying any data if invalid.
 */
export function parseAndValidateBackup(rawJson: string): BackupPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new BackupValidationError("Backup file is not valid JSON.");
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new BackupValidationError("Backup root must be a JSON object.");
  }

  const candidate = parsed as Record<string, unknown>;
  if (candidate.format_version !== BACKUP_FORMAT_VERSION) {
    throw new BackupValidationError(
      `Unsupported backup format_version: ${String(candidate.format_version)}. Expected "${BACKUP_FORMAT_VERSION}".`
    );
  }

  if (typeof candidate.exported_at !== "string" || Number.isNaN(Date.parse(candidate.exported_at))) {
    throw new BackupValidationError("Backup is missing a valid exported_at timestamp.");
  }

  if (
    typeof candidate.stores !== "object" ||
    candidate.stores === null ||
    Array.isArray(candidate.stores)
  ) {
    throw new BackupValidationError("Backup is missing the stores object.");
  }

  const storesObj = candidate.stores as Record<string, unknown>;

  // Reject any backup attempting to smuggle secrets
  if ("secrets" in storesObj) {
    throw new BackupValidationError("Backup must not contain a secrets store.");
  }

  for (const requiredStore of EXPORTABLE_STORE_NAMES) {
    if (!(requiredStore in storesObj)) {
      throw new BackupValidationError(`Backup is missing required store "${requiredStore}".`);
    }
    if (!Array.isArray(storesObj[requiredStore])) {
      throw new BackupValidationError(`Store "${requiredStore}" in backup must be an array.`);
    }
  }

  // Validate goal records (including the CL-20 priorities fields) before any restore writes.
  for (const record of storesObj.goals as unknown[]) {
    if (typeof record !== "object" || record === null) {
      throw new BackupValidationError('Store "goals" in backup contains a non-object record.');
    }
    try {
      validateRecordForWrite("goals", record as GoalRecord);
    } catch (err) {
      throw new BackupValidationError(
        "Backup contains an invalid goals record: " + (err instanceof Error ? err.message : String(err))
      );
    }
  }

  // CL-22: validate equipment records, including optional structured preset profile
  // fields, before any restore writes.
  for (const record of storesObj.equipment as unknown[]) {
    if (typeof record !== "object" || record === null) {
      throw new BackupValidationError('Store "equipment" in backup contains a non-object record.');
    }
    try {
      validateRecordForWrite("equipment", record as EquipmentRecord);
    } catch (err) {
      throw new BackupValidationError(
        "Backup contains an invalid equipment record: " + (err instanceof Error ? err.message : String(err))
      );
    }
  }

  return candidate as unknown as BackupPayload;
}

/**
 * Restores data from a validated backup JSON string (§1.4, §5.4):
 * 1. Validates format_version and required stores (aborts cleanly if invalid).
 * 2. Writes a pre_restore snapshot of current data to backup_snapshots.
 * 3. Replaces all exportable stores atomically while preserving on-device secrets.
 */
export async function restoreFromBackupJson(
  db: FitnessDb,
  rawJson: string,
  now: Date = new Date()
): Promise<{ restoredStores: number; preRestoreSnapshotId: number }> {
  const payload = parseAndValidateBackup(rawJson);

  // Step 2: write pre_restore snapshot before replacing anything
  const currentPayload = await buildBackupPayload(db, now);
  const currentJson = JSON.stringify(currentPayload);
  const preRestoreId = await db.add("backup_snapshots", {
    created_at: formatIsoWithOffset(now),
    kind: "pre_restore",
    data_json: currentJson,
    size_bytes: byteLength(currentJson)
  });

  advanceDataEpoch(db);
  await waitForHealthAutoExportImports(db);
  advanceDataEpoch(db);
  const previousRelay = await db.get("onboarding_responses", "__setting__:hae_relay_url");
  const restoredRelay = ((payload.stores["onboarding_responses"] ?? []) as Array<{ question_key?: string; answer?: unknown }>)
    .find((record) => record.question_key === "__setting__:hae_relay_url");

  // A preserved device token must never be sent automatically to a different restored relay.
  if ((previousRelay?.answer || DEFAULT_HAE_RELAY_URL) !== (restoredRelay?.answer || DEFAULT_HAE_RELAY_URL)) {
    await db.delete("secrets", "hae_relay_token");
  }

  // Step 3: replace all exportable stores in a single readwrite transaction; secrets untouched
  await db.runTransaction(EXPORTABLE_STORE_NAMES, "readwrite", async (tx) => {
    for (const storeName of EXPORTABLE_STORE_NAMES) {
      const store = tx.objectStore(storeName);
      await reqPromise(store.clear());
      const records = payload.stores[storeName] ?? [];
      for (const record of records) {
        await reqPromise(store.put(record));
      }
    }
  });

  return {
    restoredStores: EXPORTABLE_STORE_NAMES.length,
    preRestoreSnapshotId: Number(preRestoreId)
  };
}

/**
 * Writes at most one automatic daily snapshot per local calendar day (excluding
 * secrets and backup_snapshots) and prunes oldest daily snapshots to keep the newest 14 (§1.4, §5.2).
 */
export async function ensureDailySnapshot(
  db: FitnessDb,
  now: Date = new Date()
): Promise<{ created: boolean; totalDaily: number }> {
  const todayStr = formatTrainingDate(now);
  const allDaily = await db.getByIndex("backup_snapshots", "kind", "daily");

  const alreadyHasToday = allDaily.some(
    (snap) => snap.created_at.slice(0, 10) === todayStr
  );

  let created = false;
  if (!alreadyHasToday) {
    const payload = await buildBackupPayload(db, now);
    const json = JSON.stringify(payload);
    await db.add("backup_snapshots", {
      created_at: payload.exported_at,
      kind: "daily",
      data_json: json,
      size_bytes: byteLength(json)
    });
    created = true;
  }

  // Prune to newest 14 daily snapshots
  const updatedDaily = await db.getByIndex("backup_snapshots", "kind", "daily");
  updatedDaily.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));

  if (updatedDaily.length > DAILY_SNAPSHOT_RETENTION) {
    const toDelete = updatedDaily.slice(DAILY_SNAPSHOT_RETENTION);
    for (const oldSnap of toDelete) {
      if (oldSnap.id !== undefined) {
        await db.delete("backup_snapshots", oldSnap.id);
      }
    }
  }

  const finalDaily = await db.getByIndex("backup_snapshots", "kind", "daily");
  return { created, totalDaily: finalDaily.length };
}

export async function listBackupSnapshots(db: FitnessDb): Promise<BackupSnapshotRecord[]> {
  const all = await db.getAll("backup_snapshots");
  return all.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
}
