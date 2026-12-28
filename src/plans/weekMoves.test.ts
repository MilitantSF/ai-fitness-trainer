import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { FitnessDb } from "../db/client.ts";
import type { CoverageGroup } from "../db/enums.ts";
import { DB_NAME } from "../db/schema.ts";
import { loadEquipmentPreset } from "../equipment/homeGymPreset.ts";
import type { GrokResponsePayload } from "../grok/config.ts";
import {
  addUserDayOverride,
  cancelDayOverride,
  generateLiveDailyPlan,
  getTodayPlanForHome,
  listActiveDayOverrides
} from "../grok/planEngine.ts";
import { buildGrokRequestPayload, type GrokRequestPayload } from "../grok/requestBuilder.ts";
import { validateGrokResponse } from "../grok/validators.ts";
import { setAppSetting } from "../data/settingsStore.ts";
import { setSecret } from "../secrets/store.ts";
import { finishWorkoutSession, startWorkoutSession } from "../logging/logger.ts";
import { saveSchedule } from "../onboarding/service.ts";
import { seedParametersAndProfile } from "../parameters/engine.ts";
import { renderSplitFields } from "../ui/profileForm.ts";
import { moveWarning, renderWeekCard, renderFullWeek, sessionLook, type WeekContext } from "../ui/weekView.ts";
import { getOrCreateDailyFixturePlan } from "./fixtures.ts";
import { loadWeekSchedule, pendingScheduleChange } from "./schedule.ts";
import { describeWeekChange } from "../ui/handlers/weekHandlers.ts";
import { commitWeekMoves, loadWeekBoard, moveWorkoutDay, swapDays } from "./weekMoves.ts";
import { readStyles } from "../styles/readStyles.ts";

const [MON, TUE, WED, THU, FRI, SAT, SUN] = [14, 15, 16, 17, 18, 19, 20].map((n) => "2026-12-" + n) as [
  string, string, string, string, string, string, string
];
const NEXT_MON = "2026-12-21";
const WEEK = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;

let db: FitnessDb;
afterEach(() => db.close());

async function open(today: string, days = 3, split = "ppl_3"): Promise<void> {
  db = await FitnessDb.open(DB_NAME, new IDBFactory());
  await seedParametersAndProfile(db);
  await loadEquipmentPreset(db, "home-gym-1");
  await setToday(today, { available_days_per_week: days, preferred_split: split });
}
async function setToday(day: string, extra: Record<string, unknown> = {}): Promise<void> {
  const p = (await db.getAll("profile"))[0]!;
  await db.put("profile", { ...p, ...extra, current_training_day: day });
}
const week = async (day: string) =>
  (await loadWeekSchedule(db, day)).days.filter((d) => d.day_kind !== "rest").map((d) => d.weekday + ":" + sessionLook(d).label);
const weekContext = (today: string): WeekContext => ({
  today, summaries: new Map(), stretchDates: new Set(), todayAction: { kind: "open" }
});
const request = async (day: string) => (await buildGrokRequestPayload(db, day, 1)).payload;

/** A clean Grok answer that follows the request's week, unless a different week is given. */
function answer(req: GrokRequestPayload, hardByDay?: Partial<Record<(typeof WEEK)[number], CoverageGroup[]>>): GrokResponsePayload {
  const rower = { equipment_name: "Rogue Echo Rower", minutes: 5 };
  const days = req.weekly_plan_context.week_days.map((d) => {
    const hard = hardByDay ? (hardByDay[d.weekday] ?? []) : d.hard_groups;
    const training = hardByDay ? d.weekday in hardByDay : d.day_kind === "training";
    return {
      weekday: d.weekday, day_label: training ? (hardByDay ? "Train" : d.day_label) : "Rest", day_kind: training ? "training" : "rest",
      hard_groups: hard, light_groups: [], leg_focused: false, core_addon: "none", core_movement: null,
      warmup: training ? rower : null, cardio: null, user_extra_day: false, user_removed_day: false
    };
  });
  const today = days.find((d) => d.weekday === req.generated_for.weekday)!;
  const training = today.day_kind === "training";
  const primary = today.hard_groups[0] ?? "core";
  return {
    schema_version: "resp-2", request_id: req.request_id,
    rulebook_version: req.system.rulebook.rulebook_version, methodology_version: req.system.methodology.methodology_version,
    parameters_version: req.parameters.version, day: req.generated_for.day,
    session_type: training ? "hypertrophy" : "rest", day_label: today.day_label, day_kind: today.day_kind,
    today_groups: { hard_groups: today.hard_groups, light_groups: [], leg_focused: false },
    weekly_plan: {
      week_start: req.weekly_plan_context.week_start, days_per_week: days.filter((d) => d.day_kind === "training").length,
      split: "ppl_3", reason: "Plan.", days
    },
    cardio_session: null, warmup: training ? rower : null,
    weekly_coverage: ["chest", "upper_back_lats", "shoulders", "biceps", "triceps", "quads", "hamstrings", "glutes", "calves", "core"].map(
      (g) => ({ muscle_group: g, stimulus: "primary", grok_assessment: "covered", note: null })
    ),
    cardio_note: null, day_count_proposal: null, recovery_call: { level: "green", reason: "OK", deload: false },
    week_concern: null, recovery_override: null, flag_response: null, est_minutes: training ? 45 : 1,
    exercises: training
      ? [{
          movement_name: "Test Lift", movement_key: "test lift", exercise_order: 1, category: "main", movement_pattern: "horizontal_push",
          equipment_used: ["bodyweight"], load_basis: "bodyweight", primary_groups: [primary], secondary_groups: [], unilateral: false, note: null,
          sets: [1, 2, 3].map((n) => ({
            set_number: n, set_type: "working", rep_min: 8, rep_max: 12, load: 0, load_basis: "bodyweight", rest_sec: 90, rpe_target: 7
          }))
        }]
      : [],
    grok_summary: "Plan.", anomaly_note: null
  } as unknown as GrokResponsePayload;
}
const rules = (r: GrokResponsePayload, req: GrokRequestPayload) => validateGrokResponse(r, req).blockingErrors.map((e) => e.rule);

