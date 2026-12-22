import type { CoverageGroup, FallbackSlot, TodayTarget } from "../db/enums.ts";
import type { DayKind } from "../db/enums.ts";

/**
 * CL-52 (revised): Push / Pull / Legs is the single primary skeleton for every day count.
 *   3 days  PPL                    (nothing to choose)
 *   4 days  PPL + a Day 4 add-on
 *   5 days  PPL + Day 4 and Day 5 add-ons
 *   6 days  PPL twice a week       (nothing to choose)
 * profile.preferred_split stores one key: "ppl_3", "ppl_4:<addon>", "ppl_5:<addon>+<addon>",
 * or "ppl_2x_6". Older keys are mapped by resolvePreferredSplit.
 */

export type SplitDayCount = 3 | 4 | 5 | 6;
export type Weekday = "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun";

export const SPLIT_ADDONS = ["full_body", "core_mobility", "calisthenics", "cardio", "grok"] as const;
export type SplitAddon = (typeof SPLIT_ADDONS)[number];

export const SPLIT_ADDON_LABELS: Record<SplitAddon, string> = {
  full_body: "Full Body",
  core_mobility: "Core & Mobility",
  calisthenics: "Calisthenics",
  cardio: "Cardio",
  grok: "Let Grok Decide"
};

export interface SplitDayEntry {
  day_label: string;
  day_kind: DayKind;
  today_target: TodayTarget | null;
  fallback_slot: FallbackSlot;
  hard_groups: CoverageGroup[];
  light_groups: CoverageGroup[];
  /** Short session name, e.g. "Push". */
  short_label?: string;
  /** Set on Day 4 / Day 5 add-on days. */
  addon?: SplitAddon;
}

export interface SplitDefinition {
  key: string;
  label: string;
  description: string;
  days_per_week: SplitDayCount;
  addons: SplitAddon[];
  /** Monday → Sunday template (7 entries). */
  day_template: Array<SplitDayEntry & { weekday: Weekday }>;
}

type Entry = SplitDayEntry;

const REST: Entry = {
  day_label: "Rest Day",
  day_kind: "rest",
  today_target: "stretching",
  fallback_slot: "full body",
  hard_groups: [],
  light_groups: []
};
const PUSH: Entry = {
  day_label: "Push (Chest, Shoulders, Triceps)",
  short_label: "Push",
  day_kind: "training",
  today_target: "push",
  fallback_slot: "push",
  hard_groups: ["chest", "shoulders", "triceps"],
  light_groups: []
};
const PULL: Entry = {
  day_label: "Pull (Back & Biceps)",
  short_label: "Pull",
  day_kind: "training",
  today_target: "pull",
  fallback_slot: "pull",
  hard_groups: ["upper_back_lats", "biceps"],
  light_groups: []
};
// Rule 12: core is light on leg days, never hard.
const LEGS: Entry = {
  day_label: "Legs & Core",
  short_label: "Legs",
  day_kind: "training",
  today_target: "legs",
  fallback_slot: "legs",
  hard_groups: ["quads", "hamstrings", "glutes", "calves"],
  light_groups: ["core"]
};

type AddonShape = Omit<Entry, "hard_groups" | "light_groups" | "addon">;
const FULL_BODY_LIGHT: CoverageGroup[] = [
  "chest", "upper_back_lats", "shoulders", "biceps", "triceps", "quads", "hamstrings", "glutes", "core"
];
const trainingShape = (day_label: string, fallback_slot: FallbackSlot, today_target: TodayTarget | null = null): AddonShape => ({
  day_label,
  day_kind: "training",
  today_target,
  fallback_slot
});

/**
 * Add-on days, as choices in order of preference. The first choice whose hard groups all sit at
 * least two full days from the other sessions wins, so moving days around can never break the gap.
 */
