import { afterEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { FitnessDb } from "../db/client.ts";
import { DB_NAME } from "../db/schema.ts";
import { COVERAGE_GROUPS, type CoverageGroup } from "../db/enums.ts";
import { getEffectiveParameters, seedParametersAndProfile } from "../parameters/engine.ts";
import { loadEquipmentPreset } from "../equipment/homeGymPreset.ts";
import { renderPromptP2 } from "./prompt.ts";
import { buildGrokRequestPayload, isLowerBackStimulusMovement, type GrokRequestPayload } from "./requestBuilder.ts";
import { validateGrokResponse } from "./validators.ts";
import type { GrokResponsePayload } from "./config.ts";

const MON = "2026-12-14";
const TUE = "2026-12-15";
const FRI = "2026-12-18";
const SAT = "2026-12-19";
type Wd = "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun";
const WEEK: Wd[] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

interface DaySpec {
  label: string;
  hard: CoverageGroup[];
  leg?: boolean;
  kind?: "training" | "rest" | "cardio_only";
}

// Upper/Lower style week: Upper Mon/Thu, Lower Tue/Fri (posterior work only on Lower days).
const UPPER_LOWER: Partial<Record<Wd, DaySpec>> = {
  mon: { label: "Upper A", hard: ["chest", "upper_back_lats", "shoulders"] },
  tue: { label: "Lower A", hard: ["quads", "hamstrings", "glutes"], leg: true },
  thu: { label: "Upper B", hard: ["chest", "shoulders", "triceps", "biceps"] },
  fri: { label: "Lower B", hard: ["quads", "hamstrings", "glutes", "calves"], leg: true }
};
// Push-style week with no Pull/Legs day at all (chest/shoulders/triceps only).
const UPPER_ONLY: Partial<Record<Wd, DaySpec>> = {
  mon: { label: "Push", hard: ["chest", "shoulders", "triceps"] },
  thu: { label: "Shoulders & Core", hard: ["shoulders", "core"] },
  sat: { label: "Arms", hard: ["biceps", "triceps"] }
};

function ex(name: string, order: number, primary: CoverageGroup[]) {
  return {
    movement_name: name,
    movement_key: name.toLowerCase().replace(/[^a-z0-9]+/g, "_"),
    exercise_order: order,
    category: order === 1 ? "main" : "accessory",
    movement_pattern: "other",
    equipment_used: ["bodyweight"],
    primary_groups: primary,
    secondary_groups: [],
    unilateral: false,
    note: null,
    sets: [1, 2, 3].map((n) => ({
      set_number: n,
      set_type: "working",
      rep_min: 8,
      rep_max: 12,
      load: 0,
      load_basis: "bodyweight",
      rest_sec: 90,
      rpe_target: 7
    }))
  };
}

function makeResponse(
  req: GrokRequestPayload,
  week: Partial<Record<Wd, DaySpec>>,
  exercises: ReturnType<typeof ex>[]
): GrokResponsePayload {
  const todayWd = req.generated_for.weekday as Wd;
  const today = week[todayWd];
  const trainingDays = WEEK.filter((wd) => week[wd]).length;
  return {
    schema_version: "resp-2",
    request_id: req.request_id,
    rulebook_version: req.system.rulebook.rulebook_version,
    methodology_version: req.system.methodology.methodology_version,
    parameters_version: req.parameters.version,
    day: req.generated_for.day,
    session_type: today ? "hypertrophy" : "rest",
    day_label: today ? today.label : "Rest",
    day_kind: today ? "training" : "rest",
    today_groups: { hard_groups: today?.hard ?? [], light_groups: [], leg_focused: Boolean(today?.leg) },
    weekly_plan: {
      week_start: req.weekly_plan_context.week_start,
      days_per_week: trainingDays,
      split: "custom",
      reason: "Test week.",
      days: WEEK.map((wd) => {
        const spec = week[wd];
        return {
          weekday: wd,
          day_label: spec ? spec.label : "Rest Day",
          day_kind: spec ? "training" : "rest",
          hard_groups: spec ? spec.hard : [],
          light_groups: [],
          leg_focused: Boolean(spec?.leg),
          core_addon: "none",
          core_movement: null,
          warmup: null,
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
    est_minutes: today ? 45 : 1,
    exercises,
    grok_summary: "Test session.",
    anomaly_note: null
  } as unknown as GrokResponsePayload;
}

async function logSession(db: FitnessDb, date: string, movements: string[], opts: { skipped?: boolean } = {}) {
  const logId = Number(
    await db.add("workout_logs", {
      client_uuid: `log-${date}-${movements.join("-")}`,
      plan_id: null,
      date,
      kind: "prescribed",
      state: "completed",
      started_at: `${date}T08:00:00-08:00`,
      ended_at: `${date}T09:00:00-08:00`,
      session_rpe: 7,
      stop_reason: null,
      notes: null
    })
  );
  let order = 0;
  for (const name of movements) {
    order += 1;
    const movId = Number(
      await db.add("logged_movements", {
        log_id: logId,
        movement_key: name.toLowerCase().replace(/[^a-z0-9]+/g, "_"),
        movement_name: name,
        exercise_order: order,
        too_easy: false,
        skipped: Boolean(opts.skipped),
        substituted_for_key: null,
        pain_flag_area: null,
        pain_rating: null
      })
    );
    await db.add("logged_sets", {
      client_uuid: `set-${movId}`,
      logged_movement_id: movId,
      set_number: 1,
      set_type: "working",
      reps: 10,
      target_reps: 10,
      load: 50,
      load_basis: "total",
      completed: true,
      rpe: 7,
      pain_flag: false,
      pain_rating: null,
      client_logged_at: `${date}T08:10:00-08:00`
    });
  }
}

const v29c = (flags: { rule: string; severity: string; detail: string }[]) => flags.filter((f) => f.rule === "V29c");

describe("CL-60 lower-back coverage visibility flag", () => {
  let db: FitnessDb | null = null;
  afterEach(() => {
    db?.close();
    db = null;
  });
  async function openSeeded(): Promise<FitnessDb> {
    db = await FitnessDb.open(DB_NAME, new IDBFactory());
    await seedParametersAndProfile(db);
    await loadEquipmentPreset(db, "home-gym-1");
    const profile = (await db.getAll("profile"))[0]!;
    await db.put("profile", { ...profile, available_days_per_week: 4, current_training_day: MON });
    return db;
  }

  it("recognizes direct and compound lower-back stimulus movements, not push/arm isolation", () => {
    for (const n of [
      "Back Extension", "45-Degree Hyperextension", "Reverse Hyper", "Superman", "Bird-Dog", "Bird Dog",
      "Good Morning", "Jefferson Curl"
    ]) expect(isLowerBackStimulusMovement(n), n).toBe(true);
    for (const n of [
      "Deadlift", "Dumbbell RDL", "Romanian Deadlift", "Trap Bar Deadlift", "Sumo Deadlift", "Stiff-Leg Deadlift",
      "Barbell Row", "Bent-Over Row", "Pendlay Row", "T-Bar Row", "T Bar Row", "Meadows Row", "Back Squat",
      "Front Squat", "Safety Bar Squat", "Transformer Bar Squat", "Kettlebell Swing", "Barbell Hip Thrust",
      "Rack Pull", "Farmer's Carry", "Farmer Carry", "romanian_deadlift"
    ]) expect(isLowerBackStimulusMovement(n), n).toBe(true);
    for (const n of [
      "Bench Press", "Lateral Raise", "Dumbbell Curl", "Triceps Extension", "Cable Fly", "Leg Curl",
      "Seated Cable Row", "Overhead Press", ""
    ]) expect(isLowerBackStimulusMovement(n), n).toBe(false);
  });

  it("req-2 payload reports lower_back_coverage from this week's logged direct and compound movements", async () => {
    const d = await openSeeded();
    const empty = await buildGrokRequestPayload(d, FRI, 1);
    expect(empty.payload.lower_back_coverage).toEqual({
      covered_this_week: false,
      last_hit_date: null,
      stimulus_movements: []
    });
    expect(COVERAGE_GROUPS.length).toBe(10);
    expect(empty.payload.coverage_so_far.length).toBe(10);

    await logSession(d, MON, ["Bench Press", "Lateral Raise", "Dumbbell Curl"]);
    const afterPush = await buildGrokRequestPayload(d, FRI, 1);
    expect(afterPush.payload.lower_back_coverage.covered_this_week).toBe(false);

    await logSession(d, TUE, ["Dumbbell RDL", "Barbell Row", "Bird-Dog"]);
    const afterLower = await buildGrokRequestPayload(d, FRI, 1);
    expect(afterLower.payload.lower_back_coverage).toEqual({
      covered_this_week: true,
      last_hit_date: TUE,
      stimulus_movements: ["Dumbbell RDL", "Barbell Row", "Bird-Dog"]
    });
  });

  it("last_hit_date looks back into recent history before this week; skipped movements don't count", async () => {
    const d = await openSeeded();
    await logSession(d, "2026-12-11", ["Back Extension"]);
    await logSession(d, TUE, ["Back Squat"], { skipped: true });
    const req = await buildGrokRequestPayload(d, FRI, 1);
    expect(req.payload.lower_back_coverage).toEqual({
      covered_this_week: false,
      last_hit_date: "2026-12-11",
      stimulus_movements: []
    });
  });

  it("prompt explains CL-60: indirect coverage counts, no forced isolation when already covered", async () => {
    const d = await openSeeded();
    const prompt = renderPromptP2(await getEffectiveParameters(d));
    expect(prompt).toContain("LOWER-BACK COVERAGE VISIBILITY (CL-60)");
    expect(prompt).toContain("just like front delts get worked hard on Push days without needing front raises");
    expect(prompt).toContain("lower back does NOT need its own isolated exercise or dedicated day when compound lifts");
    expect(prompt).toContain("Only when covered_this_week is false");
    expect(prompt).toContain("isolation is not required");
    // Placed beside Rule 15 (Coverage).
    expect(prompt.indexOf("CL-60")).toBeGreaterThan(prompt.indexOf("15. Coverage:"));
    expect(prompt.indexOf("CL-60")).toBeLessThan(prompt.indexOf("16. User day overrides"));
    expect(prompt).toContain("all ten groups (chest, upper_back_lats");
  });

  it("V29c stays silent on Monday when Pull/Legs are still coming later in the week", async () => {
    const d = await openSeeded();
    const req = (await buildGrokRequestPayload(d, MON, 1)).payload;
    const resp = makeResponse(req, UPPER_LOWER, [ex("Bench Press", 1, ["chest"]), ex("Lateral Raise", 2, ["shoulders"])]);
    const v = validateGrokResponse(resp, req);
    expect(v29c(v.advisoryFlags)).toEqual([]);
    expect(v.blockingErrors).toEqual([]);
  });

  it("V29c stays silent when lower back was already covered this week", async () => {
    const d = await openSeeded();
    await logSession(d, TUE, ["Romanian Deadlift"]);
    const req = (await buildGrokRequestPayload(d, SAT, 1)).payload;
    expect(req.lower_back_coverage.covered_this_week).toBe(true);
    const resp = makeResponse(req, UPPER_ONLY, [ex("Bench Press", 1, ["chest"])]);
    expect(v29c(validateGrokResponse(resp, req).advisoryFlags)).toEqual([]);
  });

  it("V29c stays silent when today includes an RDL, row, or squat", async () => {
    const d = await openSeeded();
    const req = (await buildGrokRequestPayload(d, SAT, 1)).payload;
    for (const n of ["Dumbbell RDL", "Barbell Row", "Back Squat", "Back Extension"]) {
      const resp = makeResponse(req, UPPER_ONLY, [ex("Bench Press", 1, ["chest"]), ex(n, 2, ["hamstrings"])]);
      expect(v29c(validateGrokResponse(resp, req).advisoryFlags), n).toEqual([]);
    }
  });

  it("V29c stays silent when lower_back is banned or has active pain rated <= 6", async () => {
    const d = await openSeeded();
    const base = (await buildGrokRequestPayload(d, SAT, 1)).payload;
    const resp = makeResponse(base, UPPER_ONLY, [ex("Bench Press", 1, ["chest"]), ex("Lateral Raise", 2, ["shoulders"])]);
    const banned = { ...base, constraints: { ...base.constraints, banned_body_areas: ["lower_back"] } };
    expect(v29c(validateGrokResponse(resp, banned).advisoryFlags)).toEqual([]);
    const painful = {
      ...base,
      constraints: {
        ...base.constraints,
        pain_ratings: [{ body_area: "lower_back", pain_rating: 5, rated_at: `${SAT}T07:00:00-08:00` }]
      }
    };
    expect(v29c(validateGrokResponse(resp, painful).advisoryFlags)).toEqual([]);
  });

  it("V29c fires advisory (never blocking) on the last training day of the week with zero lower-back stimulus", async () => {
    const d = await openSeeded();
    await logSession(d, MON, ["Bench Press", "Lateral Raise"]);
    const req = (await buildGrokRequestPayload(d, SAT, 1)).payload;
    expect(req.lower_back_coverage.covered_this_week).toBe(false);
    const resp = makeResponse(req, UPPER_ONLY, [
      ex("Bench Press", 1, ["chest"]),
      ex("Lateral Raise", 2, ["shoulders"]),
      ex("Triceps Extension", 3, ["triceps"])
    ]);
    const v = validateGrokResponse(resp, req);
    const flags = v29c(v.advisoryFlags);
    expect(flags.length).toBe(1);
    expect(flags[0]!.severity).toBe("advisory");
    expect(flags[0]!.detail).toContain("Lower back");
    expect(v.blockingErrors.some((e) => e.rule === "V29c")).toBe(false);
    expect(v.valid).toBe(true);
  });
});
