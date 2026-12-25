/**
 * CL-57: pre-validation normalizer for harmless ordering slips in live Grok responses.
 *
 * Grok sometimes groups exercises muscle-by-muscle (main, accessory, main, accessory),
 * which trips the V23 advisory ("Main movement ... appears after an accessory movement.").
 * This stable-sorts exercises so every category "main" movement precedes every other
 * (accessory) movement, preserving relative order within each group, and renumbers
 * exercise_order contiguously from 1.
 *
 * Applied only to live responses in the plan engine before validation; the validators
 * themselves (including V23) are unchanged for raw payloads.
 */
import { normalizeMovementKey } from "../catalog/catalog.ts";
import { loadableWeight, warmupLoads } from "../equipment/loads.ts";
import { buildWarmupSets } from "../plans/fallback.ts";
import { toWholeRpe } from "../rpe.ts";
import type { GrokResponsePayload } from "./config.ts";
import type { GrokRequestPayload } from "./requestBuilder.ts";

/**
 * CL-61: rounds any fractional rpe_target on exercise sets down to a whole
 * integer clamped to 1..10 before validation, and normalizes any fractional
 * rpe_target inside the warm-up opener. Non-numeric values are left untouched so
 * the validators still report them.
 */
export function normalizeWholeNumberRpe(raw: unknown): { value: unknown; normalizations: string[] } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { value: raw, normalizations: [] };
  const clone = structuredClone(raw) as Record<string, unknown>;
  let changed = 0;
  const fixSets = (sets: unknown) => {
    if (!Array.isArray(sets)) return;
    for (const s of sets) {
      if (!s || typeof s !== "object" || Array.isArray(s)) continue;
      const set = s as { rpe_target?: unknown };
      if (typeof set.rpe_target === "number" && Number.isFinite(set.rpe_target)) {
        const whole = toWholeRpe(set.rpe_target);
        if (whole !== set.rpe_target) {
          set.rpe_target = whole;
          changed++;
        }
      }
    }
  };
  if (Array.isArray(clone.exercises)) {
    for (const ex of clone.exercises) {
      if (ex && typeof ex === "object" && !Array.isArray(ex)) fixSets((ex as { sets?: unknown }).sets);
    }
  }
  const warmup = clone.warmup;
  if (warmup && typeof warmup === "object" && !Array.isArray(warmup)) fixSets((warmup as { sets?: unknown }).sets);
  if (changed === 0) return { value: raw, normalizations: [] };
  return {
    value: clone,
    normalizations: [`CL-61: rounded down ${changed} fractional or out-of-range rpe_target value(s) to whole numbers 1-10.`]
  };
}

/** A movement made only of warm-up sets, e.g. an easy activation move before the main lift. */
export function isWarmupOnly(ex: unknown): boolean {
  const sets = (ex as { sets?: unknown } | null)?.sets;
  return (
    Array.isArray(sets) &&
    sets.length > 0 &&
    sets.every((s) => (s as { set_type?: unknown } | null)?.set_type === "warmup")
  );
}

/** Main movements first. Warm-up-only openers stay in front of them (CL-58 option B). */
function mainsFirst<T extends { category?: unknown }>(list: T[]): T[] {
  const firstWorking = list.findIndex((e) => !isWarmupOnly(e));
  const openers = firstWorking <= 0 ? [] : list.slice(0, firstWorking);
  const rest = list.slice(openers.length);
  return [
    ...openers,
    ...rest.filter((e) => e.category === "main"),
    ...rest.filter((e) => e.category !== "main")
  ];
}

/**
 * CL-58: the lift that opens the session must have its warm-up sets, including after the
 * reorder above puts a different lift first. Adds ramped sets when they are missing.
 */
export function ensureOpeningWarmup(
  raw: unknown,
  request: Pick<GrokRequestPayload, "parameters" | "equipment">
): { value: unknown; normalizations: string[] } {
  const same = { value: raw, normalizations: [] };
  const resp = raw as GrokResponsePayload | null;
  if (!resp || typeof resp !== "object" || resp.day_kind !== "training" || !Array.isArray(resp.exercises)) return same;
  if (["mobility", "recovery", "rest", "cardio"].includes(resp.session_type)) return same;
  const minSets = request.parameters.soft.warmup_min_sets;
  if (!minSets || minSets < 1) return same;
  if (resp.exercises.some((e) => !e || typeof e !== "object" || !Array.isArray(e.sets)) || resp.exercises.some(isWarmupOnly)) return same;
  const at = resp.exercises.findIndex((e) => e.category === "main");
  const opening = resp.exercises[at];
  if (!opening || opening.sets.some((s) => s?.set_type === "warmup")) return same;
  const first = opening.sets[0];
  if (!first || typeof first.load !== "number" || typeof first.rest_sec !== "number" || typeof first.rpe_target !== "number") return same;
  if (first.load < (request.parameters.soft.warmup_from_load_lb ?? 30)) return same;
  const used = new Set((opening.equipment_used ?? []).map((n) => normalizeMovementKey(String(n))));
  const matched = request.equipment.filter((e) => used.has(normalizeMovementKey(e.name)));
  // Ramp up to the weight that will really be on the bar, since V14 rounds the working sets later.
  const working = { ...first, load: loadableWeight(first.load, matched, first.load_basis, request.equipment) };
  const options = warmupLoads(matched, working.load_basis, request.equipment);
  const warmups = buildWarmupSets(working, minSets, request.parameters.soft.warmup_max_pct_of_working_load ?? 50, options);
  if (warmups.length === 0) return same;
  const clone = structuredClone(resp);
  const target = clone.exercises[at]!;
  target.sets = [...warmups, ...target.sets].map((s, i) => ({ ...s, set_number: i + 1 }));
  return {
    value: clone,
    normalizations: [`CL-58: added ${warmups.length} warm-up set(s) to the opening lift "${opening.movement_name}".`]
  };
}

export function normalizeLiveResponseOrder(raw: unknown): { value: unknown; normalizations: string[] } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { value: raw, normalizations: [] };
  const exercises = (raw as { exercises?: unknown }).exercises;
  if (!Array.isArray(exercises) || exercises.length < 2) return { value: raw, normalizations: [] };
  if (!exercises.every((e) => e && typeof e === "object" && !Array.isArray(e))) {
    return { value: raw, normalizations: [] };
  }
  const list = exercises as Array<{ category?: unknown; exercise_order?: unknown; movement_name?: unknown }>;
  const sorted = mainsFirst(list);
  const moved = sorted.some((e, i) => e !== list[i]);
  if (!moved) return { value: raw, normalizations: [] };

  const clone = structuredClone(raw) as { exercises: Array<{ category?: unknown; exercise_order?: unknown }> };
  clone.exercises = mainsFirst(clone.exercises);
  clone.exercises.forEach((e, i) => {
    e.exercise_order = i + 1;
  });
  return {
    value: clone,
    normalizations: ["CL-57: reordered exercises so all main movements precede accessory movements (stable)."]
  };
}
