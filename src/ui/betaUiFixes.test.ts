import { afterEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { pinClock, unpinClock } from "../test/pinClock.ts";
import { FitnessDb } from "../db/client.ts";
import { DB_NAME } from "../db/schema.ts";
import { getLastMovementRecord } from "../catalog/catalog.ts";
import { completeOnboarding } from "../onboarding/service.ts";
import { finishWorkoutSession, loadWorkoutSession, setPhaseMovement, startWorkoutSession, syncSessionToCatalog, upsertLoggedSet } from "../logging/logger.ts";
import { getEffectiveParameters, seedParametersAndProfile } from "../parameters/engine.ts";
import { loadEquipmentPreset } from "../equipment/homeGymPreset.ts";
import { buildCalibrationWorkout } from "../plans/fixtures.ts";
import { loadWeekBoard } from "../plans/weekMoves.ts";
import { loadWeekSummaries } from "../services/weekSummary.ts";
import { onboardingCompleteMessage } from "./handlers/onboardingHandlers.ts";
import { renderHomeView } from "./homeView.ts";
import { createRestTimerState, stretchHoldSec, syncRestTimerToStage } from "./restTimer.ts";
import { escapeHtml, type AppState } from "./state.ts";
import { renderRestTimerBar, renderWorkoutView } from "./workoutView.ts";
import {
  createWheelState,
  firstCardOfPhase,
  movementKey,
  overviewKey,
  resolveCardKey,
  showCard,
  wheelCards
} from "./workoutWheel.ts";

let db: FitnessDb;
afterEach(() => {
  db?.close();
  unpinClock();
});

async function open(): Promise<void> {
  db = await FitnessDb.open(DB_NAME, new IDBFactory());
  await seedParametersAndProfile(db);
  await loadEquipmentPreset(db, "home-gym-1");
}

async function setDay(day: string, completedAt: string | null = `${day}T08:00:00-08:00`): Promise<void> {
  pinClock(day);
  const p = (await db.getAll("profile"))[0]!;
  await db.put("profile", { ...p, available_days_per_week: 4, current_training_day: day, onboarding_completed_at: completedAt });
}

async function calibration(day: string) {
  const plan = await buildCalibrationWorkout(db, day);
  const s = await startWorkoutSession(db, { plan_id: null, date: day, kind: "calibration", plan });
  for (const m of s.movements) {
    for (const set of m.sets) {
      await upsertLoggedSet(db, {
        client_uuid: set.client_uuid, logged_movement_id: m.movement.id!, set_number: set.set_number, set_type: set.set_type,
        load: set.load, load_basis: set.load_basis, reps: set.reps, target_reps: set.target_reps, rpe: 6,
        completed: true, pain_flag: false, pain_rating: null
      });
    }
  }
  await syncSessionToCatalog(db, s.log.id!);
  return loadWorkoutSession(db, s.log.id!);
}

function homeState(): AppState {
  return {
    db, tab: "home", online: true, persistence: { persisted: true, status: "persisted" }, onboardingCompleted: true,
    parameters: [], activeSession: null, fallbackSlot: "full body", fallbackCandidates: [],
    restTimer: createRestTimerState(), settingsSubmenu: "menu", weekOpen: true
  } as unknown as AppState;
}

function workoutState(session: Awaited<ReturnType<typeof calibration>>, key: string | null): AppState {
  return {
    db, activeSession: session,
    workoutWheel: { logId: session.log.id ?? null, key, selectorOpen: false },
    restTimer: createRestTimerState(), showStopEarlyForm: false
  } as unknown as AppState;
}

describe("1. calibration finishes the day", () => {
  it("announces that today's training is complete after calibration, and keeps the old line when it was skipped", async () => {
    await open();
    await setDay("2026-12-29", null);
    expect(await onboardingCompleteMessage(db)).toBe("Onboarding complete. Today's workout is ready.");
    const s = await calibration("2026-12-29");
    await finishWorkoutSession(db, s.log.id!, { session_rpe: 6 });
    expect(await onboardingCompleteMessage(db)).toBe("Onboarding complete. Calibration is done, so today's training is complete.");
  });

  it("shows Home's Today plan as done after calibration instead of a built-in plan", async () => {
    await open();
    await setDay("2026-12-29", null);
    const s = await calibration("2026-12-29");
    await finishWorkoutSession(db, s.log.id!, { session_rpe: 6 });
    await completeOnboarding(db);
    const html = await renderHomeView({ ...homeState(), parameters: await getEffectiveParameters(db) });
    expect(html).toContain('data-today-complete="calibration"');
    expect(html).toContain("Calibration complete");
    expect(html).toContain("Today's training is done");
    expect(html).not.toContain("Built-in workout");
    expect(html).not.toContain("Get Live Workout");
  });

  it("leaves Home's Today plan alone on a day without calibration", async () => {
    await open();
    await setDay("2026-12-29");
    const html = await renderHomeView({ ...homeState(), parameters: await getEffectiveParameters(db) });
    expect(html).not.toContain("data-today-complete");
    expect(html).toContain("Today's Plan");
  });
});

describe("2. calibration label on the calendar", () => {
  it("labels the completed calibration day Calibration, not the planned split", async () => {
    await open();
    await setDay("2026-12-29", null);
    const s = await calibration("2026-12-29");
    await finishWorkoutSession(db, s.log.id!, { session_rpe: 6 });
    await completeOnboarding(db);
    const summaries = await loadWeekSummaries(db, ["2026-12-29"]);
    expect(summaries.get("2026-12-29")?.calibration).toBe(true);
    const html = await renderHomeView({ ...homeState(), parameters: await getEffectiveParameters(db) });
    const at = html.indexOf('data-week-day="2026-12-29"');
    const row = html.slice(at, html.indexOf("</button>", at));
    expect(row).toContain("Calibration");
    expect(row).not.toMatch(/Pull|Push|Legs/);
  });
});

describe("3. going back to a finished phase", () => {
  async function finishLifts() {
    await open();
    await setDay("2026-12-29");
    return calibration("2026-12-29");
  }

  it("opens the phase overview when every card of the phase is done", async () => {
    const s = await finishLifts();
    const cards = wheelCards(s);
    expect(cards.filter((c) => c.phase === "workout").every((c) => c.status !== "open")).toBe(true);
    expect(firstCardOfPhase(cards, "workout")).toBe(overviewKey("workout"));
    // An unfinished phase still opens on its first open card.
    expect(firstCardOfPhase(cards, "cooldown")).toBe("c:0");
  });

  it("keeps the overview on stage and lists the phase's lifts", async () => {
    const s = await finishLifts();
    const wheel = createWheelState();
    showCard(wheel, s, overviewKey("workout"));
    expect(resolveCardKey(wheel, s)).toBe(overviewKey("workout"));
    const html = await renderWorkoutView(workoutState(s, overviewKey("workout")));
    expect(html).toContain('data-phase-overview="workout"');
    expect(html).toContain("Workout Overview");
    for (const m of s.movements) expect(html).toContain(`data-card="${movementKey(m.movement.id)}"`);
    expect(html).toMatch(/data-phase="workout" aria-pressed="true"/);
    expect(html).not.toContain("Last time");
  });

  it("never shows the current session's own weights as Last time", async () => {
    const s = await finishLifts();
    const first = s.movements[0]!;
    const html = await renderWorkoutView(workoutState(s, movementKey(first.movement.id)));
    expect(html).toContain("No prior history");
    expect(html).not.toContain("Last time");
    expect(await getLastMovementRecord(db, first.movement.movement_key)).not.toBeNull();
    expect(await getLastMovementRecord(db, first.movement.movement_key, { excludeLogId: s.log.id })).toBeNull();
  });

  it("still shows an earlier session as Last time", async () => {
    await open();
    await setDay("2026-12-28");
    const earlier = await calibration("2026-12-28");
    await finishWorkoutSession(db, earlier.log.id!, { session_rpe: 6 });
    await setDay("2026-12-31");
    const plan = await buildCalibrationWorkout(db, "2026-12-31");
    const later = await startWorkoutSession(db, { plan_id: null, date: "2026-12-31", kind: "prescribed", plan });
    const key = earlier.movements[0]!.movement.movement_key;
    const match = later.movements.find((m) => m.movement.movement_key === key);
    expect(match).toBeDefined();
    const last = await getLastMovementRecord(db, key, { excludeLogId: later.log.id });
    expect(last?.date).toBe("2026-12-28");
    const html = await renderWorkoutView(workoutState(later, movementKey(match!.movement.id)));
    expect(html).toContain("Last time (Mon, Dec 28)");
  });
});

describe("4. cool-down hold timer", () => {
  it("reads each stretch's own hold time", () => {
    expect(stretchHoldSec("30 sec per side")).toBe(30);
    expect(stretchHoldSec("40 sec")).toBe(40);
    expect(stretchHoldSec("45 sec")).toBe(45);
    expect(stretchHoldSec("1 min")).toBe(60);
    expect(stretchHoldSec("12 slow reps")).toBeNull();
  });

  it("loads the stretch hold on each cool-down card, and Reset returns to it, not 1:30", async () => {
    await open();
    await setDay("2026-12-29");
    let s = await calibration("2026-12-29");
    const wheel = createWheelState();
    const timer = createRestTimerState();
    const cooldown = wheelCards(s).filter((c) => c.kind === "cooldown");
    expect(cooldown.length).toBeGreaterThanOrEqual(3);
    for (const card of cooldown) {
      showCard(wheel, s, card.key);
      syncRestTimerToStage(timer, s, wheel);
      const expected = stretchHoldSec(card.detail)!;
      expect(expected).toBeGreaterThan(0);
      expect(timer).toMatchObject({ prescribedSec: expected, remainingSec: expected, hold: true });
      expect(timer.prescribedSec).not.toBe(90);
      const bar = renderRestTimerBar({ restTimer: timer, activeSession: s } as unknown as AppState);
      expect(bar).toContain("Hold · ");
      expect(bar).toContain(escapeHtml(card.name));
    }
    // Reset on a stretch goes back to its hold.
    timer.remainingSec = 3;
    syncRestTimerToStage(timer, s, wheel, { explicit: true });
    expect(timer.remainingSec).toBe(timer.prescribedSec);
    expect(timer.hold).toBe(true);

    // Back on a lift, the timer is that lift's rest again.
    showCard(wheel, s, movementKey(s.movements[0]!.movement.id));
    syncRestTimerToStage(timer, s, wheel);
    expect(timer.hold).toBe(false);
    expect(timer.prescribedSec).toBe(s.movements[0]!.prescribedRestSec ?? 90);
    void setPhaseMovement;
    s = await loadWorkoutSession(db, s.log.id!);
  });
});

describe("5. days before onboarding finished", () => {
  it("does not mark Monday Dec 28 as missed when onboarding finished Tuesday Dec 29", async () => {
    await open();
    await setDay("2026-12-30", "2026-12-29T18:06:22.000-08:00");
    const html = await renderHomeView({ ...homeState(), parameters: await getEffectiveParameters(db) });
    const labels = [...html.matchAll(/aria-label="([^"]+)"/g)].map((m) => m[1]!);
    const monday = labels.filter((l) => l.includes("Dec 28"));
    expect(monday.length).toBeGreaterThan(0);
    for (const l of monday) {
      expect(l.toLowerCase()).toContain("before setup");
      expect(l).not.toContain("not logged");
      expect(l).not.toContain("Missed");
    }
    // Tuesday, the day onboarding finished, was a skipped training day, so it is still missed.
    expect(labels.some((l) => l.includes("Dec 29") && l.includes("not logged"))).toBe(true);
    const board = await loadWeekBoard(db, "2026-12-30", []);
    expect(board.days.find((d) => d.day.date === "2026-12-28")?.missed).toBeFalsy();
    expect(board.days.find((d) => d.day.date === "2026-12-29")?.missed).toBe(true);
  });

  it("still marks a skipped workout after onboarding as missed", async () => {
    await open();
    // Onboarding finished the Monday before; use a week where a past training day was skipped.
    await setDay("2026-12-18", "2026-12-07T08:00:00-08:00");
    const html = await renderHomeView({ ...homeState(), parameters: await getEffectiveParameters(db) });
    expect(html).toContain("center-miss");
    expect(html).toContain("Not logged");
  });
});
