
import { afterEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { FitnessDb } from "../db/client.ts";
import { DB_NAME } from "../db/schema.ts";
import { COVERAGE_GROUPS, type CoverageGroup } from "../db/enums.ts";
import { getEffectiveParameters, seedParametersAndProfile } from "../parameters/engine.ts";
import { loadEquipmentPreset } from "../equipment/homeGymPreset.ts";
import { setSecret } from "../secrets/store.ts";
import { setAppSetting } from "../data/settingsStore.ts";
import { saveGoalStep, savePreferredSplit, saveProfileStep } from "../onboarding/service.ts";
import { buildWeeklyFixtureSkeleton, syncCachedFixtureSkeletonsToProfile, getOrCreateDailyFixturePlan } from "../plans/fixtures.ts";
import {
  getSplitDefinition,
  getSplitOptionsForDays,
  resolvePreferredSplit,
  splitAfterDaysChange
} from "../plans/splits.ts";
import { generateLiveDailyPlan, listPendingAdvisoryFlags } from "./planEngine.ts";
import { renderPromptP2 } from "./prompt.ts";
import { buildGrokRequestPayload, type GrokRequestPayload } from "./requestBuilder.ts";
import { validateGrokResponse } from "./validators.ts";
import { WORKOUT_V2_RESPONSE_SCHEMA, type GrokResponsePayload } from "./config.ts";
import { renderHomeView, buildHeadsUpRows } from "../ui/homeView.ts";
import { renderOnboardingView } from "../ui/onboardingView.ts";
import { renderSettingsView } from "../ui/settingsView.ts";
import { defaultProfileDraft, renderSplitSelector } from "../ui/profileForm.ts";
import type { AppState } from "../ui/state.ts";
import { createRestTimerState } from "../ui/restTimer.ts";
import { createWorkoutAccordionState } from "../ui/workoutAccordion.ts";

const MON = "2026-12-14";

function ok(resp: unknown): Response {
  return new Response(
    JSON.stringify({ output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify(resp) }] }] }),
    { status: 200, headers: { "x-zero-data-retention": "true" } }
  );
}

async function makeState(db: FitnessDb, extra: Partial<AppState> = {}): Promise<AppState> {
  const profile = (await db.getAll("profile"))[0]!;
  return {
    db,
    tab: "home",
    online: true,
    standalone: true,
    iosSafari: true,
    persistence: { persisted: true, status: "persisted" } as AppState["persistence"],
    welcomeGatePassed: true,
    firstRunExportDone: true,
    onboardingCompleted: true,
    onboardingStep: 10,
    swStatus: { state: "active", message: "Offline ready." },
    waitingSwUpdate: null,
    pendingWorkoutExport: false,
    parametersVersion: profile.parameters_version,
    parameters: await getEffectiveParameters(db),
    selectedParamGroup: "ALL",
    paramMessages: {},
    activeSession: null,
    fallbackMenuOpen: false,
    fallbackSlot: "full body",
    fallbackCandidates: [],
    expandedHistoryLogId: null,
    showStopEarlyForm: false,
    restTimer: createRestTimerState(),
    notice: null,
    pendingRestoreJson: null,
    pendingRestoreFilename: null,
    inProgressRolloverConfirm: false,
    calibrationReturnToOnboarding: false,
    resetConfirmOpen: false,
    profileDraft: null,
    profileError: null,
    equipmentPresetMessage: null,
    workoutAccordion: createWorkoutAccordionState(),
    settingsSubmenu: "menu",
    dayOverrideFormOpen: true,
    ...extra
  } as AppState;
}

function circularFullDays(i: number, j: number): number {
  const d = Math.abs(i - j);
  return Math.min(d, 7 - d) - 1;
}

