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
export function normalizeLiveResponseOrder(raw: unknown): { value: unknown; normalizations: string[] } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { value: raw, normalizations: [] };
  const exercises = (raw as { exercises?: unknown }).exercises;
  if (!Array.isArray(exercises) || exercises.length < 2) return { value: raw, normalizations: [] };
  if (!exercises.every((e) => e && typeof e === "object" && !Array.isArray(e))) {
    return { value: raw, normalizations: [] };
  }
  const list = exercises as Array<{ category?: unknown; exercise_order?: unknown; movement_name?: unknown }>;
  const mains = list.filter((e) => e.category === "main");
  const others = list.filter((e) => e.category !== "main");
  const sorted = [...mains, ...others];
  const moved = sorted.some((e, i) => e !== list[i]);
  if (!moved) return { value: raw, normalizations: [] };

  const clone = structuredClone(raw) as { exercises: Array<{ category?: unknown; exercise_order?: unknown }> };
  const cloned = clone.exercises;
  const cMains = cloned.filter((e) => e.category === "main");
  const cOthers = cloned.filter((e) => e.category !== "main");
  clone.exercises = [...cMains, ...cOthers];
  clone.exercises.forEach((e, i) => {
    e.exercise_order = i + 1;
  });
  return {
    value: clone,
    normalizations: ["CL-57: reordered exercises so all main movements precede accessory movements (stable)."]
  };
}
