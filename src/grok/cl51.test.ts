
import { afterEach, describe, expect, it } from "vitest";
import { pinClock, unpinClock } from "../test/pinClock.ts";
import { IDBFactory } from "fake-indexeddb";
import { FitnessDb } from "../db/client.ts";
import { DB_NAME } from "../db/schema.ts";
import { getEffectiveParameters, seedParametersAndProfile } from "../parameters/engine.ts";
import { loadEquipmentPreset } from "../equipment/homeGymPreset.ts";
import { setSecret } from "../secrets/store.ts";
import { setAppSetting } from "../data/settingsStore.ts";
import { getOrCreateDailyFixturePlan } from "../plans/fixtures.ts";
import { applyFixtureStretchingSession } from "../plans/stretching.ts";
import { generateLiveDailyPlan, getTodayPlanForHome } from "./planEngine.ts";
import { renderPromptP2 } from "./prompt.ts";
import { buildGrokRequestPayload, type GrokRequestPayload } from "./requestBuilder.ts";
import { validateGrokResponse } from "./validators.ts";
import type { GrokResponsePayload } from "./config.ts";
import { renderHomeView } from "../ui/homeView.ts";
import { formatFriendlyDate } from "../ui/state.ts";
import type { AppState } from "../ui/state.ts";
import { createRestTimerState } from "../ui/restTimer.ts";
import { createWheelState } from "../ui/workoutWheel.ts";
import type { WorkoutPlanPayload } from "../plans/types.ts";

// 2026-12-19 is a Saturday; the default 3-day fixture split has Sat as a rest day.
const SAT = "2026-12-19";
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
    calibrationReturnToOnboarding: false,
    resetConfirmOpen: false,
    profileDraft: null,
    profileError: null,
    equipmentPresetMessage: null,
    workoutWheel: createWheelState(),
    settingsSubmenu: "menu",
    dayOverrideFormOpen: true,
    ...extra
  };
}

const STRETCH_NAMES = [
  "Cat Cow",
  "Worlds Greatest Stretch",
  "Half Kneeling Hip Flexor Stretch",
  "Seated Hamstring Stretch",
  "Doorway Chest Stretch",
  "Childs Pose Lat Stretch"
];

