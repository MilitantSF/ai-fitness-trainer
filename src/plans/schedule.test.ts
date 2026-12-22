import { afterEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { FitnessDb } from "../db/client.ts";
import { upgradeStoredData } from "../db/upgrade.ts";
import { DB_NAME, type WeeklyPlanDayRecord } from "../db/schema.ts";
import { COVERAGE_GROUPS, type CoverageGroup } from "../db/enums.ts";
import { seedParametersAndProfile } from "../parameters/engine.ts";
import { loadEquipmentPreset } from "../equipment/homeGymPreset.ts";
import { saveProfileStep, saveSchedule } from "../onboarding/service.ts";
import { addUserDayOverride, applyDueProposals, decideProposal } from "../grok/planEngine.ts";
import { buildGrokRequestPayload } from "../grok/requestBuilder.ts";
import { isWarmupOnly } from "../grok/normalize.ts";
import { getOrCreateDailyFixturePlan } from "./fixtures.ts";
import {
  applyDayOverrides,
  buildWeeklyFixtureSkeleton,
  loadWeekSchedule,
  pendingScheduleChange,
  targetsBelowTwice
} from "./schedule.ts";
import { WEEKDAYS, getSplitDefinition, layoutProblem, validSplitKeys } from "./splits.ts";
import type { WeeklySkeletonDay } from "./types.ts";

const MON = "2026-12-14";
const WED = "2026-12-16";
const NEXT_MON = "2026-12-21";

/** V24 with the Sunday to Monday wrap, and V31. */
function expectSafe(week: readonly WeeklySkeletonDay[], label: string): void {
  for (const g of COVERAGE_GROUPS) {
    const at = week.flatMap((d, i) => (d.day_kind === "training" && d.hard_groups.includes(g) ? [i] : []));
    expect(at.length, label + " " + g + " V31").toBeLessThanOrEqual(2);
    if (at.length === 2) {
      const gap = at[1]! - at[0]!;
      expect(Math.min(gap, 7 - gap) - 1, label + " " + g + " V24").toBeGreaterThanOrEqual(2);
    }
  }
}

describe("3-day PPL weekdays shift to fit targets", () => {
  const targets: CoverageGroup[][] = COVERAGE_GROUPS.flatMap((a, i) => [
    [a],
    ...COVERAGE_GROUPS.slice(i + 1).map((b) => [a, b])
  ]);

  it("trains every single target and every pair hard exactly twice, passing V19, V24 and V31", () => {
    expect(targets).toHaveLength(55);
    for (const t of targets) {
      const week = buildWeeklyFixtureSkeleton(MON, 3, "ppl_3", t);
      expect(week).toHaveLength(7);
      expect(week.filter((d) => d.day_kind === "training"), t.join()).toHaveLength(3);
      for (const g of t) expect(week.filter((d) => d.hard_groups.includes(g)), t.join() + " " + g).toHaveLength(2);
      expect(targetsBelowTwice(week, t)).toEqual([]);
      expectSafe(week, t.join());
    }
  });

  it("uses the agreed weekday patterns", () => {
    const days = (t: CoverageGroup[]) =>
      buildWeeklyFixtureSkeleton(MON, 3, "ppl_3", t).filter((d) => d.day_kind === "training").map((d) => d.weekday).join("/");
    expect(days([])).toBe("mon/wed/fri");
    expect(days(["chest"])).toBe("mon/wed/fri");
    expect(days(["chest", "quads"])).toBe("mon/wed/fri");
    expect(days(["upper_back_lats"])).toBe("mon/thu/sat");
    expect(days(["chest", "biceps"])).toBe("mon/thu/sat");
    expect(days(["biceps", "glutes"])).toBe("mon/wed/sat");
  });
});

describe("custom weekday layouts", () => {
  it("stay safe for every 3-day order the user can pick, with any pair of targets", () => {
    for (const a of WEEKDAYS) for (const b of WEEKDAYS) for (const c of WEEKDAYS) {
      if (layoutProblem(3, [a, b, c]) !== null) continue;
      for (const t of [[], ["chest", "quads"], ["biceps", "glutes"], ["chest", "upper_back_lats"]] as CoverageGroup[][]) {
        expectSafe(buildWeeklyFixtureSkeleton(MON, 3, "ppl_3", t, [a, b, c]), [a, b, c, ...t].join());
      }
    }
  });

  it("stay safe for every 4-day order and add-on, and every 5-day add-on pair", () => {
    const orders = WEEKDAYS.flatMap((a) => WEEKDAYS.flatMap((b) => WEEKDAYS.flatMap((c) => WEEKDAYS.map((d) => [a, b, c, d]))))
      .filter((l) => layoutProblem(4, l) === null);
    expect(orders).toHaveLength(840);
    for (const l of orders) for (const k of validSplitKeys(4)) expectSafe(buildWeeklyFixtureSkeleton(MON, 4, k, ["chest"], l), k + l.join());
    for (const k of validSplitKeys(5)) {
      expectSafe(buildWeeklyFixtureSkeleton(MON, 5, k, ["chest", "biceps"]), k);
      expectSafe(buildWeeklyFixtureSkeleton(MON, 5, k, [], ["fri", "sun", "tue", "mon", "wed"]), k);
    }
  });

  it("rejects repeated days, a wrong count, and repeats too close on 6 days", () => {
    expect(layoutProblem(3, ["mon", "mon", "fri"])).toMatch(/own day/);
    expect(layoutProblem(3, ["mon", "fri"])).toMatch(/3 sessions/);
    expect(layoutProblem(6, ["mon", "wed", "thu", "tue", "fri", "sat"])).toMatch(/Push days need at least 2 full days/);
    expect(layoutProblem(6, ["mon", "tue", "wed", "thu", "fri", "sat"])).toBeNull();
  });
});

describe("week schedule in the database", () => {
  let db: FitnessDb;
  afterEach(() => db.close());
  async function open(days = 3, split = "ppl_3", today = WED): Promise<void> {
    db = await FitnessDb.open(DB_NAME, new IDBFactory());
    await seedParametersAndProfile(db);
    await loadEquipmentPreset(db, "home-gym-1");
    const p = (await db.getAll("profile"))[0]!;
    await db.put("profile", { ...p, available_days_per_week: days, preferred_split: split, current_training_day: today });
  }
  /** Stores this week the way a Grok generation does. */
  async function generateWeek(): Promise<void> {
    const s = await loadWeekSchedule(db, WED);
    const id = Number(await db.add("weekly_plans", {
      week_start: MON, days_per_week: s.config.days_per_week, split: s.config.preferred_split, reason: "", created_at: MON,
      plan_run_id: null, updated_at: MON, schedule: s.config
    } as never));
    for (const d of s.days) {
      await db.add("weekly_plan_days", {
        weekly_plan_id: id, weekday: d.weekday, day_label: d.day_label, day_kind: d.day_kind, hard_groups: d.hard_groups,
        light_groups: d.light_groups ?? [], leg_focused: d.today_target === "legs", core_addon: "none", core_movement: null,
        warmup: null, cardio: null, user_extra_day: false, user_removed_day: false
      } as unknown as WeeklyPlanDayRecord);
    }
  }
  const trainingDays = async (day: string) =>
    (await loadWeekSchedule(db, day)).days.filter((d) => d.day_kind !== "rest").map((d) => d.weekday + ":" + d.day_label.split(" ")[0]);

  it("applies a schedule edit right away before the week is generated", async () => {
    await open();
    await saveSchedule(db, { preferred_split: "ppl_3", weekday_layout: ["fri", "wed", "mon"] });
    expect(await pendingScheduleChange(db, WED)).toBeNull();
    expect(await trainingDays(WED)).toEqual(["mon:Legs", "wed:Pull", "fri:Push"]);
    const { payload } = await buildGrokRequestPayload(db, WED, 1);
    expect(payload.weekly_plan_context.week_locked).toBe(false);
    expect(payload.user.preferred_split.user_chosen_days).toBe(true);
    expect(payload.user.preferred_split.day_template[0]!.day_label).toContain("Legs");
  });

  it("keeps a generated week as it is and starts the edit next Monday", async () => {
    await open();
    await generateWeek();
    await saveSchedule(db, { preferred_split: "ppl_3", weekday_layout: ["fri", "wed", "mon"] });
    expect(await trainingDays(WED)).toEqual(["mon:Push", "wed:Pull", "fri:Legs"]);
    expect(await pendingScheduleChange(db, WED)).toMatchObject({ starts_on: NEXT_MON });
    const { payload } = await buildGrokRequestPayload(db, WED, 1);
    expect(payload.weekly_plan_context.week_locked).toBe(true);
    expect(payload.weekly_plan_context.next_week_schedule?.starts_on).toBe(NEXT_MON);
    expect(payload.user.preferred_split.day_template[0]!.day_label).toContain("Push");
    expect(await trainingDays(NEXT_MON)).toEqual(["mon:Legs", "wed:Pull", "fri:Push"]);
  });

  it("keeps a generated week when the day count changes from the profile step", async () => {
    await open();
    await generateWeek();
    await saveProfileStep(db, { name: "Alex", birth_date: "1990-01-01", height_in: 70, sex: "male", available_days_per_week: 5, preferred_split: "ppl_5:cardio+cardio" });
    expect(await trainingDays(WED)).toHaveLength(3);
    expect(await trainingDays(NEXT_MON)).toHaveLength(5);
  });

  it("drops a weekday choice when the day count changes, and rejects a bad one", async () => {
    await open();
    await saveSchedule(db, { preferred_split: "ppl_3", weekday_layout: ["tue", "thu", "sat"] });
    await expect(saveSchedule(db, { preferred_split: "ppl_3", weekday_layout: ["tue", "tue", "sat"] })).rejects.toThrow(/own day/);
    await saveProfileStep(db, { name: "Alex", birth_date: "1990-01-01", height_in: 70, sex: "male", available_days_per_week: 4 });
    expect((await db.getAll("profile"))[0]!.weekday_layout).toBeNull();
  });

  it("upgrades an older split key and gives a stored week its schedule", async () => {
    await open(3, "full_body_3");
    await generateWeek();
    const week = (await db.getAll("weekly_plans"))[0]!;
    delete week.schedule;
    await db.put("weekly_plans", week);
    await upgradeStoredData(db);
    expect((await db.getAll("profile"))[0]!.preferred_split).toBe("ppl_3");
    expect((await db.getAll("weekly_plans"))[0]!.schedule?.preferred_split).toBe("ppl_3");
    await saveSchedule(db, { preferred_split: "ppl_3", weekday_layout: ["fri", "wed", "mon"] });
    expect(await pendingScheduleChange(db, WED)).toMatchObject({ starts_on: NEXT_MON });
  });

  it("starts an approved day-count proposal next Monday when the week is locked, split included", async () => {
    await open();
    await generateWeek();
    const id = Number(await db.add("plan_proposals", {
      proposed_days_per_week: 4, proposed_split_key: "ppl_4:cardio", proposed_start_date: WED, start_reason: "", reason: "",
      status: "pending", created_at: WED, decided_at: null, effective_start_date: null, applied_at: null
    } as never));
    await decideProposal(db, id, "approved");
    expect((await db.get("plan_proposals", id))!.effective_start_date).toBe(NEXT_MON);
    expect((await db.getAll("profile"))[0]!.available_days_per_week).toBe(3);
    await applyDueProposals(db, NEXT_MON);
    expect((await db.getAll("profile"))[0]).toMatchObject({ available_days_per_week: 4, preferred_split: "ppl_4:cardio" });
  });

  it("applies overrides by date, to that week only", async () => {
    await open();
    await addUserDayOverride(db, { kind: "extra_day", date: "2026-12-20" });
    await addUserDayOverride(db, { kind: "remove_day", date: "2026-12-18" });
    expect((await trainingDays(WED)).map((d) => d.slice(0, 3))).toEqual(["mon", "wed", "sun"]);
    expect((await trainingDays(NEXT_MON)).map((d) => d.slice(0, 3))).toEqual(["mon", "wed", "fri"]);
    // The newest change to a date wins.
    await addUserDayOverride(db, { kind: "extra_day", date: "2026-12-18" });
    expect((await trainingDays(WED)).map((d) => d.slice(0, 3))).toEqual(["mon", "wed", "fri", "sun"]);
  });

  it("gives an added day the muscles with the most recovery", () => {
    const week = applyDayOverrides(buildWeeklyFixtureSkeleton(MON, 3, "ppl_3"), [
      { kind: "extra_day", date: "2026-12-20", target_muscle_groups: [], status: "active" }
    ]);
    expect(week[6]).toMatchObject({ user_extra_day: true, day_kind: "training" });
    expectSafe(week, "extra Sunday");
  });

  it("builds a startable cardio day and no main lifts left as warm-ups only", async () => {
    await open(4, "ppl_4:cardio", "2026-12-18");
    const { payload } = await getOrCreateDailyFixturePlan(db, "2026-12-18");
    expect(payload.day_kind).toBe("cardio_only");
    expect(payload.cardio_session?.minutes).toBeGreaterThanOrEqual(20);
    const push = (await getOrCreateDailyFixturePlan(db, MON)).payload;
    expect(push.exercises.some(isWarmupOnly)).toBe(false);
  });

  it("describes 3 and 6 days in one line", () => {
    expect(getSplitDefinition(3, null).description).toBe("Mon: Push, Wed: Pull, Fri: Legs");
    expect(getSplitDefinition(6, null).description).toMatch(/^Mon: Push, Tue: Pull, Wed: Legs, Thu: Push/);
  });
});
