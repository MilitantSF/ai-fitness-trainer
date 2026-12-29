import type { FitnessDb } from "./client.ts";

const epochs = new WeakMap<FitnessDb, number>();

/** Changes whenever local data is reset or restored, invalidating in-flight syncs. */
export function getDataEpoch(db: FitnessDb): number {
  return epochs.get(db) ?? 0;
}

export function advanceDataEpoch(db: FitnessDb): void {
  epochs.set(db, getDataEpoch(db) + 1);
}
