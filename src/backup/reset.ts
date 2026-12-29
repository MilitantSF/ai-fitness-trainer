import { FitnessDb } from "../db/client.ts";
import { advanceDataEpoch } from "../db/dataEpoch.ts";
import { waitForHealthAutoExportImports } from "../data/healthAutoExport.ts";
import { ALL_STORE_NAMES } from "../db/schema.ts";
import { seedParametersAndProfile } from "../parameters/engine.ts";

/**
 * CL-04: wipes every IndexedDB store (including on-device secrets, snapshots,
 * onboarding progress, and logs), then re-seeds the default profile and master
 * parameters exactly as on a fresh install, so onboarding can be re-run from
 * Step 1 without manually clearing browser site data.
 *
 * The encryption key lives in the secrets store, so stored secrets are removed
 * together with their key and nothing orphaned remains.
 */
export async function resetAllAppData(
  db: FitnessDb,
  now: Date = new Date()
): Promise<{ clearedStores: number }> {
  advanceDataEpoch(db);
  await waitForHealthAutoExportImports(db);
  advanceDataEpoch(db);
  await db.runTransaction(ALL_STORE_NAMES, "readwrite", async (tx) => {
    for (const storeName of ALL_STORE_NAMES) {
      tx.objectStore(storeName).clear();
    }
  });
  await seedParametersAndProfile(db, now);
  return { clearedStores: ALL_STORE_NAMES.length };
}