const ADDON_CHOICES: Record<SplitAddon, Array<{ shape: AddonShape; hard: CoverageGroup[]; light: CoverageGroup[] }>> = {
  full_body: [
    { shape: trainingShape("Full Body (Upper Focus)", "upper"), hard: ["chest", "upper_back_lats"], light: FULL_BODY_LIGHT },
    { shape: trainingShape("Full Body (Lower Focus)", "lower"), hard: ["quads", "hamstrings", "glutes"], light: [...FULL_BODY_LIGHT, "calves"] },
    { shape: trainingShape("Full Body (Light)", "full body"), hard: [], light: FULL_BODY_LIGHT }
  ],
  core_mobility: [
    { shape: trainingShape("Core & Mobility", "full body", "core"), hard: ["core"], light: [] },
    { shape: trainingShape("Core & Mobility", "full body", "core"), hard: [], light: ["core"] }
  ],
  calisthenics: [
    { shape: trainingShape("Calisthenics", "upper"), hard: ["chest", "upper_back_lats"], light: ["shoulders", "biceps", "triceps", "quads", "core"] },
    { shape: trainingShape("Calisthenics", "upper"), hard: ["upper_back_lats", "core"], light: ["chest", "shoulders", "biceps", "triceps", "quads"] },
    { shape: trainingShape("Calisthenics", "upper"), hard: ["core"], light: ["chest", "upper_back_lats", "shoulders", "biceps", "triceps", "quads"] },
    { shape: trainingShape("Calisthenics", "upper"), hard: [], light: ["chest", "upper_back_lats", "shoulders", "biceps", "triceps", "quads", "core"] }
  ],
  cardio: [
    { shape: { day_label: "Cardio", day_kind: "cardio_only", today_target: null, fallback_slot: "full body" }, hard: [], light: [] }
  ],
  grok: [{ shape: trainingShape("Let Grok Decide", "full body"), hard: [], light: [] }]
};

export const WEEKDAYS: Weekday[] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

/** Days between two weekdays, counting the Sunday to Monday wrap. */
export function fullDaysBetweenWeekdays(i: number, j: number): number {
  const d = Math.abs(i - j);
  return Math.min(d, 7 - d) - 1;
}
export const HARD_GAP_DAYS = 2;

const DEFAULT_ADDONS: Record<4 | 5, SplitAddon[]> = {
  4: ["full_body"],
  5: ["full_body", "core_mobility"]
};

/** Keys saved before PPL became the only primary split. */
const LEGACY_ADDONS: Record<string, SplitAddon[]> = {
  ppl_fb_4: ["full_body"],
  ppl_goal_4: ["calisthenics"],
  ppl_core_4: ["core_mobility"],
  ppl_fb_goal_5: ["full_body", "calisthenics"],
  ppl_fb_core_5: ["full_body", "core_mobility"],
  adaptive: ["grok", "grok"]
};

export function hasSplitChoice(days: number | null | undefined): boolean {
  const n = normalizeSplitDayCount(days);
  return n === 4 || n === 5;
}

export function addonCountForDays(days: number | null | undefined): 0 | 1 | 2 {
  const n = normalizeSplitDayCount(days);
  return n === 4 ? 1 : n === 5 ? 2 : 0;
}

export function buildSplitKey(days: number | null | undefined, addons: readonly SplitAddon[] = []): string {
  const n = normalizeSplitDayCount(days);
  if (n === 3) return "ppl_3";
  if (n === 6) return "ppl_2x_6";
  const defaults = DEFAULT_ADDONS[n];
  return "ppl_" + n + ":" + defaults.map((d, i) => addons[i] ?? d).join("+");
}

/** Add-ons held in a stored key (current or older format), or null when the key names none. */
export function parseSplitAddons(key: string | null | undefined): SplitAddon[] | null {
  if (!key) return null;
  const legacy = LEGACY_ADDONS[key];
  if (legacy) return [...legacy];
  const m = /^ppl_[45]:([a-z_+]+)$/.exec(key);
  if (!m) return null;
  const parts = m[1]!.split("+");
  return parts.every((p) => (SPLIT_ADDONS as readonly string[]).includes(p)) ? (parts as SplitAddon[]) : null;
}

/** All values a preferred_split may hold for a day count. */
export function validSplitKeys(days: number | null | undefined): string[] {
  const count = addonCountForDays(days);
  if (count === 0) return [buildSplitKey(days)];
  if (count === 1) return SPLIT_ADDONS.map((a) => buildSplitKey(days, [a]));
  return SPLIT_ADDONS.flatMap((a) => SPLIT_ADDONS.map((b) => buildSplitKey(days, [a, b])));
}

