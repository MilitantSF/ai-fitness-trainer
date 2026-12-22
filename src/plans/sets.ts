/** The first non-warm-up set carries the movement's prescription. Falls back to the first set. */
export function firstWorkingSet<T extends { set_type: string }>(sets: readonly T[]): T | undefined {
  return sets.find((s) => s.set_type !== "warmup") ?? sets[0];
}

export function workingSetsOf<T extends { set_type: string }>(sets: readonly T[]): T[] {
  return sets.filter((s) => s.set_type !== "warmup");
}