/** A live Grok that answers every request with `make`, and counts the calls. */
function fakeGrok(make: (req: GrokRequestPayload) => GrokResponsePayload) {
  const seen: GrokRequestPayload[] = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    const req = JSON.parse((JSON.parse(String(init?.body)) as { input: string }).input) as GrokRequestPayload;
    seen.push(req);
    return new Response(
      JSON.stringify({
        id: "r", model: "grok-4.5", status: "completed",
        output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify(make(req)) }] }],
        usage: { input_tokens: 1, output_tokens: 1 }
      }),
      { status: 200, headers: { "content-type": "application/json", "x-zero-data-retention": "true" } }
    );
  };
  return { seen, fetchImpl };
}

describe("which days can move", () => {
  it("locks past rest days as drop targets and offers today through Sunday, whatever today is", async () => {
    for (const [today, open_] of [[MON, 7], [WED, 5], [SAT, 2], [SUN, 1]] as const) {
      await open(today, 6, "ppl_2x_6");
      const board = await loadWeekBoard(db, today);
      expect(board.days.filter((d) => d.lock === null), today).toHaveLength(open_);
      expect(board.days.filter((d) => d.lock === "past").every((d) => d.day.date < today)).toBe(true);
      for (const [from, targets] of Object.entries(board.checks)) {
        const source = board.days.find((d) => d.day.date === from)!;
        // Only a missed past workout may start from before today, and only onto open rest days.
        if (from < today) expect(source.missed, from).toBe(true);
        for (const to of Object.keys(targets)) {
          expect(to >= today && to !== from, from + " -> " + to).toBe(true);
          if (from < today) expect(source.day.day_kind !== "rest" && board.days.find((d) => d.day.date === to)!.day.day_kind, to).toBe("rest");
        }
      }
      db.close();
    }
    await open(WED);
    // Monday's missed Push can move forward, but not onto Friday's Legs, which would push Legs into the past.
    await expect(moveWorkoutDay(db, { from: MON, to: FRI })).rejects.toThrow(/locked/);
    await expect(moveWorkoutDay(db, { from: FRI, to: TUE })).rejects.toThrow(/locked/);
    // A past rest day has nothing to drag.
    await expect(moveWorkoutDay(db, { from: TUE, to: THU })).rejects.toThrow(/locked/);
    // A rest day has nothing to drag.
    await expect(moveWorkoutDay(db, { from: THU, to: FRI })).rejects.toThrow(/locked/);
  });

  it("locks today once its workout has started, and keeps it locked when completed", async () => {
    await open(WED);
    const plan = await getOrCreateDailyFixturePlan(db, WED);
    const session = await startWorkoutSession(db, { date: WED, plan: plan.payload, plan_id: plan.planRecord.id!, kind: "prescribed" });
    expect((await loadWeekBoard(db, WED)).days[2]!.lock).toBe("started");
    await expect(moveWorkoutDay(db, { from: FRI, to: WED })).rejects.toThrow(/locked/);
    await finishWorkoutSession(db, session.log.id!);
    expect((await loadWeekBoard(db, WED)).days[2]!.lock).toBe("completed");
    await expect(moveWorkoutDay(db, { from: WED, to: THU })).rejects.toThrow(/locked/);
    expect((await moveWorkoutDay(db, { from: FRI, to: SAT })).saved).toBe(true);
  });
});