export function normalizeSplitDayCount(value: number | null | undefined): SplitDayCount {
  if (typeof value !== "number" || !Number.isFinite(value)) return 3;
  const rounded = Math.round(value);
  if (rounded <= 3) return 3;
  if (rounded >= 6) return 6;
  return rounded as 4 | 5;
}

export function getDefaultSplitKey(days: number | null | undefined): string {
  return buildSplitKey(days);
}

/**
 * Returns the split key valid for this day count. Existing add-on choices carry over;
 * retired primary splits (Full Body 3×, Upper/Lower, Body-Part) become PPL plus defaults.
 */
export function resolvePreferredSplit(
  days: number | null | undefined,
  savedKey: string | null | undefined
): string {
  return buildSplitKey(days, parseSplitAddons(savedKey) ?? []);
}

/** Where each session falls. Entry N is the weekday of session N (Push, Pull, Legs, then the rest). */
export type WeekdayLayout = Weekday[];

export interface SchedulePreferences {
  targets?: readonly CoverageGroup[] | null;
  /** The user's own day placement. Null or invalid means automatic. */
  layout?: readonly string[] | null;
}

const PULL_GROUPS: CoverageGroup[] = ["upper_back_lats", "biceps"];
const LEG_GROUPS: CoverageGroup[] = ["quads", "hamstrings", "glutes", "calves"];

/**
 * Automatic weekdays. On 3 days they move with the target muscles so that each target fits two
 * hard sessions with two full days between them, in both directions around the week.
 */
export function automaticLayout(
  days: number | null | undefined,
  targets?: readonly CoverageGroup[] | null
): WeekdayLayout {
  const n = normalizeSplitDayCount(days);
  if (n === 4) return ["mon", "tue", "thu", "fri"];
  if (n === 5) return ["mon", "tue", "wed", "fri", "sat"];
  if (n === 6) return ["mon", "tue", "wed", "thu", "fri", "sat"];
  const has = (groups: CoverageGroup[]) => (targets ?? []).some((t) => groups.includes(t));
  const pull = has(PULL_GROUPS);
  const legs = has(LEG_GROUPS);
  if (pull && legs) return ["mon", "wed", "sat"];
  // Core pairs Push with Pull here, which keeps it off the leg day.
  if (pull || (has(["core"]) && !legs)) return ["mon", "thu", "sat"];
  return ["mon", "wed", "fri"];
}

/** Session names in layout order, for the day-placement controls. */
export function sessionNames(days: number | null | undefined, savedKey: string | null | undefined): string[] {
  const n = normalizeSplitDayCount(days);
  if (n === 6) return ["Push", "Pull", "Legs", "Push (2nd)", "Pull (2nd)", "Legs (2nd)"];
  const addons = parseSplitAddons(resolvePreferredSplit(n, savedKey)) ?? [];
  return ["Push", "Pull", "Legs", ...addons.map((a, i) => "Day " + (i + 4) + ": " + SPLIT_ADDON_LABELS[a])];
}

/** Null when the placement works, otherwise a sentence that says what to change. */
export function layoutProblem(days: number | null | undefined, layout: readonly string[]): string | null {
  const n = normalizeSplitDayCount(days);
  if (layout.length !== n || layout.some((d) => !(WEEKDAYS as string[]).includes(d))) {
    return "Choose a weekday for each of your " + n + " sessions.";
  }
  if (new Set(layout).size !== n) return "Each session needs its own day.";
  if (n === 6) {
    const names = ["Push", "Pull", "Legs"];
    for (let i = 0; i < 3; i++) {
      const gap = fullDaysBetweenWeekdays(
        WEEKDAYS.indexOf(layout[i] as Weekday),
        WEEKDAYS.indexOf(layout[i + 3] as Weekday)
      );
      if (gap < HARD_GAP_DAYS) {
        return "The two " + names[i] + " days need at least " + HARD_GAP_DAYS + " full days between them.";
      }
    }
  }
  return null;
}

