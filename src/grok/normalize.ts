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
import { BODY_AREAS, isEnumValue, type BodyArea } from "../db/enums.ts";
import { buildWarmupSets } from "../plans/fallback.ts";
import {
  MAX_COOLDOWN_STRETCHES,
  MAX_WARMUP_DRILLS,
  drillHitsInjury,
  fillCooldown,
  fillWarmupDrills,
  parsePhaseMovements
} from "../plans/phases.ts";
import { isMobilityMovement } from "../plans/movementMeta.ts";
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

/**
 * Makes today's warm-up and cool-down usable whatever Grok returned: malformed or repeated entries,
 * equipment that is not owned, areas an injury rules out, and a second copy of the machine opener
 * are dropped, and the app's own drills fill what is then missing. A plan is never rejected for its
 * stretches.
 */
export function ensureSessionPhases(
  raw: unknown,
  request: Pick<GrokRequestPayload, "equipment" | "constraints">
): { value: unknown; normalizations: string[] } {
  const resp = raw as GrokResponsePayload | null;
  if (!resp || typeof resp !== "object" || Array.isArray(resp) || !Array.isArray(resp.exercises)) {
    return { value: raw, normalizations: [] };
  }
  const asked = Array.isArray(resp.warmup_movements) || Array.isArray(resp.cooldown_movements);
  const stretchOnly = resp.day_kind === "rest" || resp.session_type === "rest" || resp.session_type === "recovery";
  const lifts =
    !stretchOnly &&
    resp.day_kind === "training" &&
    resp.exercises.some((ex) => !isMobilityMovement(String(ex?.movement_name ?? "")));
  const cools = !stretchOnly && (lifts || Boolean(resp.cardio_session));
  const avoid = new Set((request.constraints.banned_body_areas ?? []).filter((a): a is BodyArea => isEnumValue(BODY_AREAS, a)));
  const owned = new Set(request.equipment.map((e) => normalizeMovementKey(e.name)));
  const opener = resp.warmup ? normalizeMovementKey(String(resp.warmup.equipment_name ?? "")) : null;

  const drills = !lifts
    ? []
    : fillWarmupDrills(
        parsePhaseMovements(resp.warmup_movements)
          .filter((m) => !drillHitsInjury(m.name, avoid))
          .filter((m) => !m.equipment || owned.has(normalizeMovementKey(m.equipment)))
          .filter((m) => opener === null || (normalizeMovementKey(m.equipment ?? "") !== opener && normalizeMovementKey(m.name) !== opener))
          .slice(0, MAX_WARMUP_DRILLS),
        resp.today_groups?.hard_groups ?? [],
        avoid
      );
  const stretches = !cools
    ? []
    : fillCooldown(
        parsePhaseMovements(resp.cooldown_movements)
          .filter((m) => !drillHitsInjury(m.name, avoid))
          .slice(0, MAX_COOLDOWN_STRETCHES),
        avoid
      );
  const warmup_movements = drills.map(({ name, cue, duration_or_reps, equipment }) => ({
    name, cue: cue ?? null, duration_or_reps, equipment: equipment ?? null
  }));
  const cooldown_movements = stretches.map(({ name, cue, duration_or_reps }) => ({ name, cue: cue ?? null, duration_or_reps }));
  const changed =
    JSON.stringify(warmup_movements) !== JSON.stringify(resp.warmup_movements ?? []) ||
    JSON.stringify(cooldown_movements) !== JSON.stringify(resp.cooldown_movements ?? []);
  return {
    value: { ...resp, warmup_movements, cooldown_movements },
    normalizations: asked && changed ? ["V34: cleaned today's warm-up drills and cool-down stretches."] : []
  };
}