function liveResponse(req: GrokRequestPayload, uncovered: CoverageGroup[] = []): GrokResponsePayload {
  const training: Record<string, CoverageGroup[]> = {
    mon: ["chest", "shoulders", "triceps"],
    wed: ["upper_back_lats", "biceps"],
    fri: ["quads", "hamstrings", "glutes", "calves", "core"]
  };
  const todayWd = req.generated_for.weekday;
  const todayHard = training[todayWd] ?? [];
  const isRest = todayHard.length === 0;
  return {
    schema_version: "resp-2",
    request_id: req.request_id,
    rulebook_version: req.system.rulebook.rulebook_version,
    methodology_version: req.system.methodology.methodology_version,
    parameters_version: req.parameters.version,
    day: req.generated_for.day,
    session_type: isRest ? "rest" : "hypertrophy",
    day_label: isRest ? "Rest" : "PPL " + todayWd,
    day_kind: isRest ? "rest" : "training",
    today_groups: { hard_groups: todayHard, light_groups: [], leg_focused: todayWd === "fri" },
    weekly_plan: {
      week_start: req.weekly_plan_context.week_start,
      days_per_week: 3,
      split: "ppl_3",
      reason: "PPL.",
      days: (["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const).map((wd) => ({
        weekday: wd,
        day_label: training[wd] ? "Train" : "Rest",
        day_kind: training[wd] ? "training" : "rest",
        hard_groups: training[wd] ?? [],
        light_groups: [],
        leg_focused: wd === "fri",
        core_addon: "none",
        core_movement: null,
        warmup: null,
        cardio: null,
        user_extra_day: false,
        user_removed_day: false
      }))
    },
    cardio_session: null,
    warmup: null,
    weekly_coverage: COVERAGE_GROUPS.map((g) =>
      uncovered.includes(g)
        ? { muscle_group: g, stimulus: "none", grok_assessment: "not_covered", note: null }
        : { muscle_group: g, stimulus: "primary", grok_assessment: "covered", note: null }
    ),
    cardio_note: null,
    day_count_proposal: null,
    recovery_call: { level: "green", reason: "OK", deload: false },
    week_concern: null,
    recovery_override: null,
    flag_response: null,
    est_minutes: isRest ? 1 : 45,
    exercises: isRest
      ? []
      : [
          {
            movement_name: "Push Up",
            movement_key: "push up",
            exercise_order: 1,
            category: "main",
            movement_pattern: "horizontal_push",
            equipment_used: ["bodyweight"],
            load_basis: "bodyweight",
            primary_groups: ["chest"],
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
          }
        ],
    grok_summary: "Test plan.",
    anomaly_note: null
  } as unknown as GrokResponsePayload;
}