describe("moving and swapping", () => {
  it("swaps Wednesday Pull with Friday Legs, and moves onto a rest day", async () => {
    await open(WED);
    const res = await moveWorkoutDay(db, { from: WED, to: FRI });
    expect(res).toMatchObject({ saved: true, check: { recommended: true } });
    expect(res.today?.day_label).toContain("Legs");
    expect(await week(WED)).toEqual(["mon:Push", "wed:Legs", "fri:Pull"]);
    await moveWorkoutDay(db, { from: FRI, to: SAT });
    expect(await week(WED)).toEqual(["mon:Push", "wed:Legs", "sat:Pull"]);
    // Only this week changes.
    expect(await week(NEXT_MON)).toEqual(["mon:Push", "wed:Pull", "fri:Legs"]);
  });

  it("keeps dates and weekdays in place when sessions trade", async () => {
    await open(MON);
    const days = (await loadWeekSchedule(db, MON)).days;
    const after = swapDays(days, MON, TUE);
    expect(after.map((d) => d.date)).toEqual(days.map((d) => d.date));
    expect(after.map((d) => d.weekday)).toEqual([...WEEK]);
    expect(after[0]!.day_kind).toBe("rest");
    expect(after[1]!.day_label).toContain("Push");
  });

  it("holds the arranged week when Settings changes, and starts the change next Monday", async () => {
    await open(WED);
    await moveWorkoutDay(db, { from: WED, to: THU });
    await saveSchedule(db, { preferred_split: "ppl_3", weekday_layout: ["fri", "wed", "mon"] });
    expect(await week(WED)).toEqual(["mon:Push", "thu:Pull", "fri:Legs"]);
    expect(await pendingScheduleChange(db, WED)).toMatchObject({ starts_on: NEXT_MON });
  });

  it("keeps moves when an extra or removed day is added and cancelled on the same date", async () => {
    await open(WED);
    await moveWorkoutDay(db, { from: WED, to: THU });
    const extra = await addUserDayOverride(db, { kind: "extra_day", date: WED, target_muscle_groups: ["core"] });
    expect(await week(WED)).toHaveLength(4);
    expect((await listActiveDayOverrides(db)).map((o) => o.kind)).toEqual(["extra_day"]);
    await cancelDayOverride(db, extra.id!);
    expect(await week(WED)).toEqual(["mon:Push", "thu:Pull", "fri:Legs"]);
  });

  it("can drop a workout on a day the user had removed", async () => {
    await open(WED);
    await addUserDayOverride(db, { kind: "remove_day", date: FRI });
    await moveWorkoutDay(db, { from: WED, to: FRI });
    expect(await week(WED)).toEqual(["mon:Push", "fri:Pull"]);
    const req = await request(WED);
    expect(req.user_day_overrides).toEqual([]);
    expect(rules(answer(req), req)).toEqual([]);
  });
});

