import { afterEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { FitnessDb } from "../db/client.ts";
import { DB_NAME } from "../db/schema.ts";
import { seedParametersAndProfile } from "../parameters/engine.ts";
import {
  loadWorkoutSession,
  startWorkoutSession,
  updateLoggedMovement,
  upsertLoggedSet
} from "../logging/logger.ts";
import { buildCalibrationWorkout } from "../plans/fixtures.ts";
import type { WorkoutPlanPayload } from "../plans/types.ts";
import { createRestTimerState, syncRestTimerToSession } from "./restTimer.ts";
import {
  createWorkoutAccordionState,
  defaultExpandedMovementId,
  movementProgress,
  nextIncompleteMovementId,
  resolveExpandedMovementId,
  toggleAccordionMovement
} from "./workoutAccordion.ts";
import { renderWorkoutView } from "./workoutView.ts";
import type { AppState } from "./state.ts";

describe("Live workout movement accordions (CL-23)", () => {
  let db: FitnessDb | null = null;
  afterEach(() => {
    db?.close();
    db = null;
  });

  async function startSession() {
    db = await FitnessDb.open(DB_NAME, new IDBFactory());
    await seedParametersAndProfile(db);
    const plan = (await buildCalibrationWorkout(db, "2026-12-18")) as WorkoutPlanPayload;
    plan.exercises.forEach((ex, i) => ex.sets.forEach((s) => (s.rest_sec = 60 + i * 30)));
    return startWorkoutSession(db, { plan_id: null, date: "2026-12-18", kind: "calibration", plan });
  }

  function viewState(session: Awaited<ReturnType<typeof startSession>>): AppState {
    return {
      db: db!,
      activeSession: session,
      workoutAccordion: createWorkoutAccordionState(),
      settingsSubmenu: "menu",
      restTimer: createRestTimerState(),
      showStopEarlyForm: false
    } as unknown as AppState;
  }

  it("defaults to the first movement with incomplete sets, or the first movement when all are done", async () => {
    let session = await startSession();
    expect(session.movements.length).toBeGreaterThan(2);
    const first = session.movements[0]!;
    expect(defaultExpandedMovementId(session)).toBe(first.movement.id);

    for (const s of first.sets) await upsertLoggedSet(db!, { ...s, completed: true });
    session = await loadWorkoutSession(db!, session.log.id!);
    expect(defaultExpandedMovementId(session)).toBe(session.movements[1]!.movement.id);

    for (const m of session.movements) for (const s of m.sets) await upsertLoggedSet(db!, { ...s, completed: true });
    session = await loadWorkoutSession(db!, session.log.id!);
    expect(defaultExpandedMovementId(session)).toBe(session.movements[0]!.movement.id);
  });

  it("expands only one movement: switching collapses the previous, and tapping the open header collapses it", async () => {
    const session = await startSession();
    const acc = createWorkoutAccordionState();
    const [a, b] = [session.movements[0]!.movement.id!, session.movements[1]!.movement.id!];
    expect(resolveExpandedMovementId(acc, session)).toBe(a);
    expect(toggleAccordionMovement(acc, session, b)).toBe(b);
    expect(resolveExpandedMovementId(acc, session)).toBe(b);
    expect(toggleAccordionMovement(acc, session, b)).toBeNull();
    // Collapsing everything stays collapsed across re-renders of the same session.
    expect(resolveExpandedMovementId(acc, session)).toBeNull();
    expect(toggleAccordionMovement(acc, session, a)).toBe(a);
  });

  it("syncs the rest timer to the active movement without interrupting a running countdown", async () => {
    const session = await startSession();
    const acc = createWorkoutAccordionState();
    const timer = createRestTimerState();
    syncRestTimerToSession(timer, session);
    const second = session.movements[1]!;
    const expanded = toggleAccordionMovement(acc, session, second.movement.id!);
    syncRestTimerToSession(timer, session, { movementId: expanded });
    expect(timer.movementId).toBe(second.movement.id);
    expect(timer.prescribedSec).toBe(second.prescribedRestSec);

    timer.running = true;
    timer.remainingSec = 20;
    const third = session.movements[2]!;
    const expanded2 = toggleAccordionMovement(acc, session, third.movement.id!);
    expect(expanded2).toBe(third.movement.id);
    expect(syncRestTimerToSession(timer, session, { movementId: expanded2 })).toBe(false);
    expect(timer.movementId).toBe(second.movement.id);
    expect(timer.remainingSec).toBe(20);
  });

  it("reports progress labels and finds the next incomplete movement", async () => {
    let session = await startSession();
    const first = session.movements[0]!;
    expect(movementProgress(first).label).toBe("0/" + first.sets.length + " sets");
    await upsertLoggedSet(db!, { ...first.sets[0]!, completed: true });
    session = await loadWorkoutSession(db!, session.log.id!);
    expect(movementProgress(session.movements[0]!).label).toBe("1/" + first.sets.length + " sets");
    for (const s of session.movements[0]!.sets) await upsertLoggedSet(db!, { ...s, completed: true });
    session = await loadWorkoutSession(db!, session.log.id!);
    expect(movementProgress(session.movements[0]!).label).toBe("Done");
    expect(nextIncompleteMovementId(session, session.movements[0]!.movement.id!)).toBe(
      session.movements[1]!.movement.id
    );
    await updateLoggedMovement(db!, session.movements[1]!.movement.id!, { skipped: true });
    session = await loadWorkoutSession(db!, session.log.id!);
    expect(movementProgress(session.movements[1]!).label).toBe("Skipped");
  });

  it("renders accessible accordion headers with only the active movement expanded", async () => {
    const session = await startSession();
    const state = viewState(session);
    let html = await renderWorkoutView(state);
    const headers = html.match(/data-action="toggle-movement"/g) ?? [];
    expect(headers.length).toBe(session.movements.length);
    expect((html.match(/aria-expanded="true"/g) ?? []).length).toBe(1);
    expect((html.match(/aria-expanded="false"/g) ?? []).length).toBe(session.movements.length - 1);
    expect(html).toContain('aria-controls="movement-panel-' + session.movements[0]!.movement.id + '"');
    expect(html).toContain('id="movement-panel-' + session.movements[1]!.movement.id + '" role="region"');
    expect(html).toMatch(/id="movement-panel-\d+" role="region" aria-labelledby="movement-header-\d+" hidden/);
    expect(html).not.toContain("§");

    toggleAccordionMovement(state.workoutAccordion, session, session.movements[2]!.movement.id!);
    html = await renderWorkoutView(state);
    expect((html.match(/aria-expanded="true"/g) ?? []).length).toBe(1);
    expect(html).toContain(
      'data-mov-id="' + session.movements[2]!.movement.id + '" aria-expanded="true"'
    );
  });
});
