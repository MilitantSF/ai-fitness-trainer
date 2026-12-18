import { afterEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { FitnessDb } from "../db/client.ts";
import { DB_NAME } from "../db/schema.ts";
import { seedParametersAndProfile } from "../parameters/engine.ts";
import { loadWorkoutSession, startWorkoutSession, upsertLoggedSet } from "../logging/logger.ts";
import { buildCalibrationWorkout } from "../plans/fixtures.ts";
import type { WorkoutPlanPayload } from "../plans/types.ts";
import { adjustRestTimer, createRestTimerState, syncRestTimerToSession } from "./restTimer.ts";

describe("Rest timer prescribed rest (CL-24, CL-25)", () => {
  let db: FitnessDb | null = null;
  afterEach(() => {
    db?.close();
    db = null;
  });

  async function startCalibrationSession() {
    db = await FitnessDb.open(DB_NAME, new IDBFactory());
    await seedParametersAndProfile(db);
    const plan = (await buildCalibrationWorkout(db, "2026-12-18")) as WorkoutPlanPayload;
    // Give each movement a distinct prescribed rest.
    plan.exercises.forEach((ex, i) => ex.sets.forEach((s) => (s.rest_sec = 60 + i * 30)));
    // Calibration sessions are started with plan_id null.
    const session = await startWorkoutSession(db, {
      plan_id: null,
      date: "2026-12-18",
      kind: "calibration",
      plan
    });
    return { db, session };
  }

  it("stores prescribed rest per movement even when plan_id is null", async () => {
    const { session } = await startCalibrationSession();
    expect(session.movements.length).toBeGreaterThan(2);
    expect(session.movements[0]?.prescribedRestSec).toBe(60);
    expect(session.movements[1]?.prescribedRestSec).toBe(90);
    expect(session.movements[2]?.prescribedRestSec).toBe(120);
  });

  it("pre-loads the prescribed rest and swaps when the current movement changes", async () => {
    const { db: conn, session } = await startCalibrationSession();
    const timer = createRestTimerState();
    syncRestTimerToSession(timer, session);
    expect(timer.totalSec).toBe(60);
    expect(timer.remainingSec).toBe(60);

    const second = session.movements[1]!.movement.id!;
    expect(syncRestTimerToSession(timer, session, { movementId: second })).toBe(true);
    expect(timer.totalSec).toBe(90);

    // User adjusts, then completes all sets of movement 2 -> advances to movement 3 (120s).
    adjustRestTimer(timer, 15);
    expect(timer.totalSec).toBe(105);
    for (const set of session.movements[1]!.sets) {
      await upsertLoggedSet(conn, { ...set, completed: true });
    }
    // Movement 1 still incomplete, so completing movement 2 does not force a swap away from focused movement 2
    // until the tracked movement is done; tracked is movement 2, which is now done.
    const reloaded = await loadWorkoutSession(conn, session.log.id!);
    syncRestTimerToSession(timer, reloaded);
    expect(timer.movementId).toBe(reloaded.movements[0]!.movement.id);
    expect(timer.totalSec).toBe(60);
  });

  it("does not clobber a running countdown, but reset/switch does", async () => {
    const { session } = await startCalibrationSession();
    const timer = createRestTimerState();
    syncRestTimerToSession(timer, session);
    timer.running = true;
    timer.remainingSec = 42;
    const third = session.movements[2]!.movement.id!;
    expect(syncRestTimerToSession(timer, session, { movementId: third })).toBe(false);
    expect(timer.remainingSec).toBe(42);
    expect(timer.totalSec).toBe(60);

    timer.running = false;
    syncRestTimerToSession(timer, session, { movementId: third, explicit: true });
    expect(timer.totalSec).toBe(120);
  });

  it("falls back to 90s for movements without a prescribed rest and clamps adjustments", async () => {
    db = await FitnessDb.open(DB_NAME, new IDBFactory());
    await seedParametersAndProfile(db);
    const session = await startWorkoutSession(db, {
      plan_id: null,
      date: "2026-12-18",
      kind: "unplanned",
      plan: null
    });
    const timer = createRestTimerState();
    syncRestTimerToSession(timer, session);
    expect(timer.totalSec).toBe(90);
    adjustRestTimer(timer, -600);
    expect(timer.totalSec).toBe(15);
  });
});