describe("CL-52 dynamic training split selector", () => {
  let db: FitnessDb | null = null;
  afterEach(() => {
    db?.close();
    db = null;
  });
  async function openSeeded(day = MON): Promise<FitnessDb> {
    db = await FitnessDb.open(DB_NAME, new IDBFactory());
    await seedParametersAndProfile(db);
    await loadEquipmentPreset(db, "home-gym-1");
    const profile = (await db.getAll("profile"))[0]!;
    await db.put("profile", { ...profile, current_training_day: day });
    return db;
  }

  it("offers only the split options for each day count, with the expected defaults", () => {
    expect(getSplitOptionsForDays(3).map((o) => o.key)).toEqual(["ppl_3", "full_body_3", "adaptive"]);
    expect(getSplitOptionsForDays(4).map((o) => o.key)).toEqual(["ppl_fb_4", "ppl_goal_4", "ppl_core_4", "upper_lower_4", "adaptive"]);
    expect(getSplitOptionsForDays(5).map((o) => o.key)).toEqual(["ppl_ul_5", "ppl_fb_goal_5", "ppl_fb_core_5", "bro_5", "adaptive"]);
    expect(getSplitOptionsForDays(6).map((o) => o.key)).toEqual(["ppl_2x_6", "adaptive"]);
    expect(getSplitDefinition(3, null).key).toBe("ppl_3");
    expect(getSplitDefinition(4, undefined).key).toBe("ppl_fb_4");
    expect(getSplitDefinition(5, null).key).toBe("ppl_ul_5");
    expect(getSplitDefinition(6, null).key).toBe("ppl_2x_6");
    // mismatched key for the day count falls back to that count's default
    expect(resolvePreferredSplit(6, "ppl_3")).toBe("ppl_2x_6");
    expect(resolvePreferredSplit(4, "upper_lower_4")).toBe("upper_lower_4");
    expect(resolvePreferredSplit(3, "adaptive")).toBe("adaptive");
    expect(splitAfterDaysChange(5, "adaptive")).toBe("adaptive");
    expect(splitAfterDaysChange(5, "full_body_3")).toBe("ppl_ul_5");
  });

  it("every non-adaptive split template passes the 2-full-calendar-day V24 spacing check incl. Sunday->Monday wrap", () => {
    let checked = 0;
    for (const n of [3, 4, 5, 6]) {
      for (const split of getSplitOptionsForDays(n)) {
        if (split.key === "adaptive") continue;
        checked++;
        expect(split.day_template).toHaveLength(7);
        expect(split.day_template.filter((d) => d.day_kind === "training")).toHaveLength(n);
        for (const g of COVERAGE_GROUPS) {
          const idx = split.day_template
            .map((d, i) => (d.day_kind === "training" && d.hard_groups.includes(g) ? i : -1))
            .filter((i) => i >= 0);
          expect(idx.length, split.key + " " + g).toBeLessThanOrEqual(2);
          for (let a = 0; a < idx.length; a++) {
            for (let b = a + 1; b < idx.length; b++) {
              expect(circularFullDays(idx[a]!, idx[b]!), split.key + " " + g).toBeGreaterThanOrEqual(2);
            }
          }
        }
      }
    }
    expect(checked).toBe(11);
  });

  it("builds split-aware offline skeletons (PPL vs Upper/Lower vs Full Body vs Body-Part)", () => {
    const labels = (days: number, key: string) =>
      buildWeeklyFixtureSkeleton(MON, days, key).map((d) => d.day_label);
    expect(labels(3, "ppl_3")).toEqual([
      "Push (Chest, Shoulders, Triceps)", "Rest Day", "Pull (Back & Biceps)", "Rest Day", "Legs & Core", "Rest Day", "Rest Day"
    ]);
    expect(labels(3, "full_body_3")).toEqual([
      "Full Body A", "Rest Day", "Full Body B", "Rest Day", "Full Body C", "Rest Day", "Rest Day"
    ]);
    expect(labels(3, null as unknown as string)[0]).toBe("Push (Chest, Shoulders, Triceps)");
    expect(labels(4, "upper_lower_4")).toEqual([
      "Upper A", "Lower A", "Rest Day", "Upper B", "Lower B", "Rest Day", "Rest Day"
    ]);
    expect(labels(4, "ppl_fb_4")[4]).toBe("Full Body (Light / Pump)");
    expect(labels(5, "bro_5")).toEqual(["Chest", "Back", "Legs & Core", "Rest Day", "Shoulders", "Arms & Core", "Rest Day"]);
    expect(labels(5, "ppl_ul_5").slice(4, 6)).toEqual(["Upper Body", "Lower Body & Core"]);
    expect(labels(6, "ppl_2x_6").slice(0, 6)).toEqual([
      "Push (Chest, Shoulders, Triceps)", "Pull (Back & Biceps)", "Legs & Core",
      "Push (Chest, Shoulders, Triceps)", "Pull (Back & Biceps)", "Legs & Core"
    ]);
    // adaptive uses the day count default template
    expect(labels(4, "adaptive")).toEqual(labels(4, "ppl_fb_4"));
  });

  it("renders dynamic split options on Onboarding Step 2 and Settings -> Profile & Goals", async () => {
    const d = await openSeeded();
    const profile = (await d.getAll("profile"))[0]!;
    await d.put("profile", { ...profile, available_days_per_week: 5, preferred_split: "bro_5" });

    const onb = await renderOnboardingView(await makeState(d, { onboardingStep: 2, onboardingCompleted: false }));
    expect(onb).toContain("Training Split");
    expect(onb).toContain('data-split-select');
    expect(onb).toContain('value="bro_5" selected');
    expect(onb).toContain('value="ppl_ul_5"');
    expect(onb).not.toContain('value="ppl_3"');
    expect(onb).not.toContain('value="ppl_2x_6"');

    const draftHtml = renderSplitSelector("3", "adaptive");
    expect(draftHtml).toContain('value="adaptive" selected');
    expect(draftHtml).toContain("Let Grok Decide");
    expect(defaultProfileDraft({ available_days_per_week: 4 }).preferred_split).toBe("ppl_fb_4");

    const settings = await renderSettingsView(await makeState(d, { tab: "settings", settingsSubmenu: "profile" }));
    expect(settings).toContain("<dt>Training Split</dt>");
    expect(settings).toContain('data-action="change-preferred-split"');
    expect(settings).toContain('value="bro_5" selected');
    expect(settings).toContain("Body-Part Split");
    expect(settings).toContain("data-target-muscle-helper");
  });

  it("saves preferred_split from the profile step and Settings quick-change, keeping it valid for the day count", async () => {
    const d = await openSeeded();
    await saveProfileStep(d, {
      name: "Alex",
      birth_date: "1990-01-01",
      height_in: 70,
      sex: "male",
      available_days_per_week: 4,
      preferred_split: "upper_lower_4"
    });
    expect((await d.getAll("profile"))[0]!.preferred_split).toBe("upper_lower_4");
    await savePreferredSplit(d, "ppl_goal_4");
    expect((await d.getAll("profile"))[0]!.preferred_split).toBe("ppl_goal_4");
    // changing days without choosing a split resets a mismatched key to the new default
    await saveProfileStep(d, {
      name: "Alex",
      birth_date: "1990-01-01",
      height_in: 70,
      sex: "male",
      available_days_per_week: 6
    });
    expect((await d.getAll("profile"))[0]!.preferred_split).toBe("ppl_2x_6");

    await getOrCreateDailyFixturePlan(d, MON);
    await savePreferredSplit(d, "adaptive");
    await syncCachedFixtureSkeletonsToProfile(d);
    const plan = (await d.getAll("workout_plans"))[0]!;
    const sk = (plan.plan_json as { weekly_skeleton: Array<{ day_kind: string }> }).weekly_skeleton;
    expect(sk.filter((s) => s.day_kind !== "rest")).toHaveLength(6);
  });

  it("request builder and prompt send preferred_split and the full-week weekly_coverage instructions", async () => {
    const d = await openSeeded();
    const profile = (await d.getAll("profile"))[0]!;
    await d.put("profile", { ...profile, available_days_per_week: 4, preferred_split: "upper_lower_4" });
    const { payload, parameters } = await buildGrokRequestPayload(d, MON, 1);
    expect(payload.user.preferred_split.key).toBe("upper_lower_4");
    expect(payload.user.preferred_split.day_template).toHaveLength(7);
    expect(payload.user.preferred_split.day_template[0]!.day_label).toBe("Upper A");
    expect(payload.weekly_plan_context.current_split_key).toBe("upper_lower_4");
    expect((payload.weekly_plan_context.today_day as { day_label: string }).day_label).toBe("Upper A");

    const prompt = renderPromptP2(parameters);
    expect(prompt).toContain("TRAINING SPLIT (CL-52)");
    expect(prompt).toContain("profile.preferred_split");
    expect(prompt).toContain("ENTIRE 7-day Monday-Sunday week");
    expect(prompt).toContain("TARGET MUSCLE FOCUS (CL-54)");
    expect(prompt).toContain("exactly 2 hard sessions per week");
    expect(prompt).toContain("never schedule more than 2 hard sessions per week for ANY muscle group");
    expect(prompt).toContain("instead of defaulting to Dead Bug every time");

    const schema = WORKOUT_V2_RESPONSE_SCHEMA as unknown as {
      properties: { weekly_coverage: { description?: string; items: { properties: Record<string, { description?: string }> } } };
    };
    expect(schema.properties.weekly_coverage.description).toContain("ENTIRE 7-day Monday-Sunday week");
    expect(schema.properties.weekly_coverage.items.properties.stimulus!.description).toContain("ENTIRE Monday-Sunday week");
    expect(schema.properties.weekly_coverage.items.properties.grok_assessment!.description).toContain("ENTIRE Monday-Sunday week");
  });
});

