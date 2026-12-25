import { normalizeMovementKey } from "../catalog/catalog.ts";
import type { CoverageGroup } from "../db/enums.ts";
import type { WorkoutPlanRecord } from "../db/schema.ts";
import type { WorkoutPlanPayload } from "./types.ts";

export interface MovementMeta {
  pattern: string;
  primary: CoverageGroup[];
  secondary: CoverageGroup[];
}

type Rule = [RegExp, string, CoverageGroup[], CoverageGroup[]];

/** First match wins, so specific isolation names come before the broad press / row / curl rules. */
const RULES: Rule[] = [
  [/stretch|mobility|cat cow|childs? pose|90 90|open book|wall slide|thoracic rotation|foam roll|pigeon|hip circle/, "mobility", ["core"], []],
  [/dead ?bug|plank|crunch|pallof|ab wheel|roll ?out|sit up|russian twist|wood ?chop|hollow|(leg|knee) raise|toe touch|side bend|v up|l sit|bird dog|mountain climber|suitcase|farmers?|carry/, "core", ["core"], []],
  [/leg curl|hamstring curl|nordic/, "leg_curl", ["hamstrings"], []],
  [/leg extension|knee extension/, "leg_extension", ["quads"], []],
  [/calf|calves/, "calves", ["calves"], []],
  [/reverse fly|rear delt|face pull|reverse pec|band pull apart/, "rear_delt", ["shoulders"], ["upper_back_lats"]],
  [/lateral raise|side raise|front raise|delt raise/, "shoulder_raise", ["shoulders"], []],
  [/upright row|shrug/, "shoulder_raise", ["shoulders"], ["upper_back_lats"]],
  [/tricep|push ?down|skull|kickback|close grip (bench|push)/, "triceps", ["triceps"], []],
  [/lunge|split squat|step up|bulgarian/, "lunge", ["quads", "glutes"], ["hamstrings"]],
  [/hip abduction|hip adduction|clamshell/, "hip_accessory", ["glutes"], []],
  [/deadlift|\brdl\b|hinge|bridge|hip thrust|good morning|back extension|hyperextension|reverse hyper|swing|superman/, "hinge", ["hamstrings", "glutes"], []],
  [/squat|leg press|hack|box jump|jump/, "squat", ["quads", "glutes"], []],
  [/pike|overhead press|shoulder press|military|arnold|push press|landmine press/, "vertical_push", ["shoulders"], ["triceps"]],
  [/bench|floor press|push up|chest|fly|flye|crossover|\bdip|incline .*press|decline .*press/, "horizontal_push", ["chest"], ["triceps", "shoulders"]],
  [/pull ?down|pull up|chin up|pullover/, "vertical_pull", ["upper_back_lats"], ["biceps"]],
  [/\brows?\b/, "horizontal_pull", ["upper_back_lats"], ["biceps"]],
  [/curl|bicep/, "biceps", ["biceps"], []],
  [/press/, "vertical_push", ["shoulders"], ["triceps"]]
];

/** Lowercase words separated by single spaces, for matching a movement name or key against patterns. */
export function normalizeMovementText(value: string): string {
  return String(value ?? "")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** Name-based muscle tagging, used only when a movement has no stored muscle groups. */
export function inferMovementMeta(name: string): MovementMeta {
  const n = normalizeMovementKey(String(name ?? "").replace(/['’]/g, "").replace(/_/g, " "));
  for (const [re, pattern, primary, secondary] of RULES) {
    if (re.test(n)) return { pattern, primary: [...primary], secondary: [...secondary] };
  }
  return { pattern: "other", primary: [], secondary: [] };
}

export function isMobilityPattern(pattern: string | null | undefined): boolean {
  return /mobility|stretch/i.test(pattern ?? "");
}

export function isMobilityMovement(name: string, pattern?: string | null): boolean {
  return isMobilityPattern(pattern) || inferMovementMeta(name).pattern === "mobility";
}

/** Muscle groups recorded on past plans, keyed by movement. The newest plan wins. */
export function movementMetaFromPlans(plans: readonly WorkoutPlanRecord[]): Map<string, MovementMeta> {
  const out = new Map<string, MovementMeta>();
  for (const p of [...plans].sort((a, b) => a.date.localeCompare(b.date))) {
    const exercises = (p.plan_json as WorkoutPlanPayload | null)?.exercises;
    for (const ex of Array.isArray(exercises) ? exercises : []) {
      if (!ex || !Array.isArray(ex.primary_groups) || ex.primary_groups.length === 0) continue;
      out.set(normalizeMovementKey(ex.movement_key || ex.movement_name), {
        pattern: ex.movement_pattern ?? "",
        primary: ex.primary_groups,
        secondary: ex.secondary_groups ?? []
      });
    }
  }
  return out;
}

/** True when a plan is only stretching or recovery work and must not count as training. */
export function isStretchOnlyPlan(plan: WorkoutPlanPayload | null | undefined): boolean {
  if (!plan) return false;
  if (plan.day_kind === "rest" || plan.today_target === "stretching") return true;
  return (
    (plan.session_type === "mobility" || plan.session_type === "recovery") &&
    plan.today_target !== "core" &&
    (plan.hard_groups ?? []).length === 0
  );
}
