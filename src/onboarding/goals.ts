import {
  ADDITIONAL_GOAL_TYPES,
  AESTHETIC_PRESETS,
  COVERAGE_GROUPS,
  GOAL_TYPES,
  isEnumValue,
  type AdditionalGoalType,
  type AestheticPreset,
  type CoverageGroup,
  type GoalType
} from "../db/enums.ts";
import type { GoalRecord } from "../db/schema.ts";

/** CL-39: maximum number of optional target muscle groups under Physique Goal. */
export const MAX_TARGET_MUSCLE_GROUPS = 2;

/**
 * Normalized goals shape shared by the Goals step UI, IndexedDB reads, backup export,
 * and the (future Phase 3) Grok prompt payload. Legacy records without the new
 * fields are upgraded in memory: priority_order starts with the stored goal_type,
 * additional_goals is empty, aesthetic_preset is null, target_muscle_groups is empty.
 */
export interface NormalizedGoals {
  goal_type: GoalType;
  priority_order: GoalType[];
  additional_goals: AdditionalGoalType[];
  aesthetic_preset: AestheticPreset | null;
  target_muscle_groups: CoverageGroup[];
  target_description: string | null;
}

export const DEFAULT_PRIORITY_ORDER: readonly GoalType[] = GOAL_TYPES;

export const GOAL_LABELS: Record<GoalType, string> = {
  strength: "Strength",
  hypertrophy: "Hypertrophy",
  endurance_general: "Endurance"
};

export const ADDITIONAL_GOAL_LABELS: Record<AdditionalGoalType, string> = {
  mobility: "Mobility",
  calisthenics: "Calisthenics",
  plyometrics: "Plyometrics"
};

export const AESTHETIC_PRESET_LABELS: Record<AestheticPreset, string> = {
  instagram_body: "Instagram body",
  beach_shred: "Beach-ready summer shred",
  athletic_toned: "Athletic toned build",
  body_recomposition: "Body recomposition"
};

/** CL-39: user-facing labels for the 10 canonical COVERAGE_GROUPS. */
export const COVERAGE_GROUP_LABELS: Record<CoverageGroup, string> = {
  chest: "Chest",
  upper_back_lats: "Back & Lats",
  shoulders: "Shoulders",
  biceps: "Biceps",
  triceps: "Triceps",
  quads: "Quads",
  hamstrings: "Hamstrings",
  glutes: "Glutes",
  calves: "Calves",
  core: "Core"
};

export function isValidPriorityOrder(value: unknown): value is GoalType[] {
  return (
    Array.isArray(value) &&
    value.length === GOAL_TYPES.length &&
    new Set(value).size === GOAL_TYPES.length &&
    value.every((g) => isEnumValue(GOAL_TYPES, g))
  );
}

/** Builds a full ranking that starts with the given goal and keeps the default order for the rest. */
export function priorityOrderFromPrimary(primary: GoalType): GoalType[] {
  return [primary, ...GOAL_TYPES.filter((g) => g !== primary)];
}

/** Parses a comma-separated ranking (from the Goals step form) into a validated order. */
export function parsePriorityOrder(raw: string): GoalType[] | null {
  const parts = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return isValidPriorityOrder(parts) ? parts : null;
}

export function normalizeAdditionalGoals(value: unknown): AdditionalGoalType[] {
  if (!Array.isArray(value)) return [];
  return ADDITIONAL_GOAL_TYPES.filter((g) => value.includes(g));
}

export function normalizeAestheticPreset(value: unknown): AestheticPreset | null {
  return isEnumValue(AESTHETIC_PRESETS, value) ? value : null;
}

/** CL-39: deduplicates and filters target muscle groups against COVERAGE_GROUPS, capped at 2. */
export function normalizeTargetMuscleGroups(value: unknown): CoverageGroup[] {
  if (!Array.isArray(value)) return [];
  return COVERAGE_GROUPS.filter((g) => value.includes(g)).slice(0, MAX_TARGET_MUSCLE_GROUPS);
}

export function normalizeGoalRecord(record: GoalRecord | null | undefined): NormalizedGoals {
  if (!record) {
    return {
      goal_type: DEFAULT_PRIORITY_ORDER[0]!,
      priority_order: [...DEFAULT_PRIORITY_ORDER],
      additional_goals: [],
      aesthetic_preset: null,
      target_muscle_groups: [],
      target_description: null
    };
  }
  const primary: GoalType = isEnumValue(GOAL_TYPES, record.goal_type) ? record.goal_type : "strength";
  const order = isValidPriorityOrder(record.priority_order)
    ? [...record.priority_order]
    : priorityOrderFromPrimary(primary);
  return {
    goal_type: order[0]!,
    priority_order: order,
    additional_goals: normalizeAdditionalGoals(record.additional_goals),
    aesthetic_preset: normalizeAestheticPreset(record.aesthetic_preset),
    target_muscle_groups: normalizeTargetMuscleGroups(record.target_muscle_groups),
    target_description: record.target_description ?? null
  };
}

/**
 * Goal block prepared for the Phase 3 Grok prompt payload (CL-20). Phase 3 is not
 * built yet; this is the single serializer it will call so ranked priorities,
 * additional goals, target muscle groups, and the physique preset reach Grok exactly as stored.
 */
export interface GoalPromptPayload {
  primary_goal: GoalType;
  priority_order: Array<{ rank: number; goal: GoalType; label: string }>;
  additional_goals: Array<{ goal: AdditionalGoalType; label: string }>;
  aesthetic_preset: { preset: AestheticPreset; label: string } | null;
  target_muscle_groups: Array<{ group: CoverageGroup; label: string }>;
  target_description: string | null;
}

export function buildGoalPromptPayload(record: GoalRecord | null | undefined): GoalPromptPayload {
  const g = normalizeGoalRecord(record);
  return {
    primary_goal: g.goal_type,
    priority_order: g.priority_order.map((goal, i) => ({ rank: i + 1, goal, label: GOAL_LABELS[goal] })),
    additional_goals: g.additional_goals.map((goal) => ({ goal, label: ADDITIONAL_GOAL_LABELS[goal] })),
    aesthetic_preset: g.aesthetic_preset
      ? { preset: g.aesthetic_preset, label: AESTHETIC_PRESET_LABELS[g.aesthetic_preset] }
      : null,
    target_muscle_groups: g.target_muscle_groups.map((group) => ({
      group,
      label: COVERAGE_GROUP_LABELS[group]
    })),
    target_description: g.target_description
  };
}