describe("staging several moves", () => {
  const boardWeek = (b: Awaited<ReturnType<typeof loadWeekBoard>>) =>
    b.days.filter((d) => d.day.day_kind !== "rest").map((d) => d.day.weekday + ":" + sessionLook(d.day).label);

  it("shows staged moves without saving anything until they are committed together", async () => {
    await open(WED);
    await getOrCreateDailyFixturePlan(db, WED);
    const staged = [{ from: WED, to: THU }, { from: FRI, to: SAT }, { from: THU, to: FRI }];
    const board = await loadWeekBoard(db, WED, staged);
    expect(boardWeek(board)).toEqual(["mon:Push", "fri:Pull", "sat:Legs"]);
    expect(board.changed).toEqual([WED, FRI, SAT]);
    expect(await week(WED)).toEqual(["mon:Push", "wed:Pull", "fri:Legs"]);
    expect(await db.getAll("user_day_overrides")).toEqual([]);

    const saved = await commitWeekMoves(db, staged);
    expect(await week(WED)).toEqual(["mon:Push", "fri:Pull", "sat:Legs"]);
    expect(saved.today).toMatchObject({ date: WED, day_kind: "rest" });
    expect(describeWeekChange(saved.changed)).toBe("Week saved. Pull is now on Fri, Dec 18. Legs is now on Sat, Dec 19.");
    // Today's old plan is dropped and rebuilt from the new layout.
    expect((await getTodayPlanForHome(db, WED)).payload.day_kind).toBe("rest");
    // One record per changed day, and a plan Grok makes from it passes.
    expect((await db.getAll("user_day_overrides")).map((o) => o.date).sort()).toEqual([WED, FRI, SAT]);
    const req = await request(WED);
    expect(rules(answer(req), req)).toEqual([]);
  });

  it("treats moves that cancel out as no change", async () => {
    await open(WED);
    const back = [{ from: WED, to: THU }, { from: THU, to: WED }];
    expect((await loadWeekBoard(db, WED, back)).changed).toEqual([]);
    expect(await commitWeekMoves(db, back)).toEqual({ changed: [], today: null });
    expect(await db.getAll("user_day_overrides")).toEqual([]);
  });

  it("judges each drop against the earlier staged moves, and saves nothing unless every warning is approved", async () => {
    await open(MON, 6, "ppl_2x_6");
    // Thursday's Push goes to Sunday, so Monday's Push may now move to Tuesday or Wednesday.
    expect((await loadWeekBoard(db, MON)).checks[MON]![TUE]!.recommended).toBe(false);
    const first = { from: THU, to: SUN, approved: true };
    expect((await loadWeekBoard(db, MON, [first])).checks[MON]![TUE]!.gaps.some((g) => g.muscle_group === "chest" && g.dates.includes(THU))).toBe(false);
    const good = { from: MON, to: WED, approved: true };
    await expect(commitWeekMoves(db, [good, { from: THU, to: SUN }])).rejects.toThrow(/Your week changed/);
    await expect(commitWeekMoves(db, [good, { from: "2026-12-13", to: SUN }])).rejects.toThrow(/locked/);
    expect(await db.getAll("user_day_overrides")).toEqual([]);
  });

  it("saves an approval only for spacing that is still broken at the end, so Grok's plan passes V24", async () => {
    await open(MON, 6, "ppl_2x_6");
    // Approved, then undone by a later move: nothing is left to approve on Tuesday.
    const staged = [{ from: MON, to: TUE, approved: true }];
    const kept = await loadWeekBoard(db, MON, staged);
    expect(kept.changed).toEqual([MON, TUE]);
    await commitWeekMoves(db, staged);
    const gaps = (await loadWeekSchedule(db, MON)).approvedGaps;
    expect(gaps).toContainEqual({ muscle_group: "chest", dates: [TUE, THU] });
    const req = await request(MON);
    expect(rules(answer(req), req)).toEqual([]);

    await open(MON, 6, "ppl_2x_6");
    await commitWeekMoves(db, [...staged, { from: TUE, to: MON, approved: true }, { from: MON, to: SUN, approved: true }]);
    const after = (await loadWeekSchedule(db, MON)).approvedGaps;
    expect(after.some((g) => g.dates.includes(TUE) && g.muscle_group === "chest")).toBe(false);
    const again = await request(MON);
    expect(rules(answer(again), again)).toEqual([]);
  });

  it("matches saving the same moves one at a time", async () => {
    const moves = [{ from: TUE, to: FRI, approved: true }, { from: WED, to: SAT, approved: true }, { from: MON, to: FRI, approved: true }];
    await open(MON, 6, "ppl_2x_6");
    for (const m of moves) await moveWorkoutDay(db, m);
    const [oneByOne, gapsA] = [await week(MON), (await loadWeekSchedule(db, MON)).approvedGaps];
    db.close();
    await open(MON, 6, "ppl_2x_6");
    await commitWeekMoves(db, moves);
    expect(await week(MON)).toEqual(oneByOne);
    const key = (g: { muscle_group: string; dates: readonly string[] }) => g.muscle_group + g.dates.join();
    expect((await loadWeekSchedule(db, MON)).approvedGaps.map(key).sort()).toEqual(gapsA.map(key).sort());
  });

  it("shows a neutral close when clean, and save plus discard once a move is staged", async () => {
    await open(WED);
    const clean = renderFullWeek(await loadWeekBoard(db, WED), weekContext(WED), { busy: false });
    expect(clean).not.toMatch(/save-week|discard-week|is-staged/);
    const dirty = renderFullWeek(await loadWeekBoard(db, WED, [{ from: WED, to: THU }]), weekContext(WED), { busy: false, staged: 1 });
    expect(dirty).toContain('class="icon-btn week-save" data-action="save-week"');
    expect(dirty).toContain('class="icon-btn week-discard" data-action="discard-week" data-week-close');
    expect(dirty.match(/ is-staged/g)).toHaveLength(2);
    expect(dirty).toContain("Move Anyway");
  });
});

describe("cyan and amber drops", () => {
  it("marks a drop amber only when it breaks the 2 full day gap", async () => {
    await open(MON, 6, "ppl_2x_6");
    const { checks } = await loadWeekBoard(db, MON);
    // Monday Push onto Tuesday leaves one full day before Thursday's Push.
    expect(checks[MON]![TUE]).toMatchObject({ recommended: false });
    expect(checks[MON]![TUE]!.gaps).toContainEqual({ muscle_group: "chest", dates: [TUE, THU] });
    await open(WED);
    const three = await loadWeekBoard(db, WED);
    expect(Object.values(three.checks[WED]!).every((c) => c.recommended)).toBe(true);
  });

  it("counts finished workouts and next Monday as well as this week", async () => {
    await open(WED);
    // Push on Sunday would sit right against next Monday's Push.
    await setToday(MON);
    const { checks } = await loadWeekBoard(db, MON);
    expect(checks[MON]![SUN]!.gaps).toContainEqual({ muscle_group: "chest", dates: [SUN, NEXT_MON] });
    expect(checks[MON]![THU]!.recommended).toBe(true);

    // An unplanned Pull session done on Tuesday makes Thursday too close for this week's Pull.
    const plan = await getOrCreateDailyFixturePlan(db, WED);
    await setToday(TUE);
    const session = await startWorkoutSession(db, { date: TUE, plan: plan.payload, plan_id: null, kind: "unplanned" });
    await finishWorkoutSession(db, session.log.id!);
    await setToday(WED);
    const later = await loadWeekBoard(db, WED);
    expect(later.checks[WED]![THU]!.gaps.some((g) => g.muscle_group === "upper_back_lats" && g.dates[0] === TUE)).toBe(true);
    expect(later.checks[WED]![FRI]!.gaps.some((g) => g.muscle_group === "upper_back_lats")).toBe(false);
  });

  it("explains the amber drop in plain words", async () => {
    await open(MON, 6, "ppl_2x_6");
    const board = await loadWeekBoard(db, MON);
    const text = moveWarning(board.checks[MON]![TUE]!, board.minGap);
    expect(text).toMatch(/^Not recommended: hits the same muscle group within 2 full rest days\./);
    expect(text).toContain("Tue, Dec 15 and Thu, Dec 17, with only 1 full rest day between");
    expect(moveWarning(board.checks[MON]![MON] ?? { recommended: true, gaps: [], overCap: [] }, 2)).toBe("");
  });

  it("saves nothing until Move Anyway, then records the exact pairs", async () => {
    await open(MON, 6, "ppl_2x_6");
    const before = await week(MON);
    expect((await moveWorkoutDay(db, { from: MON, to: TUE })).saved).toBe(false);
    expect(await week(MON)).toEqual(before);
    expect(await db.getAll("user_day_overrides")).toEqual([]);
    expect((await moveWorkoutDay(db, { from: MON, to: TUE, approved: true })).saved).toBe(true);
    const gaps = (await loadWeekSchedule(db, MON)).approvedGaps;
    expect(gaps).toContainEqual({ muscle_group: "chest", dates: [TUE, THU] });
    // Moving the other half of the pair away withdraws the approval.
    await moveWorkoutDay(db, { from: THU, to: SUN, approved: true });
    expect((await loadWeekSchedule(db, MON)).approvedGaps.some((g) => g.dates.includes(THU) && g.muscle_group === "chest")).toBe(false);
  });
});

