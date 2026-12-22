import { afterEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { FitnessDb } from "../db/client.ts";
import { DB_NAME } from "../db/schema.ts";
import { COVERAGE_GROUPS, type CoverageGroup } from "../db/enums.ts";
import { getEffectiveParameters, seedParametersAndProfile } from "../parameters/engine.ts";
import { loadEquipmentPreset } from "../equipment/homeGymPreset.ts";
import { renderPromptP2 } from "./prompt.ts";
import { buildGrokRequestPayload, type GrokRequestPayload } from "./requestBuilder.ts";
import { validateGrokResponse } from "./validators.ts";
import type { GrokResponsePayload } from "./config.ts";

const MON = "2026-12-14";
const FRI = "2026-12-18";
type Wd = "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun";
const WEEK: Wd[] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

interface DaySpec {
  label: string;
  hard: CoverageGroup[];
  leg?: boolean;
}

// Grok Adaptive 4-day week where Grok chose to make Friday a dedicated Core & Mobility day.
// Legs on Thursday leaves core out of hard_groups so the Friday core day keeps the 2-full-day gap.
const ADAPTIVE_CORE_WEEK: Partial<Record<Wd, DaySpec>> = {
  mon: { label: "Push (Chest, Shoulders, Triceps)", hard: ["chest", "shoulders", "triceps"] },
  tue: { label: "Pull (Back & Biceps)", hard: ["upper_back_lats", "biceps"] },
  thu: { label: "Legs", hard: ["quads", "hamstrings", "glutes", "calves"], leg: true },
  fri: { label: "Core & Mobility", hard: ["core"] }
};

function coreEx(name: string, order: number, equipment: string[], pattern = "core", category = "accessory") {
  const bodyweight = equipment.includes("bodyweight");
  return {
    movement_name: name,
    movement_key: name.toLowerCase(),
    exercise_order: order,
    category,
    movement_pattern: pattern,
    equipment_used: equipment,
    primary_groups: ["core"],
    secondary_groups: [],
    unilateral: false,
    note: null,
    sets: [1, 2].map((n) => ({
      set_number: n,
      set_type: "working",
      rep_min: 10,
      rep_max: 15,
      load: 0,
      load_basis: bodyweight ? "bodyweight" : "total",
      rest_sec: 45,
      rpe_target: 6
    }))
  };
}

function grokChosenCoreDayResponse(
  req: GrokRequestPayload,
  week: Partial<Record<Wd, DaySpec>> = ADAPTIVE_CORE_WEEK
): GrokResponsePayload {
  const todayWd = req.generated_for.weekday as Wd;
  const today = week[todayWd];
  const isCoreDay = today?.label === "Core & Mobility";
  const trainingDays = WEEK.filter((wd) => week[wd]).length;
  return {
    schema_version: "resp-2",
    request_id: req.request_id,
    rulebook_version: req.system.rulebook.rulebook_version,
    methodology_version: req.system.methodology.methodology_version,
    parameters_version: req.parameters.version,
    day: req.generated_for.day,
    session_type: isCoreDay ? "mobility" : today ? "hypertrophy" : "rest",
    day_label: today ? today.label : "Rest",
    day_kind: today ? "training" : "rest",
    today_groups: { hard_groups: today?.hard ?? [], light_groups: [], leg_focused: Boolean(today?.leg) },
    weekly_plan: {
      week_start: req.weekly_plan_context.week_start,
      days_per_week: trainingDays,
      split: "ppl_4:grok",
      reason: "Recovery and schedule left room, so Friday became a dedicated Core & Mobility day.",
      days: WEEK.map((wd) => {
        const spec = week[wd];
        return {
          weekday: wd,
          day_label: spec ? spec.label : "Rest Day",
          day_kind: spec ? "training" : "rest",
          hard_groups: spec ? spec.hard : [],
          light_groups: [],
          leg_focused: Boolean(spec?.leg),
          core_addon: spec?.label === "Core & Mobility" ? "light" : "none",
          core_movement: spec?.label === "Core & Mobility" ? "anti_rotation" : null,
          warmup:
            spec && spec.label !== "Core & Mobility" ? { equipment_name: "Rogue Echo Rower", minutes: 5 } : null,
          cardio: null,
          user_extra_day: false,
          user_removed_day: false
        };
      })
    },
    cardio_session: null,
    warmup: null,
    weekly_coverage: COVERAGE_GROUPS.map((g) => ({
      muscle_group: g,
      stimulus: "primary",
      grok_assessment: "covered",
      note: null
    })),
    cardio_note: null,
    day_count_proposal: null,
    recovery_call: { level: "green", reason: "OK", deload: false },
    week_concern: null,
    recovery_override: null,
    flag_response: null,
    est_minutes: today ? 40 : 1,
    exercises: isCoreDay
      ? [
          coreEx("Cable Pallof Press", 1, ["Rogue FM-6 Twin Stack Functional Trainer"]),
          coreEx("Hanging Knee Raise", 2, ["bodyweight"]),
          coreEx("Cable Crunch", 3, ["Rogue FM-6 Twin Stack Functional Trainer"]),
          coreEx("Side Plank", 4, ["bodyweight"]),
          coreEx("Cat Cow", 5, ["bodyweight"], "mobility"),
          coreEx("Hip Flexor Stretch", 6, ["bodyweight"], "mobility"),
          coreEx("Thoracic Rotation", 7, ["bodyweight"], "mobility")
        ]
      : [],
    grok_summary: isCoreDay ? "Core and mobility day chosen to fit recovery this week." : "Rest day.",
    anomaly_note: null
  } as unknown as GrokResponsePayload;
}

describe("CL-59 Grok discretion to schedule an optional dedicated Core & Mobility day", () => {
  let db: FitnessDb | null = null;
  afterEach(() => {
    db?.close();
    db = null;
  });
  async function openSeeded(days: number, split: string): Promise<FitnessDb> {
    db = await FitnessDb.open(DB_NAME, new IDBFactory());
    await seedParametersAndProfile(db);
    await loadEquipmentPreset(db, "home-gym-1");
    const profile = (await db.getAll("profile"))[0]!;
    await db.put("profile", { ...profile, available_days_per_week: days, preferred_split: split, current_training_day: MON });
    return db;
  }

  it("prompt grants Grok discretion to add an optional Core & Mobility day, especially on a Let Grok Decide add-on", async () => {
    const d = await openSeeded(4, "ppl_4:grok");
    const prompt = renderPromptP2(await getEffectiveParameters(d));
    expect(prompt).toContain("OPTIONAL DEDICATED CORE & MOBILITY DAY — GROK DISCRETION (CL-59)");
    expect(prompt).toContain("not limited to the user manually selecting a Core & Mobility split preset");
    expect(prompt).toContain("You MAY choose to schedule one dedicated Core & Mobility day on a 4-, 5-, or 6-day plan");
    expect(prompt).toContain("especially on an add-on day set to Let Grok Decide");
    expect(prompt).toContain("when a 4th, 5th, or 6th training day makes more sense as Core & Mobility than another heavy lifting day");
    expect(prompt).toContain('day_label "Core & Mobility", day_kind "training", hard_groups ["core"] (core only)');
    expect(prompt).toContain("3-5 varied core movements");
    expect(prompt).toContain("replace a lighter or extra template day with a dedicated Core & Mobility day under the CL-59 discretion");
  });

  it("prompt keeps day-count, split, coverage, spacing and weekly cap rules ahead of an optional core day", async () => {
    const d = await openSeeded(4, "ppl_4:grok");
    const prompt = renderPromptP2(await getEffectiveParameters(d));
    expect(prompt).toContain("the weekly day count and the selected split requirements ALWAYS come first");
    expect(prompt).toContain("NEVER sacrifice a required lifting day on a 3-day split");
    expect(prompt).toContain("On a 3-day split, core stays covered through the 2-movement core add-on (CL-55) on lifting days");
    expect(prompt).toContain("only when the day count and split leave room for it (e.g. 4-6 day weeks)");
    expect(prompt).toContain("keep all 10 coverage groups covered across the week");
    expect(prompt).toContain("parameters.rigid.min_gap_days_same_muscle full calendar days between hard sessions of the same group");
    expect(prompt).toContain("at no more than 2 hard sessions per week (V31)");
    expect(prompt).toContain("parameters.rigid.min_training_days and parameters.soft.max_training_days");
  });

  it("CL-58 warm-up rule treats a dedicated Core & Mobility day as a core/mobility day", async () => {
    const d = await openSeeded(4, "ppl_4:grok");
    const prompt = renderPromptP2(await getEffectiveParameters(d));
    expect(prompt).toContain("stretching/mobility-only/recovery days, or a dedicated Core & Mobility day)");
    expect(prompt).toContain("A dedicated Core & Mobility day (CL-55/CL-59) is a core/mobility day, not a major resistance day");
    expect(prompt).toContain("it does NOT need heavy barbell warm-up sets; warmup: null is fine");
    expect(prompt).toContain("an optional light cardio warm-up");
    expect(prompt).toContain("MUST open with an initial warm-up");
  });

  it("validators accept a Grok-chosen Core & Mobility day on a 4-day week with a Let Grok Decide add-on with no blocks or advisories", async () => {
    const d = await openSeeded(4, "ppl_4:grok");
    const fri = await buildGrokRequestPayload(d, FRI, 1);
    expect(fri.payload.user.preferred_split.key).toBe("ppl_4:grok");
    expect(fri.payload.stretching_session_requested ?? false).toBe(false);
    fri.payload.lower_back_coverage!.covered_this_week = true;
    const resp = grokChosenCoreDayResponse(fri.payload);
    expect(resp.day_label).toBe("Core & Mobility");
    expect(resp.day_kind).toBe("training");
    expect(resp.warmup).toBeNull();
    const v = validateGrokResponse(resp, fri.payload);
    expect(v.blockingErrors).toEqual([]);
    expect(v.advisoryFlags).toEqual([]);
    expect(v.valid).toBe(true);
    expect(v.normalizedResponse?.weekly_plan.days[4]).toMatchObject({
      day_label: "Core & Mobility",
      day_kind: "training",
      hard_groups: ["core"],
      warmup: null
    });
    expect(v.normalizedResponse?.weekly_plan.days_per_week).toBe(4);
  });

  it("validators still enforce spacing, the 2x/week cap and the 7-day week for a Grok-chosen core day", async () => {
    const d = await openSeeded(4, "ppl_4:grok");
    const fri = await buildGrokRequestPayload(d, FRI, 1);

    // Past days count only from what was logged.
    const logged = (day: string, hard: CoverageGroup[]) => ({ day, hard_groups: hard, light_groups: [], user_extra_day: false });
    fri.payload.muscle_group_history = [logged("2026-12-17", ["quads", "core"])];

    // Core hard on Thursday Legs directly before the Friday Core & Mobility day -> V24 spacing breach.
    const adjacent = grokChosenCoreDayResponse(fri.payload, {
      ...ADAPTIVE_CORE_WEEK,
      thu: { label: "Legs & Core", hard: ["quads", "hamstrings", "glutes", "calves", "core"], leg: true }
    });
    expect(validateGrokResponse(adjacent, fri.payload).blockingErrors.some((e) => e.rule === "V24")).toBe(true);

    fri.payload.muscle_group_history = [logged("2026-12-14", ["core"]), logged("2026-12-15", ["core"])];

    // Core hard on three training days -> V31 cap.
    const triple = grokChosenCoreDayResponse(fri.payload, {
      mon: { label: "Push", hard: ["chest", "shoulders", "triceps", "core"] },
      tue: { label: "Pull", hard: ["upper_back_lats", "biceps", "core"] },
      thu: { label: "Legs", hard: ["quads", "hamstrings", "glutes", "calves"], leg: true },
      fri: { label: "Core & Mobility", hard: ["core"] }
    });
    expect(validateGrokResponse(triple, fri.payload).blockingErrors.some((e) => e.rule === "V31")).toBe(true);

    const short = grokChosenCoreDayResponse(fri.payload);
    short.weekly_plan.days = short.weekly_plan.days.slice(0, 4);
    expect(validateGrokResponse(short, fri.payload).blockingErrors.some((e) => e.rule === "V19a")).toBe(true);
  });
});
