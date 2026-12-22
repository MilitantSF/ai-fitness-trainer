import type { LoadBasis } from "../db/enums.ts";

/**
 * Real loadable weights for a movement's equipment. Shared by the validators (V14), progression,
 * the Grok request, and fallback warm-ups, so all of them agree on what can be loaded.
 */
export interface LoadEquipment {
  name: string;
  is_cardio?: boolean;
  load_basis: string;
  load_options_lb: number[] | null;
  load_modes?: Array<{ load_basis: string; load_options_lb: number[] }> | null;
  profile?: { load_specs?: string } | null;
  /** Set on request equipment, where the profile text is not sent. */
  bar_weight_lb?: number | null;
  /** Pairs owned per plate size, or null when unknown. */
  plate_pairs?: Record<string, number> | null;
}

export function isPlateSet(e: Pick<LoadEquipment, "name">): boolean {
  return /\bplates?\b/i.test(e.name) && !/plate[- ]loaded|dumbbell|kettlebell|machine|\bbar(bell)?\b/i.test(e.name);
}

export function isBarbell(e: LoadEquipment): boolean {
  if (typeof e.bar_weight_lb === "number") return true;
  return (
    e.load_basis === "total" &&
    !e.load_options_lb?.length &&
    !e.load_modes?.length &&
    /\b(bar|barbell)\b/i.test(e.name) &&
    !/pull[- ]?up|chin[- ]?up|dip bar|crossmember/i.test(e.name)
  );
}

export function barWeight(e: LoadEquipment): number {
  if (typeof e.bar_weight_lb === "number") return e.bar_weight_lb;
  for (const text of [e.name, e.profile?.load_specs ?? ""]) {
    const m = /(\d+(?:\.\d+)?)\s*lb/i.exec(text);
    if (m) return Number(m[1]);
  }
  return /\bez\b|curl bar/i.test(e.name) ? 25 : 45;
}

/** Reads "2×25, 2×35" from an owned set's description. Null when quantities are unknown. */
export function platePairs(e: LoadEquipment): Record<string, number> | null {
  if (e.plate_pairs !== undefined) return e.plate_pairs;
  const sizes = e.load_options_lb ?? [];
  const found: Record<string, number> = {};
  for (const m of (e.profile?.load_specs ?? "").matchAll(/(\d+)\s*[×x]\s*(\d+(?:\.\d+)?)/g)) {
    const pairs = Math.floor(Number(m[1]) / 2);
    if (sizes.includes(Number(m[2])) && pairs > 0) found[String(Number(m[2]))] = pairs;
  }
  return sizes.length > 0 && sizes.every((s) => found[String(s)]) ? found : null;
}

/** Bar plus every pair combination. `exact` is false when plate quantities are not known. */
export function barbellTotals(
  bar: LoadEquipment,
  plateSets: readonly LoadEquipment[]
): { totals: number[]; exact: boolean } | null {
  if (plateSets.length === 0) return null;
  let sums = new Set<number>([0]);
  let exact = true;
  for (const set of plateSets) {
    const pairs = platePairs(set);
    if (!pairs) exact = false;
    for (const size of set.load_options_lb ?? []) {
      const count = pairs?.[String(size)] ?? 4;
      const next = new Set<number>();
      for (const s of sums) for (let i = 0; i <= count; i++) if (s + 2 * size * i <= 1000) next.add(s + 2 * size * i);
      sums = next;
    }
  }
  const base = barWeight(bar);
  return { totals: [...sums].map((s) => base + s).sort((a, b) => a - b), exact };
}

/**
 * Loads the equipment can be set to, lightest first, or null when unknown.
 * Plate sizes are never offered as a barbell's total load.
 */
export function availableLoads(
  used: readonly LoadEquipment[],
  basis: LoadBasis | string,
  owned: readonly LoadEquipment[] = used
): { options: number[]; exact: boolean } | null {
  if (basis === "bodyweight") return null;
  const bar = used.find(isBarbell);
  if (bar) {
    const r = barbellTotals(bar, owned.filter(isPlateSet));
    return r ? { options: r.totals, exact: r.exact } : null;
  }
  const machines = used.filter((e) => !isPlateSet(e));
  const pool: number[] = [];
  for (const e of machines) {
    if (e.load_modes && e.load_modes.length > 0) {
      for (const m of e.load_modes) if (m.load_basis === basis) pool.push(...m.load_options_lb);
    } else if (e.load_options_lb) pool.push(...e.load_options_lb);
  }
  if (pool.length === 0) for (const e of used.filter(isPlateSet)) pool.push(...(e.load_options_lb ?? []));
  const options = [...new Set(pool.filter((n) => Number.isFinite(n)))].sort((a, b) => a - b);
  return options.length > 0 ? { options, exact: true } : null;
}

/**
 * Next load after `last`: the percentage step rounded down to a loadable weight, or the next
 * loadable weight up when the percentage step is smaller than the equipment's own increment.
 */
export function nextLoad(
  last: number,
  stepPct: number,
  used: readonly LoadEquipment[],
  basis: LoadBasis | string,
  owned: readonly LoadEquipment[] = used
): number {
  const raw = last * (1 + stepPct / 100);
  const avail = availableLoads(used, basis, owned);
  if (avail) {
    const below = avail.options.filter((v) => v <= raw + 1e-9).pop();
    if (below !== undefined && below > last) return below;
    return avail.options.find((v) => v > last) ?? last;
  }
  const rounded = Math.round(raw * 2) / 2;
  return used.some(isBarbell) ? Math.max(rounded, last + 5) : rounded;
}