describe("Grok and the arranged week", () => {
  it("sends the dragged layout in the daily request", async () => {
    await open(WED);
    await moveWorkoutDay(db, { from: WED, to: FRI });
    const req = await request(WED);
    expect(req.weekly_plan_context).toMatchObject({ user_arranged: true, week_locked: true });
    expect(req.weekly_plan_context.week_days.map((d) => d.day_label)[2]).toContain("Legs");
    expect(req.today_target).toBe("legs");
    expect(req.user.preferred_split.day_template[4]!.day_label).toContain("Pull");
    expect(req.user.preferred_split.description).toContain("Wed: Legs");
    expect(req.user_day_overrides).toEqual([]);
    const friday = await request(FRI);
    expect(friday.today_target).toBe("pull");
  });

  it("lets Grok follow the new order and rejects any move of its own (V33)", async () => {
    await open(WED);
    await moveWorkoutDay(db, { from: WED, to: FRI });
    const req = await request(WED);
    expect(rules(answer(req), req)).toEqual([]);
    const original = { mon: ["chest"], wed: ["upper_back_lats", "biceps"], fri: ["quads"] } as Record<string, CoverageGroup[]>;
    expect(rules(answer(req, original), req)).toContain("V33");
    expect(rules(answer(req, { mon: ["chest"], wed: ["quads"], sat: ["upper_back_lats"] }), req)).toContain("V33");
    // Quietly turning a lifting day into core only is a change to the user's week too.
    expect(rules(answer(req, { mon: ["chest"], wed: ["quads"], fri: ["core"] }), req)).toContain("V33");
  });

  it("does not let Grok drop or move a cardio day the user placed", async () => {
    await open(THU, 4, "ppl_4:cardio");
    const from = (await loadWeekSchedule(db, THU)).days.find((d) => d.day_kind === "cardio_only")!.date;
    await moveWorkoutDay(db, { from, to: SUN });
    const req = await request(THU);
    const r = answer(req);
    expect(rules(r, req)).toContain("V33");
  });

  it("downgrades V24 only for the pair the user approved", async () => {
    await open(MON, 6, "ppl_2x_6");
    await moveWorkoutDay(db, { from: MON, to: TUE, approved: true });
    const req = await request(MON);
    const v = validateGrokResponse(answer(req), req);
    expect(v.blockingErrors.map((e) => e.rule)).toEqual([]);
    expect(v.advisoryFlags.some((f) => f.rule === "V30b" && f.origin === "user_override" && f.detail.includes("chest"))).toBe(true);

    // The same week without the user's approval is refused.
    const barred = structuredClone(req);
    barred.weekly_plan_context.user_approved_gaps = [];
    expect(rules(answer(barred), barred)).toContain("V24");

    // Grok adding another close session on or near the approved day stays blocked.
    const extra = answer(req);
    extra.weekly_plan.days[2]!.hard_groups = [...extra.weekly_plan.days[2]!.hard_groups, "chest"];
    expect(rules(extra, req)).toContain("V24");
    expect(rules(extra, req)).toContain("V31");
    const claims = answer(req);
    claims.weekly_plan.days[2]!.hard_groups.push("biceps");
    claims.weekly_plan.days[2]!.user_extra_day = true;
    expect(rules(claims, req)).toEqual(expect.arrayContaining(["V24", "V30a"]));
  });

  it("carries an approved Sunday and Monday pair into next week's request", async () => {
    await open(MON);
    await moveWorkoutDay(db, { from: MON, to: SUN, approved: true });
    const next = await request(NEXT_MON);
    expect(next.weekly_plan_context.user_approved_gaps).toContainEqual({ muscle_group: "chest", dates: [SUN, NEXT_MON] });
    expect(next.weekly_plan_context.user_arranged).toBe(false);
  });

  it("makes no Grok call for later days, and uses the new layout when the day comes", async () => {
    await open(MON);
    await setSecret(db, "xai_api_key", "xai-test-key-123456");
    await setAppSetting(db, "app_mode", "live");
    const grok = fakeGrok((req) => answer(req));
    expect((await generateLiveDailyPlan(db, MON, { fetchImpl: grok.fetchImpl, forceRetry: true })).fallbackReason).toBeNull();
    expect(grok.seen).toHaveLength(1);
    const today = await getTodayPlanForHome(db, MON);

    await moveWorkoutDay(db, { from: WED, to: THU });
    expect((await getTodayPlanForHome(db, MON)).planRecord.id).toBe(today.planRecord.id);
    expect((await getTodayPlanForHome(db, MON)).planRecord.state).toBe("validated");
    expect(grok.seen).toHaveLength(1);
    expect(await week(MON)).toEqual(["mon:Push", "thu:Pull", "fri:Legs"]);

    // Thursday: Wednesday's stored training day is now rest, and that is not a rewrite.
    await setToday(THU);
    expect((await getTodayPlanForHome(db, THU)).payload.day_label).toContain("Pull");
    const thu = await generateLiveDailyPlan(db, THU, { fetchImpl: grok.fetchImpl, forceRetry: true });
    expect(thu.fallbackReason).toBeNull();
    expect(grok.seen).toHaveLength(2);
    expect(grok.seen[1]!.today_target).toBe("pull");
    // Moving again after Grok stored the week still works.
    await moveWorkoutDay(db, { from: FRI, to: SAT });
    expect(await week(THU)).toEqual(["mon:Push", "thu:Pull", "sat:Legs"]);
  });

  it("flips today to rest when its workout moves away, and rebuilds today when one arrives", async () => {
    await open(WED);
    expect((await getTodayPlanForHome(db, WED)).payload.day_label).toContain("Pull");
    const away = await moveWorkoutDay(db, { from: WED, to: THU });
    expect(away.today?.day_kind).toBe("rest");
    expect((await getTodayPlanForHome(db, WED)).payload).toMatchObject({ day_kind: "rest", exercises: [] });
    const back = await moveWorkoutDay(db, { from: FRI, to: WED });
    expect(back.today?.day_label).toContain("Legs");
    const plan = (await getTodayPlanForHome(db, WED)).payload;
    expect(plan.day_label).toContain("Legs");
    expect(plan.exercises.length).toBeGreaterThan(0);
  });
});