describe("CL-53 / CL-54 flags, coverage and target muscle focus", () => {
  let db: FitnessDb | null = null;
  afterEach(() => {
    db?.close();
    db = null;
  });
  async function openSeeded(day = MON): Promise<FitnessDb> {
    db = await FitnessDb.open(DB_NAME, new IDBFactory());
    await seedParametersAndProfile(db);
    await loadEquipmentPreset(db, "home-gym-1");
    const profile = (await db.getAll("profile"))[0]!;
    await db.put("profile", { ...profile, current_training_day: day });
    return db;
  }

  it("3-day PPL with glutes targeted schedules glutes on Mon & Fri (exactly 2x, passing wrap-around spacing)", () => {
    const base = buildWeeklyFixtureSkeleton(MON, 3, "ppl_3");
    expect(base.filter((d) => d.hard_groups.includes("glutes")).map((d) => d.weekday)).toEqual(["fri"]);
    const sk = buildWeeklyFixtureSkeleton(MON, 3, "ppl_3", ["glutes"]);
    const idx = sk.map((d, i) => (d.hard_groups.includes("glutes") ? i : -1)).filter((i) => i >= 0);
    expect(idx.map((i) => sk[i]!.weekday)).toEqual(["mon", "fri"]);
    expect(circularFullDays(idx[0]!, idx[1]!)).toBeGreaterThanOrEqual(2);
    // cap: no group hard more than twice
    for (const g of COVERAGE_GROUPS) {
      expect(sk.filter((d) => d.hard_groups.includes(g)).length).toBeLessThanOrEqual(2);
    }
  });

  it("validator catches more than 2 hard sessions per week for any muscle group (V31)", async () => {
    const d = await openSeeded();
    const { payload } = await buildGrokRequestPayload(d, MON, 1);
    const good = liveResponse(payload);
    expect(validateGrokResponse(good, payload).blockingErrors).toEqual([]);
    const bad = liveResponse(payload);
    bad.weekly_plan.days[2]!.hard_groups = ["upper_back_lats", "biceps", "chest"];
    bad.weekly_plan.days[4]!.hard_groups = ["quads", "hamstrings", "glutes", "calves", "core", "chest"];
    const res = validateGrokResponse(bad, payload);
    expect(res.valid).toBe(false);
    expect(res.blockingErrors.some((e) => e.rule === "V31" && e.detail.includes('"chest"'))).toBe(true);
  });

  it("dedupes V29b flags across repeated refreshes and groups them into one plain-English Heads Up row", async () => {
    const d = await openSeeded();
    await setSecret(d, "xai_api_key", "xai-test-key-123456");
    await setAppSetting(d, "app_mode", "live");
    const fetchImpl: typeof fetch = async (_u, init) => {
      const body = JSON.parse(String(init?.body)) as { input: string };
      const req = JSON.parse(body.input) as GrokRequestPayload;
      return ok(liveResponse(req, ["calves", "core"]));
    };
    for (let i = 0; i < 3; i++) {
      const res = await generateLiveDailyPlan(d, MON, { fetchImpl, forceRetry: true });
      expect(res.usedFallback).toBe(false);
    }
    const pending = await listPendingAdvisoryFlags(d);
    const v29 = pending.filter((f) => f.rule === "V29b");
    expect(v29).toHaveLength(2);

    const rows = buildHeadsUpRows([
      ...pending,
      { id: 999, rule: "V29b", origin: "grok_output", detail: 'Coverage group "calves" has no planned work this week.' }
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.title).toBe("Weekly muscle coverage");
    expect(rows[0]!.detail).toMatch(/^No planned work this week: (calves, core|core, calves)$/);

    const html = await renderHomeView(await makeState(d));
    expect(html).toContain("Weekly muscle coverage");
    expect(html).toMatch(/No planned work this week: (calves, core|core, calves)/);
    expect(html).not.toContain(">V29b<");
    expect(html).not.toContain("grok_output");
    expect((html.match(/data-heads-up-row=/g) ?? []).length).toBe(1);
  });

  it("goal save keeps target muscles available to the skeleton", async () => {
    const d = await openSeeded();
    await saveGoalStep(d, {
      priority_order: ["hypertrophy", "strength", "endurance_general"],
      additional_goals: [],
      aesthetic_preset: null,
      target_muscle_groups: ["glutes"],
      target_description: null
    });
    await getOrCreateDailyFixturePlan(d, MON);
    const plan = (await d.getAll("workout_plans"))[0]!;
    const sk = (plan.plan_json as { weekly_skeleton: Array<{ weekday: string; hard_groups: string[] }> }).weekly_skeleton;
    expect(sk.filter((s) => s.hard_groups.includes("glutes")).map((s) => s.weekday)).toEqual(["mon", "fri"]);
  });
});

describe("CL-55 core & mobility split options", () => {
  let db: FitnessDb | null = null;
  afterEach(() => {
    db?.close();
    db = null;
  });

  it("adds 4-day and 5-day Core & Mobility splits with today_target core and valid spacing", () => {
    const four = getSplitDefinition(4, "ppl_core_4");
    expect(four.label).toBe("PPL + Core & Mobility");
    expect(four.day_template.map((d) => d.day_label)).toEqual([
      "Push (Chest, Shoulders, Triceps)", "Pull (Back & Biceps)", "Rest Day", "Legs", "Core & Mobility", "Rest Day", "Rest Day"
    ]);
    expect(four.day_template[4]!.today_target).toBe("core");
    expect(four.day_template[4]!.hard_groups).toEqual(["core"]);
    const five = getSplitDefinition(5, "ppl_fb_core_5");
    expect(five.label).toBe("PPL + Full Body + Core & Mobility");
    expect(five.day_template[5]!.today_target).toBe("core");
    expect(five.day_template[5]!.hard_groups).toEqual(["core"]);
    expect(five.day_template[4]!.hard_groups).not.toContain("core");
    expect(buildWeeklyFixtureSkeleton(MON, 4, "ppl_core_4")[4]!.day_label).toBe("Core & Mobility");
  });

  it("prompt asks for 2 core movements on add-ons and 3-5 on Core & Mobility days", async () => {
    db = await FitnessDb.open(DB_NAME, new IDBFactory());
    await seedParametersAndProfile(db);
    const prompt = renderPromptP2(await getEffectiveParameters(db));
    expect(prompt).toContain("prefer 2 distinct core movements");
    expect(prompt).toContain("program multiple core movements (3-5) paired with stretching/mobility movements");
  });

  it("validators accept 2 core add-on movements and a Core & Mobility day with 4 core + stretching movements", async () => {
    db = await FitnessDb.open(DB_NAME, new IDBFactory());
    await seedParametersAndProfile(db);
    await loadEquipmentPreset(db, "home-gym-1");
    const profile = (await db.getAll("profile"))[0]!;
    await db.put("profile", { ...profile, available_days_per_week: 4, preferred_split: "ppl_core_4" });

    const coreEx = (name: string, order: number, pattern = "core") => ({
      movement_name: name,
      movement_key: name.toLowerCase(),
      exercise_order: order,
      category: "core",
      movement_pattern: pattern,
      equipment_used: ["bodyweight"],
      load_basis: "bodyweight",
      primary_groups: ["core"],
      secondary_groups: [],
      unilateral: false,
      note: null,
      sets: [1, 2].map((n) => ({
        set_number: n, set_type: "working", rep_min: 10, rep_max: 15, load: 0, load_basis: "bodyweight", rest_sec: 45, rpe_target: 6
      }))
    });

    // Monday: Push day with a 2-movement core add-on.
    const mon = await buildGrokRequestPayload(db, MON, 1);
    expect(mon.payload.user.preferred_split.key).toBe("ppl_core_4");
    const monResp = liveResponse(mon.payload);
    monResp.weekly_plan.days[0]!.core_addon = "light";
    monResp.weekly_plan.days[0]!.core_movement = "anti_extension";
    monResp.exercises.push(coreEx("Dead Bug", 2) as never, coreEx("Side Plank", 3) as never);
    const monV = validateGrokResponse(monResp, mon.payload);
    expect(monV.blockingErrors).toEqual([]);

    // Friday: dedicated Core & Mobility day.
    const FRI = "2026-12-18";
    const fri = await buildGrokRequestPayload(db, FRI, 1);
    expect(fri.payload.today_target).toBe("core");
    const friResp = liveResponse(fri.payload);
    friResp.day_kind = "training";
    friResp.session_type = "full_body";
    friResp.day_label = "Core & Mobility";
    friResp.today_groups = { hard_groups: ["core"], light_groups: [], leg_focused: false };
    const friDay = friResp.weekly_plan.days[4]!;
    friDay.day_kind = "training";
    friDay.day_label = "Core & Mobility";
    friDay.hard_groups = ["core"];
    friDay.core_addon = "light";
    friDay.core_movement = "anti_rotation";
    friResp.weekly_plan.days_per_week = 4;
    friResp.exercises = [
      coreEx("Dead Bug", 1),
      coreEx("Side Plank", 2),
      coreEx("Bird Dog", 3),
      coreEx("Hollow Hold", 4),
      coreEx("Cat Cow", 5, "mobility"),
      coreEx("Worlds Greatest Stretch", 6, "mobility"),
      coreEx("Hip Flexor Stretch", 7, "mobility")
    ] as never;
    const friV = validateGrokResponse(friResp, fri.payload);
    expect(friV.blockingErrors).toEqual([]);
    expect(friV.valid).toBe(true);
  });
});
