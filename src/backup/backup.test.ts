import { afterEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { FitnessDb } from "../db/client.ts";
import { DB_NAME } from "../db/schema.ts";
import { seedParametersAndProfile, updateParameter } from "../parameters/engine.ts";
import { getSecret, setSecret } from "../secrets/store.ts";
import {
  BACKUP_FORMAT_VERSION,
  BackupValidationError,
  DAILY_SNAPSHOT_RETENTION,
  ensureDailySnapshot,
  exportBackupJson,
  listBackupSnapshots,
  restoreFromBackupJson
} from "./backup.ts";

describe("Backup export, restore, and daily snapshots (§1.4, §5.4)", () => {
  let db: FitnessDb | null = null;

  async function openFresh(): Promise<FitnessDb> {
    const factory = new IDBFactory();
    db = await FitnessDb.open(DB_NAME, factory);
    await seedParametersAndProfile(db);
    return db;
  }

  afterEach(() => {
    db?.close();
    db = null;
  });

  it("exports all non-secret stores and never includes secrets or backup_snapshots", async () => {
    const conn = await openFresh();
    await setSecret(conn, "xai_api_key", "xai-secret-never-export-999");
    await setSecret(conn, "oura_access_token", "oura-secret-never-export-888");
    await ensureDailySnapshot(conn);

    const { json, payload } = await exportBackupJson(conn, { recordSnapshot: true });
    expect(payload.format_version).toBe(BACKUP_FORMAT_VERSION);
    expect("secrets" in payload.stores).toBe(false);
    expect("backup_snapshots" in payload.stores).toBe(false);
    expect(json).not.toContain("xai-secret-never-export-999");
    expect(json).not.toContain("oura-secret-never-export-888");
    expect(payload.stores.parameter_definitions).toHaveLength(52);
  });

  it("rejects invalid backup files cleanly without modifying existing data", async () => {
    const conn = await openFresh();
    await updateParameter(conn, { key: "rpe_max", value: 8 });

    await expect(restoreFromBackupJson(conn, "{not-json")).rejects.toThrow(BackupValidationError);
    await expect(
      restoreFromBackupJson(
        conn,
        JSON.stringify({ format_version: "backup-999", exported_at: new Date().toISOString(), stores: {} })
      )
    ).rejects.toThrow(/Unsupported backup format_version/);

    await expect(
      restoreFromBackupJson(
        conn,
        JSON.stringify({ format_version: BACKUP_FORMAT_VERSION, exported_at: new Date().toISOString(), stores: {} })
      )
    ).rejects.toThrow(/missing required store/);

    // Existing data untouched
    const profiles = await conn.getAll("profile");
    expect(profiles[0]?.parameters_version).toBe(2);
    expect(await listBackupSnapshots(conn)).toHaveLength(0);
  });

  it("writes a pre_restore snapshot, restores data accurately, and preserves on-device secrets", async () => {
    const conn = await openFresh();
    await setSecret(conn, "xai_api_key", "xai-preserved-key-12345");
    await updateParameter(conn, { key: "rpe_max", value: 8 });

    // Export at version 2
    const exported = await exportBackupJson(conn);

    // Mutate state further to version 3
    await updateParameter(conn, { key: "min_training_days", value: 4 });
    expect((await conn.getAll("profile"))[0]?.parameters_version).toBe(3);

    // Restore back to version 2
    const res = await restoreFromBackupJson(conn, exported.json);
    expect(res.restoredStores).toBeGreaterThan(20);

    // Profile & parameters restored to version 2
    expect((await conn.getAll("profile"))[0]?.parameters_version).toBe(2);
    expect((await conn.get("user_parameters", "rpe_max"))?.value).toBe(8);
    expect(await conn.get("user_parameters", "min_training_days")).toBeUndefined();

    // pre_restore snapshot was written
    const snapshots = await listBackupSnapshots(conn);
    expect(snapshots.some((s) => s.kind === "pre_restore")).toBe(true);

    // Existing on-device secrets preserved
    expect((await getSecret(conn, "xai_api_key"))?.value).toBe("xai-preserved-key-12345");
  });

  it("writes at most one daily snapshot per day and retains newest 14 daily snapshots", async () => {
    const conn = await openFresh();

    // Simulate 17 consecutive days
    const start = new Date("2026-12-01T10:00:00.000Z");
    for (let dayOffset = 0; dayOffset < 17; dayOffset++) {
      const day = new Date(start.getTime() + dayOffset * 24 * 60 * 60 * 1000);
      const first = await ensureDailySnapshot(conn, day);
      expect(first.created).toBe(true);

      // Calling again on the same day is a no-op
      const second = await ensureDailySnapshot(conn, day);
      expect(second.created).toBe(false);
    }

    const dailySnapshots = await conn.getByIndex("backup_snapshots", "kind", "daily");
    expect(dailySnapshots).toHaveLength(DAILY_SNAPSHOT_RETENTION);

    // Verify newest 14 days (Dec 4..17) were kept
    const dates = dailySnapshots.map((s) => s.created_at.slice(0, 10)).sort();
    expect(dates[0]).toBe("2026-12-04");
    expect(dates[dates.length - 1]).toBe("2026-12-17");
  });
});
