import { isEnumValue, BODY_AREAS, type BodyArea, type CoverageGroup } from "../db/enums.ts";
import { inferMovementMeta, isMobilityPattern } from "../plans/movementMeta.ts";
import type { InjuryRecord } from "../db/schema.ts";

/**
 * One injury policy for the request builder, validators, offline plans, and fallbacks.
 *   rating 1-6, or unrated moderate/severe  -> avoid
 *   rating 7-8, or unrated mild             -> modify (lighter load, RPE 6 or below)
 *   rating 9-10                             -> clear
 */
export type InjuryAction = "avoid" | "modify" | "clear";
export const PAIN_AVOID_MAX = 6;
export const PAIN_MODIFY_MAX = 8;
export const MODIFIED_LOAD_FACTOR = 0.8;
export const MODIFIED_RPE_MAX = 6;

export function painAction(rating: number): InjuryAction {
  if (rating <= PAIN_AVOID_MAX) return "avoid";
  return rating <= PAIN_MODIFY_MAX ? "modify" : "clear";
}

export function injuryAction(inj: Pick<InjuryRecord, "severity" | "status" | "rating_history">): InjuryAction {
  if (inj.status === "resolved") return "clear";
  const latest = inj.rating_history[inj.rating_history.length - 1];
  if (latest) return painAction(latest.pain_rating);
  return inj.severity === "mild" ? "modify" : "avoid";
}

export const BODY_AREA_TO_GROUPS: Record<BodyArea, CoverageGroup[]> = {
  neck: ["shoulders"],
  shoulder_l: ["shoulders", "chest", "upper_back_lats"],
  shoulder_r: ["shoulders", "chest", "upper_back_lats"],
  elbow_l: ["biceps", "triceps"],
  elbow_r: ["biceps", "triceps"],
  wrist_l: ["biceps", "triceps", "shoulders"],
  wrist_r: ["biceps", "triceps", "shoulders"],
  upper_back: ["upper_back_lats", "shoulders"],
  lower_back: ["hamstrings", "glutes", "core", "quads"],
  hip_l: ["glutes", "quads", "hamstrings"],
  hip_r: ["glutes", "quads", "hamstrings"],
  knee_l: ["quads", "hamstrings", "glutes", "calves"],
  knee_r: ["quads", "hamstrings", "glutes", "calves"],
  ankle_l: ["calves", "quads"],
  ankle_r: ["calves", "quads"],
  chest: ["chest"],
  core: ["core"],
  other: []
};

const PRESSES = ["horizontal_push", "vertical_push", "pushup"];
const LEG_LOADING = ["squat", "lunge"];

/** Movement patterns that load each area. */
export const BODY_AREA_CONFLICTS: Record<BodyArea, readonly string[]> = {
  neck: ["vertical_push", "shoulder_raise", "core_flexion"],
  shoulder_l: [...PRESSES, "vertical_pull", "pullup", "shoulder_raise", "rear_delt"],
  shoulder_r: [...PRESSES, "vertical_pull", "pullup", "shoulder_raise", "rear_delt"],
  elbow_l: ["triceps", "biceps", ...PRESSES, "horizontal_pull", "vertical_pull", "pullup"],
  elbow_r: ["triceps", "biceps", ...PRESSES, "horizontal_pull", "vertical_pull", "pullup"],
  wrist_l: [...PRESSES, "triceps", "biceps", "horizontal_pull", "vertical_pull", "pullup"],
  wrist_r: [...PRESSES, "triceps", "biceps", "horizontal_pull", "vertical_pull", "pullup"],
  upper_back: ["horizontal_pull", "vertical_pull", "pullup", "rear_delt"],
  lower_back: ["hinge", "squat", "horizontal_pull_bent", "core_flexion"],
  hip_l: [...LEG_LOADING, "hinge", "hip_accessory"],
  hip_r: [...LEG_LOADING, "hinge", "hip_accessory"],
  knee_l: [...LEG_LOADING, "leg_extension", "leg_curl"],
  knee_r: [...LEG_LOADING, "leg_extension", "leg_curl"],
  ankle_l: [...LEG_LOADING, "calves"],
  ankle_r: [...LEG_LOADING, "calves"],
  chest: ["horizontal_push", "pushup"],
  core: ["core", "core_anti_extension", "core_anti_rotation", "core_flexion"],
  // The area is unknown, so only heavy loading of the whole body is held back.
  other: ["squat", "hinge", "vertical_push"]
};

export interface InjuryPolicy {
  avoid: Set<BodyArea>;
  modify: Set<BodyArea>;
}

export function buildInjuryPolicy(
  injuries: readonly InjuryRecord[],
  restrictedAreas: readonly string[] = []
): InjuryPolicy {
  const policy: InjuryPolicy = { avoid: new Set(), modify: new Set() };
  for (const inj of injuries) {
    const action = injuryAction(inj);
    if (action === "avoid") policy.avoid.add(inj.body_area);
    else if (action === "modify") policy.modify.add(inj.body_area);
  }
  for (const a of restrictedAreas) if (isEnumValue(BODY_AREAS, a)) policy.avoid.add(a);
  for (const a of policy.avoid) policy.modify.delete(a);
  return policy;
}

/** Name-only signals for a movement whose stored pattern is missing or free-form. */
function patternAliases(pattern: string, name: string): string[] {
  const p = pattern.toLowerCase().replace(/[\s-]+/g, "_");
  const out = [p, inferMovementMeta(name).pattern];
  if (p.startsWith("core")) out.push("core");
  if (isMobilityPattern(p)) return [p];
  if (/bent.?over|barbell row|pendlay|t.?bar row/i.test(name)) out.push("horizontal_pull_bent");
  return out;
}

export function injuryActionForMovement(policy: InjuryPolicy, pattern: string, name = ""): InjuryAction {
  const names = patternAliases(pattern, name);
  const hits = (areas: Set<BodyArea>) =>
    [...areas].some((a) => BODY_AREA_CONFLICTS[a].some((blocked) => names.includes(blocked)));
  if (hits(policy.avoid)) return "avoid";
  return hits(policy.modify) ? "modify" : "clear";
}

/** Coverage groups held back because an area is on "avoid". */
export function suspendedGroups(policy: InjuryPolicy): Set<CoverageGroup> {
  return new Set([...policy.avoid].flatMap((a) => BODY_AREA_TO_GROUPS[a]));
}

/** The safe version of a movement on "modify": 20% lighter and no harder than RPE 6. */
export function modifySetsForInjury<T extends { load: number; rpe_target: number }>(
  sets: readonly T[],
  roundLoad: (load: number) => number = (n) => Math.floor(n / 2.5) * 2.5
): T[] {
  return sets.map((s) => ({
    ...s,
    load: s.load > 0 ? Math.min(s.load, roundLoad(s.load * MODIFIED_LOAD_FACTOR)) : 0,
    rpe_target: Math.min(s.rpe_target, MODIFIED_RPE_MAX)
  }));
}
export const MODIFIED_NOTE = "Lighter today: this area is rated 7-8. Stop if it gets worse.";
