import { afterEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { FitnessDb } from "../db/client.ts";
import { DB_NAME } from "../db/schema.ts";
import { seedParametersAndProfile } from "../parameters/engine.ts";
import { saveProfileStep } from "../onboarding/service.ts";
import { getEffectiveParameters } from "../parameters/engine.ts";
import {
  buildWeeklyFixtureSkeleton,
  getOrCreateDailyFixturePlan,
  normalizeAvailableDaysPerWeek,
  syncCachedFixtureSkeletonsToProfile
} from "./fixtures.ts";
import { renderHomeView } from "../ui/homeView.ts";
import type { AppState } from "../ui/state.ts";
import { createRestTimerState } from "../ui/restTimer.ts";
import { createWorkoutAccordionState } from "../ui/workoutAccordion.ts";

// 2026-12-18 is a Friday; its Monday–Sunday week is 2026-12-14 .. 2026-12-20.
const DAY = "2026-12-18";

async function setDays(db: FitnessDb, days: number | null): Promise<void> {
  const profile = (await db.getAll("profile"))[0]!;
  await db.put("profile", { ...profile, available_days_per_week: days });
}

async function makeState(db: FitnessDb): Promise<AppState> {
  const profile = (await db.getAll("profile"))[0]!;
  return {
    db,
    tab: "home",
    online: true,
    standalone: true,
    iosSafari: true,
    persistence: { persisted: true, status: "persisted" },
    welcomeGatePassed: true,
    firstRunExportDone: true,
    onboardingCompleted: true,
    onboardingStep: 10,
    swStatus: { state: "active", message: "" },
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
    settingsSubmenu: "menu"
  } as unknown as AppState;
}

function countHomeDots(html: string): number {
  const start = html.indexOf('class="calendar-strip"');
  const strip = html.slice(start, html.indexOf("</section>", start));
  return (strip.match(/cal-mark dot/g) ?? []).length;
}

describe("CL-47: Home calendar strip matches profile available_days_per_week", () => {
  let db: FitnessDb | null = null;
  async function openFresh(): Promise<FitnessDb> {
    db = await FitnessDb.open(DB_NAME, new IDBFactory());
    await seedParametersAndProfile(db);
    return db;
  }
  afterEach(() => {
    db?.close();
    db = null;
  });

  const expected: Record<number, string[]> = {
    3: ["mon", "wed", "fri"],
    4: ["mon", "tue", "thu", "fri"],
    5: ["mon", "tue", "wed", "fri", "sat"],
    6: ["mon", "tue", "wed", "thu", "fri", "sat"]
  };

  it("builds 3, 4, 5, and 6 planned training days on the correct weekdays", () => {
    for (const n of [3, 4, 5, 6]) {
      const skeleton = buildWeeklyFixtureSkeleton(DAY, n);
      expect(skeleton).toHaveLength(7);
      expect(skeleton.map((d) => d.weekday)).toEqual(["mon", "tue", "wed", "thu", "fri", "sat", "sun"]);
      expect(skeleton[0]!.date).toBe("2026-12-14");
      expect(skeleton[6]!.date).toBe("2026-12-20");
      const training = skeleton.filter((d) => d.day_kind !== "rest").map((d) => d.weekday);
      expect(training).toEqual(expected[n]);
      expect(training).toHaveLength(n);
    }
  });

  it("defaults to 3 days when unset and clamps out-of-range values to 3..6", () => {
    expect(normalizeAvailableDaysPerWeek(null)).toBe(3);
    expect(normalizeAvailableDaysPerWeek(undefined)).toBe(3);
    expect(normalizeAvailableDaysPerWeek(1)).toBe(3);
    expect(normalizeAvailableDaysPerWeek(9)).toBe(6);
    expect(buildWeeklyFixtureSkeleton(DAY).filter((d) => d.day_kind !== "rest")).toHaveLength(3);
  });

  it("renders 3, 4, 5, and 6 planned dots on the Home strip for new fixture plans", async () => {
    for (const n of [3, 4, 5, 6]) {
      const d = await openFresh();
      await setDays(d, n);
      const { payload } = await getOrCreateDailyFixturePlan(d, DAY);
      expect(payload.weekly_skeleton!.filter((s) => s.day_kind !== "rest")).toHaveLength(n);
      const html = await renderHomeView(await makeState(d));
      expect(countHomeDots(html)).toBe(n);
      d.close();
    }
  });

  it("re-syncs a cached fixture plan when training days change after it was generated", async () => {
    const d = await openFresh();
    await setDays(d, 5);
    const first = await getOrCreateDailyFixturePlan(d, DAY);
    expect(first.payload.weekly_skeleton!.filter((s) => s.day_kind !== "rest")).toHaveLength(5);

    // Change days directly in the profile (e.g., via a restored backup) without regenerating the plan.
    await setDays(d, 4);
    const html = await renderHomeView(await makeState(d));
    expect(countHomeDots(html)).toBe(4);
    const cached = await getOrCreateDailyFixturePlan(d, DAY);
    expect(cached.planRecord.id).toBe(first.planRecord.id);
    expect(cached.payload.weekly_skeleton!.filter((s) => s.day_kind !== "rest")).toHaveLength(4);
    const stored = (await d.get("workout_plans", first.planRecord.id!))!;
    expect(
      (stored.plan_json as { weekly_skeleton: Array<{ day_kind: string }> }).weekly_skeleton.filter(
        (s) => s.day_kind !== "rest"
      )
    ).toHaveLength(4);
  });

  it("syncs cached fixture skeletons when the Profile step is saved", async () => {
    const d = await openFresh();
    await setDays(d, 3);
    const first = await getOrCreateDailyFixturePlan(d, DAY);
    await saveProfileStep(d, {
      name: "Alex",
      birth_date: "1990-05-01",
      height_in: 70,
      sex: "male",
      available_days_per_week: 6
    });
    expect(await syncCachedFixtureSkeletonsToProfile(d)).toBe(1);
    const stored = (await d.get("workout_plans", first.planRecord.id!))!;
    const sk = (stored.plan_json as { weekly_skeleton: Array<{ day_kind: string }> }).weekly_skeleton;
    expect(sk.filter((s) => s.day_kind !== "rest")).toHaveLength(6);
    expect(await syncCachedFixtureSkeletonsToProfile(d)).toBe(0);
  });
});