function stretchingResponse(req: GrokRequestPayload, opts: { todayKind?: "rest" | "training" } = {}): GrokResponsePayload {
  const training = new Set(["mon", "wed", "fri"]);
  const groups = ["chest", "upper_back_lats", "shoulders", "biceps", "triceps", "quads", "hamstrings", "glutes", "calves", "core"] as const;
  const todayWd = req.generated_for.weekday;
  return {
    schema_version: "resp-2",
    request_id: req.request_id,
    rulebook_version: req.system.rulebook.rulebook_version,
    methodology_version: req.system.methodology.methodology_version,
    parameters_version: req.parameters.version,
    day: req.generated_for.day,
    session_type: "mobility",
    day_label: "Mobility & Stretching",
    day_kind: "rest",
    today_groups: { hard_groups: [], light_groups: [], leg_focused: false },
    weekly_plan: {
      week_start: req.weekly_plan_context.week_start,
      days_per_week: 3,
      split: "3_day_full_body",
      reason: "Three full-body days.",
      days: (["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const).map((wd) => {
        const isTraining = training.has(wd) || (opts.todayKind === "training" && wd === todayWd);
        return {
          weekday: wd,
          day_label: isTraining ? "Full Body" : "Rest",
          day_kind: isTraining ? "training" : "rest",
          hard_groups: [],
          light_groups: [],
          leg_focused: false,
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
    weekly_coverage: groups.map((g) => ({ muscle_group: g, stimulus: "primary", grok_assessment: "covered", note: null })),
    cardio_note: null,
    day_count_proposal: null,
    recovery_call: { level: "green", reason: "Rest day.", deload: false },
    week_concern: null,
    recovery_override: null,
    flag_response: null,
    est_minutes: 20,
    exercises: STRETCH_NAMES.map((name, i) => ({
      movement_name: name,
      movement_key: name.toLowerCase(),
      exercise_order: i + 1,
      category: "accessory",
      movement_pattern: "mobility",
      equipment_used: ["bodyweight"],
      load_basis: "bodyweight",
      primary_groups: [],
      secondary_groups: [],
      unilateral: false,
      note: "Hold 30 seconds, breathe slowly.",
      sets: [1, 2].map((n) => ({
        set_number: n,
        set_type: "working",
        rep_min: 30,
        rep_max: 45,
        load: 0,
        load_basis: "bodyweight",
        rest_sec: 15,
        rpe_target: 3
      }))
    })),
    grok_summary: "Gentle mobility and stretching for your rest day.",
    anomaly_note: null
  } as unknown as GrokResponsePayload;
}

describe("CL-51 — rest-day UX and optional stretching sessions", () => {
  let db: FitnessDb | null = null;
  afterEach(() => {
    db?.close();
    db = null;
    unpinClock();
  });
  async function openSeeded(day: string = SAT): Promise<FitnessDb> {
    db = await FitnessDb.open(DB_NAME, new IDBFactory());
    await seedParametersAndProfile(db);
    await loadEquipmentPreset(db, "home-gym-1");
    const profile = (await db.getAll("profile"))[0]!;
    pinClock(day);
    await db.put("profile", { ...profile, current_training_day: day });
    return db;
  }

  it("fixture rest day renders Rest Day badge, no Start Today's Workout, and Generate Stretching Session", async () => {
    const d = await openSeeded();
    const fx = await getOrCreateDailyFixturePlan(d, SAT);
    expect(fx.payload.session_type).toBe("rest");
    expect(fx.payload.exercises).toHaveLength(0);
    const html = await renderHomeView({ ...(await makeState(d)), weekOpen: true, dayOverrideFormOpen: false });
    expect(html).toContain("Rest Day · ");
    expect(html).not.toContain("Fixture Mode");
    expect(html).not.toContain("Training Day ·");
    expect(html).not.toContain('data-action="start-today-workout"');
    expect(html).toContain('data-action="generate-stretching-session"');
    expect(html).toContain("+ Stretch");
    expect(html).toContain('data-action="open-day-override"');
    const override = await renderHomeView({ ...(await makeState(d)), dayOverrideFormOpen: true });
    expect(override).toContain("up to 6 days a week");
  });

  it("training day keeps Training Day badge and Start Today's Workout", async () => {
    const d = await openSeeded(MON);
    const fx = await getOrCreateDailyFixturePlan(d, MON);
    expect(fx.payload.exercises.length).toBeGreaterThan(0);
    const html = await renderHomeView({ ...(await makeState(d)), weekOpen: true, dayOverrideFormOpen: false });
    expect(html).toContain("Training Day · " + formatFriendlyDate(MON));
    expect(html.match(/data-action="start-today-workout"/g)).toHaveLength(2);
    expect(html).not.toContain(`data-action="generate-stretching-session" data-date="${MON}"`);
  });

  it("fixture stretching session renders Mobility & Stretching badge and Start Stretching Session", async () => {
    const d = await openSeeded();
    await getOrCreateDailyFixturePlan(d, SAT);
    const stretched = await applyFixtureStretchingSession(d, SAT);
    expect(stretched.payload.session_type).toBe("mobility");
    expect(stretched.payload.day_kind).toBe("rest");
    expect(stretched.payload.exercises.length).toBeGreaterThanOrEqual(5);
    expect(stretched.payload.exercises.every((e) => e.load_basis === "bodyweight" && e.sets.every((s) => s.load === 0))).toBe(true);
    // Cached reload keeps the stretching session (not relabeled or reset).
    const again = await getOrCreateDailyFixturePlan(d, SAT);
    expect(again.payload.session_type).toBe("mobility");

    const html = await renderHomeView({ ...(await makeState(d)), weekOpen: true, dayOverrideFormOpen: false });
    expect(html).toContain("Mobility &amp; Stretching · " + formatFriendlyDate(SAT));
    expect(html.match(/data-action="start-today-workout"/g)).toHaveLength(2);
    expect(html).toContain("Optional stretching · ~20 min");
    expect(html).not.toContain(`data-action="generate-stretching-session" data-date="${SAT}"`);
  });

  it("request builder flags stretching_session_requested and prompt requires real stretching movements", async () => {
    const d = await openSeeded();
    const normal = await buildGrokRequestPayload(d, SAT, 1);
    expect(normal.payload.stretching_session_requested).toBeUndefined();
    const stretch = await buildGrokRequestPayload(d, SAT, 1, { todayTargetOverride: "stretching" });
    expect(stretch.payload.today_target).toBe("stretching");
    expect(stretch.payload.stretching_session_requested).toBe(true);
    const prompt = renderPromptP2(stretch.parameters);
    expect(prompt).toContain("STRETCHING / MOBILITY ON OFF DAYS");
    expect(prompt).toContain("NEVER return an empty exercises[]");
    expect(prompt).toContain('keep today\'s weekly_plan.days entry as day_kind "rest"');
  });

  it("validators accept a mobility plan with bodyweight stretches on a rest day", async () => {
    const d = await openSeeded();
    const { payload } = await buildGrokRequestPayload(d, SAT, 1, { todayTargetOverride: "stretching" });
    const v = validateGrokResponse(stretchingResponse(payload), payload);
    expect(v.blockingErrors).toEqual([]);
    expect(v.valid).toBe(true);
    expect(v.normalizedResponse!.weekly_plan.days_per_week).toBe(3);
    expect(v.normalizedResponse!.weekly_plan.days.find((x) => x.weekday === "sat")!.day_kind).toBe("rest");

    // Recovery session variant also accepted.
    const rec = stretchingResponse(payload);
    rec.session_type = "recovery";
    expect(validateGrokResponse(rec, payload).blockingErrors).toEqual([]);

    // Empty exercises on a requested stretching session is rejected (repair retry can fix it).
    const empty = stretchingResponse(payload);
    empty.exercises = [];
    const ve = validateGrokResponse(empty, payload);
    expect(ve.valid).toBe(false);

    // If Grok wrongly marks today as training, it is normalized back to rest.
    const wrong = stretchingResponse(payload, { todayKind: "training" });
    wrong.day_kind = "training";
    const vw = validateGrokResponse(wrong, payload);
    expect(vw.blockingErrors).toEqual([]);
    expect(vw.normalizedResponse!.day_kind).toBe("rest");
    expect(vw.normalizedResponse!.weekly_plan.days.find((x) => x.weekday === "sat")!.day_kind).toBe("rest");
    expect(vw.normalizedResponse!.weekly_plan.days_per_week).toBe(3);
  });

  it("plain rest day with empty exercises and skeleton today_target stretching is still valid", async () => {
    const d = await openSeeded();
    const { payload } = await buildGrokRequestPayload(d, SAT, 1);
    const rest = stretchingResponse(payload);
    rest.session_type = "rest";
    rest.day_label = "Rest Day";
    rest.exercises = [];
    expect(validateGrokResponse(rest, payload).blockingErrors).toEqual([]);
  });

  it("live mode: Generate Stretching Session replaces a validated rest plan", async () => {
    const d = await openSeeded();
    await setSecret(d, "xai_api_key", "xai-test-key-123456");
    await setAppSetting(d, "app_mode", "live");

    const restFetch: typeof fetch = async (_u, init) => {
      const body = JSON.parse(String(init?.body)) as { input: string };
      const req = JSON.parse(body.input) as GrokRequestPayload;
      const rest = stretchingResponse(req);
      rest.session_type = "rest";
      rest.day_label = "Rest and Stretching";
      rest.exercises = [];
      return ok(rest);
    };
    const first = await generateLiveDailyPlan(d, SAT, { fetchImpl: restFetch });
    expect(first.planRecord.state).toBe("validated");
    let home = await getTodayPlanForHome(d, SAT);
    expect((home.payload as WorkoutPlanPayload).session_type).toBe("rest");

    let sent: GrokRequestPayload | null = null;
    const stretchFetch: typeof fetch = async (_u, init) => {
      const body = JSON.parse(String(init?.body)) as { input: string };
      sent = JSON.parse(body.input) as GrokRequestPayload;
      return ok(stretchingResponse(sent));
    };
    const res = await generateLiveDailyPlan(d, SAT, { fetchImpl: stretchFetch, targetOverride: "stretching" });
    expect(sent!.today_target).toBe("stretching");
    expect(sent!.stretching_session_requested).toBe(true);
    expect(res.usedFallback).toBe(false);
    expect(res.payload.session_type).toBe("mobility");
    expect(res.payload.exercises.length).toBe(6);
    home = await getTodayPlanForHome(d, SAT);
    expect(home.payload.session_type).toBe("mobility");
    expect(home.planRecord.id).toBe(first.planRecord.id);
  });

  it("live mode: failed stretching request falls back to the local bodyweight stretching session, not lifting", async () => {
    const d = await openSeeded();
    await setSecret(d, "xai_api_key", "xai-test-key-123456");
    await setAppSetting(d, "app_mode", "live");
    const failFetch: typeof fetch = async () => new Response("{}", { status: 500 });
    const res = await generateLiveDailyPlan(d, SAT, { fetchImpl: failFetch, targetOverride: "stretching" });
    expect(res.payload.session_type).toBe("mobility");
    expect(res.payload.exercises.length).toBeGreaterThanOrEqual(5);
    expect(res.payload.day_kind).toBe("rest");
  });
});
