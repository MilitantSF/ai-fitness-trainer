import { afterEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { FitnessDb } from "../db/client.ts";
import { formatIsoWithOffset } from "../db/dates.ts";
import { DB_NAME } from "../db/schema.ts";
import { seedParametersAndProfile } from "../parameters/engine.ts";
import { buildCalibrationWorkout } from "../plans/fixtures.ts";
import { getDayBoundaryStatus, rolloverTrainingDay } from "./dayBoundary.ts";
import {
  clearPendingWorkoutExport,
  finishWorkoutSession,
  hasPendingWorkoutExport,
  startWorkoutSession,
  syncSessionToCatalog,
  upsertLoggedSet
} from "./logger.ts";

describe("Offline workout logging, sticky pain flags, and 24h day boundary (§3.4, §4.5, §4.6)", () => {
  let db: FitnessDb | null = null;

  async function openFresh(): Promise<FitnessDb> {
    const factory = new IDBFactory();
    db = await FitnessDb.open(DB_NAME, factory);
    await seedParametersAndProfile(db);
    return db;
  }

  afterEach(() => {
    db?.close();
    db = null;
  });

  it("never duplicates sessions or sets on offline replay and enforces later-edit-wins", async () => {
    const conn = await openFresh();
    const calPlan = await buildCalibrationWorkout(conn, "2026-12-18");

    const sharedUuid = "11111111-1111-4111-8111-111111111111";
    const baseTime = new Date("2026-12-18T09:55:00.000Z");
    const s1 = await startWorkoutSession(conn, {
      client_uuid: sharedUuid,
      plan_id: null,
      date: "2026-12-18",
      kind: "calibration",
      plan: calPlan,
      now: baseTime
    });
    // Replay start with same client_uuid -> exact same session, no duplicate
    const s2 = await startWorkoutSession(conn, {
      client_uuid: sharedUuid,
      plan_id: null,
      date: "2026-12-18",
      kind: "calibration",
      plan: calPlan
    });
    expect(s2.log.id).toBe(s1.log.id);
    expect(await conn.count("workout_logs")).toBe(1);

    const firstSet = s1.movements[0]!.sets[0]!;
    const tLate = "2026-12-18T10:05:00.000Z";
    const tEarly = "2026-12-18T10:01:00.000Z";

    await upsertLoggedSet(conn, {
      ...firstSet,
      load: 45,
      reps: 10,
      completed: true,
      client_logged_at: tLate
    });

    // Older replayed edit must NOT overwrite the newer edit
    const afterStaleReplay = await upsertLoggedSet(conn, {
      ...firstSet,
      load: 35,
      reps: 8,
      completed: false,
      client_logged_at: tEarly
    });
    expect(afterStaleReplay.load).toBe(45);
    expect(afterStaleReplay.reps).toBe(10);
    expect(afterStaleReplay.completed).toBe(true);
  });

  it("keeps pain flags sticky against non-explicit replays and clears at rating 9-10", async () => {
    const conn = await openFresh();
    const calPlan = await buildCalibrationWorkout(conn, "2026-12-18");
    const session = await startWorkoutSession(conn, {
      plan_id: null,
      date: "2026-12-18",
      kind: "prescribed",
      plan: calPlan,
      now: new Date("2026-12-18T09:55:00.000Z")
    });
    const set1 = session.movements[0]!.sets[0]!;

    // User flags pain (rating 5)
    const flagged = await upsertLoggedSet(conn, {
      ...set1,
      completed: true,
      pain_flag: true,
      pain_rating: 5,
      client_logged_at: "2026-12-18T10:00:00.000Z"
    });
    expect(flagged.pain_flag).toBe(true);
    expect(flagged.pain_rating).toBe(5);

    // Non-explicit replay with pain_flag: false must keep pain sticky
    const stillSticky = await upsertLoggedSet(conn, {
      ...set1,
      completed: true,
      pain_flag: false,
      pain_rating: null,
      client_logged_at: "2026-12-18T10:02:00.000Z"
    });
    expect(stillSticky.pain_flag).toBe(true);
    expect(stillSticky.pain_rating).toBe(5);

    // Explicit rating 9 clears pain flag
    const cleared = await upsertLoggedSet(conn, {
      ...set1,
      completed: true,
      pain_flag: false,
      pain_rating: 9,
      client_logged_at: "2026-12-18T10:03:00.000Z"
    });
    expect(cleared.pain_flag).toBe(false);
    expect(cleared.pain_rating).toBe(9);
  });

  it("finishes calibration session, seeds catalog/progression/calibration_results, and sets pending export", async () => {
    const conn = await openFresh();
    const calPlan = await buildCalibrationWorkout(conn, "2026-12-18");
    const session = await startWorkoutSession(conn, {
      plan_id: null,
      date: "2026-12-18",
      kind: "calibration",
      plan: calPlan
    });

    for (const m of session.movements) {
      for (const s of m.sets) {
        await upsertLoggedSet(conn, { ...s, load: 30, reps: 9, completed: true });
      }
    }

    const finished = await finishWorkoutSession(conn, session.log.id!, {
      session_rpe: 6,
      stop_reason: "pain",
      notes: "felt light"
    });
    expect(finished.state).toBe("completed");
    expect(finished.stop_reason).toBe("pain");
    expect(await conn.count("movement_history")).toBe(calPlan.exercises.length);
    expect(await conn.count("calibration_results")).toBe(calPlan.exercises.length);
    expect(await hasPendingWorkoutExport(conn)).toBe(true);

    // Replaying finish with stop_reason: null does NOT clear sticky "pain" stop_reason
    const replayed = await finishWorkoutSession(conn, session.log.id!, {
      stop_reason: null
    });
    expect(replayed.stop_reason).toBe("pain");

    // Re-syncing after a History edit does not duplicate movement_history
    await syncSessionToCatalog(conn, session.log.id!);
    expect(await conn.count("movement_history")).toBe(calPlan.exercises.length);

    await clearPendingWorkoutExport(conn);
    expect(await hasPendingWorkoutExport(conn)).toBe(false);
  });

  it("enforces 24h rolling day boundary and asks before rollover when workout is in progress", async () => {
    const conn = await openFresh();
    const start = new Date("2026-12-18T08:00:00.000Z");
    const profile = (await conn.getAll("profile"))[0]!;
    await conn.put("profile", {
      ...profile,
      current_training_day: "2026-12-18",
      training_day_started_at: formatIsoWithOffset(start)
    });

    const at12h = await getDayBoundaryStatus(conn, new Date("2026-12-18T20:00:00.000Z"));
    expect(at12h.shouldPromptRollover).toBe(false);

    const at25h = await getDayBoundaryStatus(conn, new Date("2026-12-19T09:00:00.000Z"));
    expect(at25h.shouldPromptRollover).toBe(true);

    // Start an in-progress workout -> rollover refuses without explicit confirmation
    await startWorkoutSession(conn, {
      plan_id: null,
      date: "2026-12-18",
      kind: "unplanned"
    });
    await expect(rolloverTrainingDay(conn, { now: new Date("2026-12-19T09:00:00.000Z") })).rejects.toThrow(
      /still in progress/
    );

    // With explicit confirmation, rolls over training day while leaving workout in_progress
    const rolled = await rolloverTrainingDay(conn, {
      confirmWithInProgress: true,
      now: new Date("2026-12-19T09:00:00.000Z")
    });
    expect(rolled.current_training_day).toBe("2026-12-19");
    expect((await conn.getByIndex("workout_logs", "state", "in_progress")).length).toBe(1);
  });
});