describe("header, strip and week view", () => {
  const main = readFileSync(new URL("../main.ts", import.meta.url), "utf8");
  const css = readStyles();

  it("fixes the header and the strip, clears the Dynamic Island, and drops the subtitle", () => {
    expect(main).not.toContain("right on your phone");
    expect(css).not.toContain(".subtitle");
    expect(css).toMatch(/\.topbar \{\s*position: fixed;\s*top: 0;\s*left: 0;\s*right: 0;/);
    expect(css).toMatch(/\.home-pinned \{\s*position: fixed;\s*top: var\(--topbar-h\);/);
    expect(css).toContain("--topbar-pad: calc(env(safe-area-inset-top) + 26px)");
    expect(css).toMatch(/\.app-shell \{[^}]*var\(--topbar-h\) \+ var\(--pinned-h\)/);
  });

  it("renders seven graphical cards with locks, grips and drop warnings", async () => {
    await open(WED);
    const board = await loadWeekBoard(db, WED);
    const html = renderFullWeek(board, weekContext(board.today), { busy: false });
    expect(html.match(/data-week-day=/g)).toHaveLength(7);
    // Wednesday Pull, Friday Legs, and Monday's missed Push.
    expect(html.match(/ data-draggable/g)).toHaveLength(3);
    expect(html.match(/ data-droppable/g)).toHaveLength(5);
    expect(html).toContain("look-pull today can-drag");
    expect(html).toContain("Move Anyway");
    expect(html).toContain('data-action="close-week"');
    // While a plan is being built nothing can move.
    const busy = renderFullWeek(board, weekContext(board.today), { busy: true });
    expect(busy).not.toMatch(/ data-draggable| data-droppable/);
    const strip = renderWeekCard(
      board.days.map((d) => d.day),
      { ...weekContext(WED), summaries: new Map([[MON, { kind: "training", sets: 12, volumeLb: 9000, minutes: 50, prs: [] }]]) },
      { open: false, full: "" }
    );
    expect(strip).toContain('data-action="open-week"');
    expect(strip.match(/class="cal-day/g)).toHaveLength(7);
    expect(strip).toContain("cal-mark done");
  });

  it("leaves weekdays out of onboarding and keeps them in Settings", () => {
    const onb = renderSplitFields({ days: 5, split: "ppl_5:cardio+calisthenics", layout: ["mon", "tue", "wed", "fri", "sat"], hideWeekdays: true });
    expect(onb).not.toMatch(/data-layout-mode|data-session-day|name="weekday_layout"|Usual weekdays|Mon:/);
    expect(onb.match(/data-addon=/g)).toHaveLength(2);
    expect(onb).toContain("Push, Pull, Legs, Cardio, Calisthenics");
    const settings = renderSplitFields({ days: 3, split: null, layout: ["fri", "wed", "mon"] });
    expect(settings).toContain("Usual weekdays");
    expect(settings).toContain('value="fri,wed,mon"');
  });
});

describe("moving a missed workout forward", () => {
  const layout = async (day: string) =>
    (await loadWeekSchedule(db, day)).days.map((d) => d.weekday + ":" + (d.day_kind === "rest" ? "rest" : sessionLook(d).label));
  const dayOf = (b: Awaited<ReturnType<typeof loadWeekBoard>>, date: string) => b.days.find((d) => d.day.date === date)!;

  it("offers a missed past workout as a source, only onto open rest days from today on", async () => {
    await open(WED);
    const board = await loadWeekBoard(db, WED);
    expect(dayOf(board, MON)).toMatchObject({ lock: "past", missed: true });
    expect(dayOf(board, TUE).missed).toBe(false);
    // Rest days from today on: Thursday, Saturday and Sunday. Not Wednesday's Pull or Friday's Legs.
    expect(Object.keys(board.checks[MON]!)).toEqual([THU, SAT, SUN]);
    expect(board.checks[MON]![THU]).toMatchObject({ recommended: true });
    // Today's and later workouts keep every open day as a target, as before.
    expect(Object.keys(board.checks[WED]!).sort()).toEqual([THU, FRI, SAT, SUN]);
    expect(board.checks[TUE]).toBeUndefined();
  });

  it("moves a missed workout onto a later rest day, turns its old day into rest, and saves it", async () => {
    await open(WED);
    const res = await moveWorkoutDay(db, { from: MON, to: THU });
    expect(res).toMatchObject({ saved: true, check: { recommended: true } });
    expect(await layout(WED)).toEqual(["mon:rest", "tue:rest", "wed:Pull", "thu:Push", "fri:Legs", "sat:rest", "sun:rest"]);
    const after = await loadWeekBoard(db, WED);
    expect(dayOf(after, MON).missed).toBe(false);
    expect(dayOf(after, MON).day.day_kind).toBe("rest");
    // The saved week still passes Grok's checks.
    const req = await request(WED);
    expect(rules(answer(req), req)).toEqual([]);
  });

  it("moves a missed workout onto today when today is an open rest day, and today gets the workout", async () => {
    await open(THU);
    const board = await loadWeekBoard(db, THU);
    expect(Object.keys(board.checks[MON]!)).toContain(THU);
    const saved = await commitWeekMoves(db, [{ from: MON, to: THU }]);
    expect(saved.today).toMatchObject({ date: THU, day_kind: "training" });
    expect(sessionLook(saved.today!).label).toBe("Push");
    expect(await layout(THU)).toEqual(["mon:rest", "tue:rest", "wed:Pull", "thu:Push", "fri:Legs", "sat:rest", "sun:rest"]);
    expect((await getTodayPlanForHome(db, THU)).payload.day_label).toContain("Push");
  });

  it("never pushes a workout into the past or onto an occupied, completed or started day", async () => {
    await open(WED);
    // Onto a past rest day, or onto another past day.
    await expect(moveWorkoutDay(db, { from: MON, to: TUE })).rejects.toThrow(/locked/);
    await expect(commitWeekMoves(db, [{ from: FRI, to: MON }])).rejects.toThrow(/locked/);
    // Onto a day that already holds a workout: that would swap it back into Monday.
    await expect(moveWorkoutDay(db, { from: MON, to: WED })).rejects.toThrow(/locked/);
    await expect(moveWorkoutDay(db, { from: MON, to: FRI })).rejects.toThrow(/locked/);
    expect(await db.getAll("user_day_overrides")).toEqual([]);

    // Today started: not a target even when it is a rest day.
    db.close();
    await open(THU);
    const plan = await getOrCreateDailyFixturePlan(db, WED);
    await startWorkoutSession(db, { date: THU, plan: plan.payload, plan_id: null, kind: "unplanned" });
    expect((await loadWeekBoard(db, THU)).days[3]!.lock).toBe("started");
    expect(Object.keys((await loadWeekBoard(db, THU)).checks[MON]!)).not.toContain(THU);
    await expect(moveWorkoutDay(db, { from: MON, to: THU })).rejects.toThrow(/locked/);
  });

  it("does not offer a completed past workout, a past rest day, or a workout still open from an earlier day", async () => {
    await open(WED);
    const plan = await getOrCreateDailyFixturePlan(db, MON);
    await setToday(MON);
    const session = await startWorkoutSession(db, { date: MON, plan: plan.payload, plan_id: plan.planRecord.id!, kind: "prescribed" });
    // Still open on Wednesday: under way, not missed.
    await setToday(WED);
    let board = await loadWeekBoard(db, WED);
    expect(dayOf(board, MON).missed).toBe(false);
    expect(board.checks[MON]).toBeUndefined();
    await expect(moveWorkoutDay(db, { from: MON, to: THU })).rejects.toThrow(/locked/);

    await finishWorkoutSession(db, session.log.id!);
    await setToday(WED);
    board = await loadWeekBoard(db, WED);
    expect(dayOf(board, MON)).toMatchObject({ lock: "completed" });
    expect(dayOf(board, MON).missed).toBe(false);
    expect(board.checks[MON]).toBeUndefined();
    await expect(moveWorkoutDay(db, { from: MON, to: THU })).rejects.toThrow(/locked/);
    expect(board.checks[TUE]).toBeUndefined();
  });

  it("warns with the same spacing guardrail when a missed workout lands too close, and saves once approved", async () => {
    await open(FRI);
    const board = await loadWeekBoard(db, FRI);
    expect(dayOf(board, MON).missed).toBe(true);
    // Sunday Push would sit right against next Monday's Push.
    expect(Object.keys(board.checks[MON]!)).toEqual([SAT, SUN]);
    expect(board.checks[MON]![SUN]!.recommended).toBe(false);
    expect(board.checks[MON]![SUN]!.gaps).toContainEqual({ muscle_group: "chest", dates: [SUN, NEXT_MON] });
    expect(moveWarning(board.checks[MON]![SUN]!, board.minGap)).toMatch(/^Not recommended: hits the same muscle group/);

    const before = await layout(FRI);
    expect((await moveWorkoutDay(db, { from: MON, to: SUN })).saved).toBe(false);
    expect(await layout(FRI)).toEqual(before);
    await expect(commitWeekMoves(db, [{ from: MON, to: SUN }])).rejects.toThrow(/changed/);
    expect((await moveWorkoutDay(db, { from: MON, to: SUN, approved: true })).saved).toBe(true);
    expect(await layout(FRI)).toEqual(["mon:rest", "tue:rest", "wed:Pull", "thu:rest", "fri:Legs", "sat:rest", "sun:Push"]);
    expect((await loadWeekSchedule(db, FRI)).approvedGaps).toContainEqual({ muscle_group: "chest", dates: [SUN, NEXT_MON] });
  });

  it("counts a finished workout earlier in the week against a missed workout moved forward", async () => {
    await open(WED);
    // Pull done on Tuesday, so Thursday is too close for Wednesday's Pull... and for a missed Pull.
    const plan = await getOrCreateDailyFixturePlan(db, WED);
    await setToday(TUE);
    const s = await startWorkoutSession(db, { date: TUE, plan: plan.payload, plan_id: null, kind: "unplanned" });
    await finishWorkoutSession(db, s.log.id!);
    await setToday(THU);
    const board = await loadWeekBoard(db, THU);
    expect(dayOf(board, WED).missed).toBe(true);
    expect(board.checks[WED]![THU]!.gaps.some((g) => g.muscle_group === "upper_back_lats" && g.dates.includes(TUE))).toBe(true);
    expect((await moveWorkoutDay(db, { from: WED, to: THU })).saved).toBe(false);
    expect((await commitWeekMoves(db, [{ from: WED, to: THU, approved: true }])).today?.day_label).toContain("Pull");
  });

  it("lets a future workout free a slot first, then moves the missed workout into it, in one staged session", async () => {
    await open(WED);
    // Wednesday Pull moves to Thursday's rest day, freeing today; Monday's missed Push then takes today.
    const staged = [{ from: WED, to: THU }, { from: MON, to: WED }];
    const board = await loadWeekBoard(db, WED, staged);
    expect(board.days.map((d) => d.day.weekday + ":" + (d.day.day_kind === "rest" ? "rest" : sessionLook(d.day).label))).toEqual([
      "mon:rest", "tue:rest", "wed:Push", "thu:Pull", "fri:Legs", "sat:rest", "sun:rest"
    ]);
    expect(board.changed).toEqual([MON, WED, THU]);
    expect(dayOf(board, MON).missed).toBe(false);
    expect(await db.getAll("user_day_overrides")).toEqual([]);

    // Before the slot is freed, today is occupied and refuses the missed workout.
    await expect(loadWeekBoard(db, WED, [{ from: MON, to: WED }])).rejects.toThrow(/locked/);

    const saved = await commitWeekMoves(db, staged);
    expect(saved.today?.day_label).toContain("Push");
    expect(await layout(WED)).toEqual(["mon:rest", "tue:rest", "wed:Push", "thu:Pull", "fri:Legs", "sat:rest", "sun:rest"]);
  });

  it("does not let a missed workout be moved twice once a staged move carried it away", async () => {
    await open(WED);
    await expect(loadWeekBoard(db, WED, [{ from: MON, to: THU }, { from: MON, to: SAT }])).rejects.toThrow(/locked/);
    // And nothing can be dropped back onto the past day it left.
    await expect(loadWeekBoard(db, WED, [{ from: MON, to: THU }, { from: FRI, to: MON }])).rejects.toThrow(/locked/);
  });
});
