import type { CoverageGroup, FallbackSlot, TodayTarget } from "../db/enums.ts";
import type { DayKind } from "../db/enums.ts";

/** CL-52: canonical training split registry keyed by available training days per week (3..6). */

export type SplitDayCount = 3 | 4 | 5 | 6;
export type Weekday = "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun";

export const ADAPTIVE_SPLIT_KEY = "adaptive";

export interface SplitDayEntry {
  day_label: string;
  day_kind: DayKind;
  today_target: TodayTarget | null;
  fallback_slot: FallbackSlot;
  hard_groups: CoverageGroup[];
}

export interface SplitDefinition {
  key: string;
  label: string;
  description: string;
  days_per_week: SplitDayCount;
  is_default: boolean;
  /** Monday → Sunday template (7 entries). Empty for "adaptive" (Grok chooses). */
  day_template: Array<SplitDayEntry & { weekday: Weekday }>;
}

type Entry = SplitDayEntry;

const REST: Entry = {
  day_label: "Rest Day",
  day_kind: "rest",
  today_target: "stretching",
  fallback_slot: "full body",
  hard_groups: []
};

const PUSH: Entry = {
  day_label: "Push (Chest, Shoulders, Triceps)",
  day_kind: "training",
  today_target: "push",
  fallback_slot: "push",
  hard_groups: ["chest", "shoulders", "triceps"]
};
const PULL: Entry = {
  day_label: "Pull (Back & Biceps)",
  day_kind: "training",
  today_target: "pull",
  fallback_slot: "pull",
  hard_groups: ["upper_back_lats", "biceps"]
};
const LEGS: Entry = {
  day_label: "Legs & Core",
  day_kind: "training",
  today_target: "legs",
  fallback_slot: "legs",
  hard_groups: ["quads", "hamstrings", "glutes", "calves", "core"]
};
const UPPER: Entry = {
  day_label: "Upper Body",
  day_kind: "training",
  today_target: "push",
  fallback_slot: "upper",
  hard_groups: ["chest", "upper_back_lats", "shoulders"]
};
const LOWER: Entry = {
  day_label: "Lower Body & Core",
  day_kind: "training",
  today_target: "legs",
  fallback_slot: "lower",
  hard_groups: ["quads", "hamstrings", "glutes", "calves", "core"]
};
// CL-52 / V24: 3-day Full Body alternates hard_groups so no group is hit hard twice within 2 full days.
const FULL_BODY: Entry = {
  day_label: "Full Body A",
  day_kind: "training",
  today_target: null,
  fallback_slot: "full body",
  hard_groups: ["quads", "chest"]
};
const FULL_BODY_B: Entry = {
  ...FULL_BODY,
  day_label: "Full Body B",
  hard_groups: ["hamstrings", "upper_back_lats"]
};
const FULL_BODY_C: Entry = {
  ...FULL_BODY,
  day_label: "Full Body C",
  hard_groups: ["glutes", "shoulders", "calves", "core"]
};
// V24: these follow a Legs/Lower day, so only core/calves are hard here.
const GOAL_FOCUS_LIGHT: Entry = {
  day_label: "Goal Focus (Plyo / Calisthenics)",
  day_kind: "training",
  today_target: null,
  fallback_slot: "full body",
  hard_groups: ["core", "calves"]
};
const FULL_BODY_LIGHT: Entry = {
  day_label: "Full Body (Light / Pump)",
  day_kind: "training",
  today_target: null,
  fallback_slot: "full body",
  hard_groups: ["core", "calves"]
};
// Legs day whose following day hits core/calves hard: core/calves are light on this day.
const LEGS_NO_CORE_CALVES: Entry = {
  ...{day_label: "Legs", day_kind: "training", today_target: "legs", fallback_slot: "legs"},
  hard_groups: ["quads", "hamstrings", "glutes"]
};
const FULL_UPPER: Entry = {
  day_label: "Full Body (Upper Focus)",
  day_kind: "training",
  today_target: null,
  fallback_slot: "upper",
  hard_groups: ["chest", "upper_back_lats", "shoulders"]
};
const GOAL_FOCUS_LOWER: Entry = {
  day_label: "Goal Focus (Plyo / Calisthenics)",
  day_kind: "training",
  today_target: null,
  fallback_slot: "lower",
  hard_groups: ["glutes", "calves", "core"]
};
// CL-55: dedicated Core & Mobility day (counts as a training day; core only as hard group).
const CORE_MOBILITY: Entry = {
  day_label: "Core & Mobility",
  day_kind: "training",
  today_target: "core",
  fallback_slot: "full body",
  hard_groups: ["core"]
};
const FULL_BODY_BALANCED: Entry = {
  day_label: "Full Body (Light / Balanced)",
  day_kind: "training",
  today_target: null,
  fallback_slot: "full body",
  hard_groups: ["chest", "upper_back_lats"]
};
const CHEST: Entry = {
  day_label: "Chest",
  day_kind: "training",
  today_target: "push",
  fallback_slot: "push",
  hard_groups: ["chest"]
};
const BACK: Entry = {
  day_label: "Back",
  day_kind: "training",
  today_target: "pull",
  fallback_slot: "pull",
  hard_groups: ["upper_back_lats", "biceps"]
};
const SHOULDERS: Entry = {
  day_label: "Shoulders",
  day_kind: "training",
  today_target: "push",
  fallback_slot: "upper",
  hard_groups: ["shoulders"]
};
const ARMS_CORE: Entry = {
  day_label: "Arms & Core",
  day_kind: "training",
  today_target: "pull",
  fallback_slot: "upper",
  hard_groups: ["biceps", "triceps", "core"]
};