function resolveLayout(n: SplitDayCount, prefs: SchedulePreferences | undefined): WeekdayLayout {
  const own = prefs?.layout;
  if (own && layoutProblem(n, own) === null) return [...own] as WeekdayLayout;
  return automaticLayout(n, prefs?.targets);
}

function buildWeek(n: SplitDayCount, addons: readonly SplitAddon[], prefs?: SchedulePreferences): Entry[] {
  const layout = resolveLayout(n, prefs);
  const week: Entry[] = WEEKDAYS.map(() => REST);
  const place = (i: number, entry: Entry) => {
    week[WEEKDAYS.indexOf(layout[i]!)] = entry;
  };
  place(0, PUSH);
  place(1, PULL);
  place(2, LEGS);
  if (n === 6) {
    place(3, PUSH);
    place(4, PULL);
    place(5, LEGS);
  }
  addons.forEach((addon, i) => {
    const at = WEEKDAYS.indexOf(layout[3 + i]!);
    const clear = (g: CoverageGroup) =>
      week.every((d, k) => !d.hard_groups.includes(g) || fullDaysBetweenWeekdays(k, at) >= HARD_GAP_DAYS);
    const choices = ADDON_CHOICES[addon];
    const pick = choices.find((c) => c.hard.every(clear)) ?? choices[choices.length - 1]!;
    week[at] = {
      ...pick.shape,
      hard_groups: [...pick.hard],
      light_groups: pick.light.filter((g) => !pick.hard.includes(g)),
      short_label: SPLIT_ADDON_LABELS[addon],
      addon
    };
  });
  return week;
}

const WEEKDAY_SHORT: Record<Weekday, string> = {
  mon: "Mon", tue: "Tue", wed: "Wed", thu: "Thu", fri: "Fri", sat: "Sat", sun: "Sun"
};

export function getSplitDefinition(
  days: number | null | undefined,
  savedKey: string | null | undefined,
  prefs?: SchedulePreferences
): SplitDefinition {
  const n = normalizeSplitDayCount(days);
  const key = resolvePreferredSplit(n, savedKey);
  const addons = parseSplitAddons(key) ?? [];
  const week = buildWeek(n, addons, prefs);
  const label =
    n === 3
      ? "Push / Pull / Legs (PPL)"
      : n === 6
        ? "Double PPL (2×/wk)"
        : "PPL + " + addons.map((a) => SPLIT_ADDON_LABELS[a]).join(" + ");
  return {
    key,
    label,
    description: week
      .map((e, i) => (e.short_label ? WEEKDAY_SHORT[WEEKDAYS[i]!] + ": " + e.short_label : null))
      .filter(Boolean)
      .join(", "),
    days_per_week: n,
    addons,
    day_template: week.map((e, i) => ({
      ...e,
      hard_groups: [...e.hard_groups],
      light_groups: [...e.light_groups],
      weekday: WEEKDAYS[i]!
    }))
  };
}

/** Monday→Sunday template for the offline skeleton; "Let Grok Decide" days use the default add-on. */
export function getSkeletonTemplateForSplit(
  days: number | null | undefined,
  savedKey: string | null | undefined,
  prefs?: SchedulePreferences
): Array<SplitDayEntry & { weekday: Weekday }> {
  const n = normalizeSplitDayCount(days);
  const addons = parseSplitAddons(resolvePreferredSplit(n, savedKey)) ?? [];
  const offline =
    n === 4 || n === 5 ? addons.map((a, i) => (a === "grok" ? DEFAULT_ADDONS[n][i]! : a)) : [];
  const chosen = getSplitDefinition(n, savedKey, prefs).day_template;
  return getSplitDefinition(n, buildSplitKey(n, offline), prefs).day_template.map((d, i) =>
    chosen[i]!.addon === "grok" ? { ...d, addon: "grok" as const } : d
  );
}

/** The PPL sessions, for choosing what a user-added day should train. */
export const PPL_SESSIONS: readonly SplitDayEntry[] = [PUSH, PULL, LEGS];
export const REST_ENTRY: SplitDayEntry = REST;
export const CORE_MOBILITY_ENTRY: SplitDayEntry = {
  ...ADDON_CHOICES.core_mobility[0]!.shape,
  hard_groups: ["core"],
  light_groups: [],
  short_label: "Core & Mobility"
};