export const WEEKDAYS: Weekday[] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

interface RawSplit {
  key: string;
  label: string;
  description: string;
  week?: Entry[];
}

const RAW: Record<SplitDayCount, RawSplit[]> = {
  3: [
    {
      key: "ppl_3",
      label: "Push / Pull / Legs (PPL)",
      description: "Mon: Push, Wed: Pull, Fri: Legs",
      week: [PUSH, REST, PULL, REST, LEGS, REST, REST]
    },
    {
      key: "full_body_3",
      label: "Full Body (3×/wk)",
      description: "Mon/Wed/Fri: Full Body A/B/C",
      week: [FULL_BODY, REST, FULL_BODY_B, REST, FULL_BODY_C, REST, REST]
    },
    {
      key: ADAPTIVE_SPLIT_KEY,
      label: "Let Grok Decide",
      description: "Grok picks the day pattern from your goals, recovery, and history."
    }
  ],
  4: [
    {
      key: "ppl_fb_4",
      label: "PPL + Full Body",
      description: "Mon: Push, Tue: Pull, Thu: Legs, Fri: Full Body (Light / Pump)",
      week: [PUSH, PULL, REST, LEGS_NO_CORE_CALVES, FULL_BODY_LIGHT, REST, REST]
    },
    {
      key: "ppl_goal_4",
      label: "PPL + Goal Focus (Plyo / Calisthenics)",
      description: "Mon: Push, Tue: Pull, Thu: Legs, Fri: Goal Focus (Plyo / Calisthenics / Conditioning)",
      week: [PUSH, PULL, REST, LEGS_NO_CORE_CALVES, GOAL_FOCUS_LIGHT, REST, REST]
    },
    {
      key: "ppl_core_4",
      label: "PPL + Core & Mobility",
      description: "Mon: Push, Tue: Pull, Thu: Legs, Fri: Core & Mobility",
      week: [PUSH, PULL, REST, LEGS_NO_CORE_CALVES, CORE_MOBILITY, REST, REST]
    },
    {
      key: "upper_lower_4",
      label: "Upper / Lower (2×/wk)",
      description: "Mon: Upper A, Tue: Lower A, Thu: Upper B, Fri: Lower B",
      week: [
        { ...UPPER, day_label: "Upper A" },
        { ...LOWER, day_label: "Lower A" },
        REST,
        { ...UPPER, day_label: "Upper B" },
        { ...LOWER, day_label: "Lower B" },
        REST,
        REST
      ]
    },
    {
      key: ADAPTIVE_SPLIT_KEY,
      label: "Let Grok Decide",
      description: "Grok picks the day pattern from your goals, recovery, and history."
    }
  ],
  5: [
    {
      key: "ppl_ul_5",
      label: "PPL + Upper / Lower",
      description: "Mon: Push, Tue: Pull, Wed: Legs, Fri: Upper, Sat: Lower",
      week: [PUSH, PULL, LEGS, REST, UPPER, LOWER, REST]
    },
    {
      key: "ppl_fb_goal_5",
      label: "PPL + Full Body + Goal Focus",
      description: "Mon: Push, Tue: Pull, Wed: Legs, Fri: Full Body (Upper Focus), Sat: Goal Focus",
      week: [PUSH, PULL, LEGS, REST, FULL_UPPER, GOAL_FOCUS_LOWER, REST]
    },
    {
      key: "ppl_fb_core_5",
      label: "PPL + Full Body + Core & Mobility",
      description: "Mon: Push, Tue: Pull, Wed: Legs, Fri: Full Body (Light / Balanced), Sat: Core & Mobility",
      week: [PUSH, PULL, LEGS, REST, FULL_BODY_BALANCED, CORE_MOBILITY, REST]
    },
    {
      key: "bro_5",
      label: "Body-Part Split",
      description: "Mon: Chest, Tue: Back, Wed: Legs, Fri: Shoulders, Sat: Arms & Core",
      week: [CHEST, BACK, LEGS, REST, SHOULDERS, ARMS_CORE, REST]
    },
    {
      key: ADAPTIVE_SPLIT_KEY,
      label: "Let Grok Decide",
      description: "Grok picks the day pattern from your goals, recovery, and history."
    }
  ],
  6: [
    {
      key: "ppl_2x_6",
      label: "Push / Pull / Legs (2×/wk)",
      description: "Mon–Sat: Push, Pull, Legs, Push, Pull, Legs",
      week: [PUSH, PULL, LEGS, PUSH, PULL, LEGS, REST]
    },
    {
      key: ADAPTIVE_SPLIT_KEY,
      label: "Let Grok Decide",
      description: "Grok picks the day pattern from your goals, recovery, and history."
    }
  ]
};

export function normalizeSplitDayCount(value: number | null | undefined): SplitDayCount {
  if (typeof value !== "number" || !Number.isFinite(value)) return 3;
  const rounded = Math.round(value);
  if (rounded <= 3) return 3;
  if (rounded >= 6) return 6;
  return rounded as 4 | 5;
}

function buildDefinition(days: SplitDayCount, raw: RawSplit, index: number): SplitDefinition {
  return {
    key: raw.key,
    label: raw.label,
    description: raw.description,
    days_per_week: days,
    is_default: index === 0,
    day_template: raw.week ? raw.week.map((e, i) => ({ ...e, weekday: WEEKDAYS[i]! })) : []
  };
}

const REGISTRY: Record<SplitDayCount, SplitDefinition[]> = {
  3: RAW[3].map((r, i) => buildDefinition(3, r, i)),
  4: RAW[4].map((r, i) => buildDefinition(4, r, i)),
  5: RAW[5].map((r, i) => buildDefinition(5, r, i)),
  6: RAW[6].map((r, i) => buildDefinition(6, r, i))
};

/** Split options offered for a given training-days-per-week selection (first = default). */
export function getSplitOptionsForDays(days: number | null | undefined): SplitDefinition[] {
  return REGISTRY[normalizeSplitDayCount(days)];
}

export function getDefaultSplitKey(days: number | null | undefined): string {
  return getSplitOptionsForDays(days)[0]!.key;
}

/** Returns a split key valid for this day count; falls back to the day count's default. */
export function resolvePreferredSplit(
  days: number | null | undefined,
  savedKey: string | null | undefined
): string {
  const options = getSplitOptionsForDays(days);
  if (savedKey && options.some((o) => o.key === savedKey)) return savedKey;
  return options[0]!.key;
}

export function getSplitDefinition(
  days: number | null | undefined,
  savedKey: string | null | undefined
): SplitDefinition {
  const key = resolvePreferredSplit(days, savedKey);
  return getSplitOptionsForDays(days).find((o) => o.key === key)!;
}

/**
 * When the day count changes, keep "Let Grok Decide" if it was chosen; otherwise
 * switch to the new day count's default split.
 */
export function splitAfterDaysChange(
  newDays: number | null | undefined,
  previousKey: string | null | undefined
): string {
  if (previousKey === ADAPTIVE_SPLIT_KEY) return ADAPTIVE_SPLIT_KEY;
  return getDefaultSplitKey(newDays);
}

/** Monday→Sunday template used for the offline skeleton (adaptive uses the day count default). */
export function getSkeletonTemplateForSplit(
  days: number | null | undefined,
  savedKey: string | null | undefined
): Array<SplitDayEntry & { weekday: Weekday }> {
  const def = getSplitDefinition(days, savedKey);
  if (def.day_template.length === 7) return def.day_template;
  return getSplitOptionsForDays(days)[0]!.day_template;
}
