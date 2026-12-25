import { afterEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { readFileSync } from "node:fs";
import { FitnessDb } from "../db/client.ts";
import { DB_NAME } from "../db/schema.ts";
import { addInjury } from "../injuries/injuries.ts";
import {
  loadWorkoutSession,
  setPhaseMovement,
  startWorkoutSession,
  toggleSessionCardioDone,
  updateLoggedMovement,
  upsertLoggedSet
} from "../logging/logger.ts";
import { seedParametersAndProfile } from "../parameters/engine.ts";
import { buildCalibrationWorkout } from "../plans/fixtures.ts";
import type { WorkoutPlanPayload } from "../plans/types.ts";
import { createRestTimerState, syncRestTimerToSession } from "./restTimer.ts";
import type { AppState } from "./state.ts";
import { loadUnit, renderWorkoutView, usesBarbell } from "./workoutView.ts";
import {
  FADE_MS,
  FINISH_KEY,
  LIP_OPACITY,
  LIP_SCALE,
  ROLL_EASING,
  ROLL_MS,
  createWheelState,
  firstCardOfPhase,
  movementKey,
  movementProgress,
  nextCard,
  phaseProgress,
  resolveCardKey,
  rollPlan,
  showCard,
  stageMovementId,
  wheelCards
} from "./workoutWheel.ts";

const DAY = "2026-12-18";
let db: FitnessDb;
afterEach(() => db?.close());

async function start(change: (plan: WorkoutPlanPayload) => void = () => {}) {
  db = await FitnessDb.open(DB_NAME, new IDBFactory());
  await seedParametersAndProfile(db);
  const plan = await buildCalibrationWorkout(db, DAY);
  plan.exercises.forEach((ex, i) => ex.sets.forEach((s) => (s.rest_sec = 60 + i * 30)));
  plan.warmup = { equipment_name: "Rogue Echo Rower", minutes: 5 };
  plan.cardio_session = { equipment_name: "Rogue Echo Rower", minutes: 20, effort: "easy", timing: "after_resistance" };
  delete plan.warmup_movements;
  change(plan);
  return startWorkoutSession(db, { plan_id: null, date: DAY, kind: "calibration", plan });
}
const load = (id: number) => loadWorkoutSession(db, id);
const view = (session: Awaited<ReturnType<typeof start>>, key?: string): AppState =>
  ({
    db,
    activeSession: session,
    workoutWheel: { logId: session.log.id ?? null, key: key ?? null, selectorOpen: false },
    restTimer: createRestTimerState(),
    showStopEarlyForm: false
  }) as unknown as AppState;

describe("Three workout phases", () => {
  it("runs warm-up, lifts with cardio last, cool-down, then finish", async () => {
    const session = await start();
    const cards = wheelCards(session);
    expect(cards[0]).toMatchObject({ key: "w:0", phase: "warmup", name: "Rogue Echo Rower" });
    expect(cards.filter((c) => c.phase === "warmup").length).toBeGreaterThanOrEqual(3);
    expect(cards.filter((c) => c.phase === "workout").at(-1)).toMatchObject({ kind: "cardio" });
    expect(cards.filter((c) => c.kind === "cooldown").length).toBeGreaterThanOrEqual(3);
    expect(cards.filter((c) => c.kind === "cooldown").length).toBeLessThanOrEqual(4);
    expect(cards.at(-1)!.key).toBe(FINISH_KEY);
  });

  it("moves from the last card of each phase into the next one", async () => {
    let session = await start();
    const id = session.log.id!;
    for (let i = 0; i < session.phases.warmup.length; i++) {
      const next = nextCard(wheelCards(session), `w:${i}`)!;
      expect(next.phase).toBe(i === session.phases.warmup.length - 1 ? "workout" : "warmup");
      await setPhaseMovement(db, id, "warmup", i, "done");
      session = await load(id);
    }
    expect(resolveCardKey(createWheelState(), session)).toBe(movementKey(session.movements[0]!.movement.id));
    for (const m of session.movements) for (const s of m.sets) await upsertLoggedSet(db, { ...s, completed: true });
    session = await load(id);
    expect(resolveCardKey(createWheelState(), session)).toBe("cardio");
    await toggleSessionCardioDone(db, id);
    session = await load(id);
    expect(nextCard(wheelCards(session), "cardio")!.key).toBe("c:0");
    for (let i = 0; i < session.phases.cooldown.length; i++) await setPhaseMovement(db, id, "cooldown", i, i === 0 ? "skipped" : "done");
    session = await load(id);
    expect(resolveCardKey(createWheelState(), session)).toBe(FINISH_KEY);
    expect(phaseProgress(wheelCards(session)).every((p) => p.done)).toBe(true);
    expect(nextCard(wheelCards(session), FINISH_KEY)).toBeNull();
  });

  it("offers a movement that was passed over before leaving the phase", async () => {
    const session = await start((p) => (p.cardio_session = null));
    const last = session.movements.at(-1)!;
    expect(nextCard(wheelCards(session), movementKey(last.movement.id))!.movementId).toBe(session.movements[0]!.movement.id);
  });

  it("restores every phase after a reload, and a skipped warm-up does not hold back the lifts", async () => {
    let session = await start();
    const id = session.log.id!;
    await setPhaseMovement(db, id, "warmup", 0, "done");
    await setPhaseMovement(db, id, "warmup", 1, "skipped");
    await setPhaseMovement(db, id, "cooldown", 1, "done");
    await setPhaseMovement(db, id, "cooldown", 1, "open");
    session = await load(id);
    expect(session.phases.warmup[0]).toMatchObject({ primer: true, done: true });
    expect(session.phases.warmup[1]).toMatchObject({ done: false, skipped: true });
    expect(session.phases.cooldown[1]).toMatchObject({ done: false, skipped: false });
    expect((await db.getAll("logged_cardio")).map((r) => r.kind)).toEqual(["warmup"]);
    expect(resolveCardKey(createWheelState(), session)).toBe("w:2");

    await upsertLoggedSet(db, { ...session.movements[0]!.sets[0]!, completed: true });
    session = await load(id);
    expect(resolveCardKey(createWheelState(), session)).toMatch(/^m:/);
    await setPhaseMovement(db, id, "warmup", 0, "open");
    expect(await db.getAll("logged_cardio")).toHaveLength(0);
  });

  it("opens a session from an older version with its machine warm-up and a general cool-down", async () => {
    const session = await start();
    const id = session.log.id!;
    const { warmup_movements: _w, cooldown_movements: _c, ...old } = (await db.get("workout_logs", id))!;
    await db.put("workout_logs", old);
    const legacy = await load(id);
    expect(legacy.phases.warmup).toMatchObject([{ name: "Rogue Echo Rower", primer: true, done: false }]);
    expect(legacy.phases.cooldown.length).toBeGreaterThanOrEqual(3);
    await setPhaseMovement(db, id, "cooldown", 0, "done");
    expect((await load(id)).phases.cooldown[0]!.done).toBe(true);
  });

  it("leaves out drills and stretches that load an injured area", async () => {
    db = await FitnessDb.open(DB_NAME, new IDBFactory());
    await seedParametersAndProfile(db);
    const plan = await buildCalibrationWorkout(db, DAY);
    plan.warmup_movements = [{ name: "Arm Circles", duration_or_reps: "10", cue: "", equipment: null }];
    await addInjury(db, { body_area: "shoulder_l", severity: "moderate", source: "manual" });
    const session = await startWorkoutSession(db, { plan_id: null, date: DAY, kind: "calibration", plan });
    const names = [...session.phases.warmup, ...session.phases.cooldown].map((m) => m.name);
    expect(names).not.toContain("Arm Circles");
    expect(names).not.toContain("Doorway Chest Stretch");
    expect(session.phases.warmup.length).toBeGreaterThan(0);
  });

  it("gives an unplanned workout no warm-up or cool-down and opens on Add Movement", async () => {
    db = await FitnessDb.open(DB_NAME, new IDBFactory());
    await seedParametersAndProfile(db);
    const session = await startWorkoutSession(db, { plan_id: null, date: DAY, kind: "unplanned", plan: null });
    expect(resolveCardKey(createWheelState(), session)).toBe("add");
    expect(phaseProgress(wheelCards(session)).map((p) => p.phase)).toEqual(["workout"]);
  });
});

describe("Card wheel", () => {
  it("keeps the chosen card, and starts over for another session or a missing card", async () => {
    const session = await start();
    const wheel = createWheelState();
    expect(resolveCardKey(wheel, session)).toBe("w:0");
    const second = session.movements[1]!.movement.id!;
    wheel.selectorOpen = true;
    showCard(wheel, session, movementKey(second));
    expect(wheel).toMatchObject({ key: movementKey(second), selectorOpen: false });
    expect(stageMovementId(wheel, session)).toBe(second);
    wheel.key = "m:9999";
    expect(resolveCardKey(wheel, session)).toBe("w:0");
    showCard(wheel, session, FINISH_KEY);
    wheel.logId = 9999;
    expect(resolveCardKey(wheel, session)).toBe("w:0");
  });

  it("opens a phase on its first open card", async () => {
    let session = await start();
    await updateLoggedMovement(db, session.movements[0]!.movement.id!, { skipped: true });
    session = await load(session.log.id!);
    expect(firstCardOfPhase(wheelCards(session), "workout")).toBe(movementKey(session.movements[1]!.movement.id));
    expect(movementProgress(session.movements[0]!).label).toBe("Skipped");
    expect(movementProgress(session.movements[1]!).label).toBe(`0/${session.movements[1]!.sets.length} sets`);
  });

  it("moves the rest timer with the card on stage, but not during a countdown", async () => {
    const session = await start();
    const wheel = createWheelState();
    const timer = createRestTimerState();
    syncRestTimerToSession(timer, session);
    const [, second, third] = session.movements;
    showCard(wheel, session, movementKey(second!.movement.id));
    syncRestTimerToSession(timer, session, { movementId: stageMovementId(wheel, session) });
    expect(timer.prescribedSec).toBe(second!.prescribedRestSec);
    timer.running = true;
    timer.remainingSec = 20;
    showCard(wheel, session, movementKey(third!.movement.id));
    expect(syncRestTimerToSession(timer, session, { movementId: stageMovementId(wheel, session) })).toBe(false);
    expect(timer).toMatchObject({ movementId: second!.movement.id, remainingSec: 20 });
  });

  it("rolls with transform and opacity only, and cross-fades with reduced motion", () => {
    const roll = rollPlan(400, false);
    expect([roll.duration, roll.easing]).toEqual([ROLL_MS, ROLL_EASING]);
    expect([ROLL_MS, ROLL_EASING, FADE_MS]).toEqual([380, "cubic-bezier(0.22, 1, 0.36, 1)", 150]);
    for (const frame of [...roll.outgoing, ...roll.incoming, ...roll.lip]) expect(Object.keys(frame).sort()).toEqual(["opacity", "transform"]);
    expect(roll.outgoing[1]).toMatchObject({ opacity: 0, transform: expect.stringMatching(/translateY\(-\d+px\) scale\(0\.92\)/) });
    expect(roll.incoming[0]).toMatchObject({ opacity: LIP_OPACITY, transform: expect.stringContaining(`scale(${LIP_SCALE})`) });
    const fade = rollPlan(400, true);
    expect(fade.duration).toBe(150);
    expect(JSON.stringify(fade)).not.toContain("transform");
    const css = readFileSync("src/styles/workout.css", "utf8");
    expect(css).toMatch(new RegExp(`\\.wheel-lip \\{[^}]*opacity: ${LIP_OPACITY};[^}]*scale\\(${LIP_SCALE}\\)`));
  });
});

describe("Workout page", () => {
  it("shows one card and the lip of the next, with the phases and selector above", async () => {
    const session = await start();
    const first = session.movements[0]!;
    const state = view(session, movementKey(first.movement.id));
    const html = await renderWorkoutView(state);
    expect(html.match(/data-wheel-card/g)).toHaveLength(1);
    expect(html.match(/data-wheel-lip/g)).toHaveLength(1);
    expect(html).toMatch(/data-phase="workout" aria-pressed="true"/);
    expect(html.match(/data-action="wheel-phase"/g)).toHaveLength(3);
    expect(html).toContain(`1 of ${session.movements.length + 1} ·`);
    expect(html).not.toContain("wheel-option");
    expect(html).not.toContain("§");
    state.workoutWheel.selectorOpen = true;
    const open = await renderWorkoutView(state);
    expect(open.match(/role="option"/g)).toHaveLength(session.movements.length + 1);
    expect(open.match(/aria-selected="true"/g)).toHaveLength(1);
  });

  it("keeps every movement and set action", async () => {
    const session = await start();
    const html = await renderWorkoutView(view(session, movementKey(session.movements[0]!.movement.id)));
    for (const action of ["toggle-too-easy", "toggle-skip", "open-movement-form", "save-set", "complete-sets", "open-stop-early", "wheel-toggle"]) {
      expect(html).toContain(`data-action="${action}"`);
    }
    for (const field of ["data-set-load", "data-set-reps", "data-set-rpe", "data-set-pain"]) {
      expect(html.match(new RegExp(`${field}="`, "g"))).toHaveLength(session.movements[0]!.sets.length);
    }
    expect(html).toMatch(/Last time|No prior history/);
  });

  it("labels loads by how they are counted", () => {
    expect(loadUnit("per_hand", false)).toBe("lb each");
    expect(loadUnit("total", true)).toBe("lb total (incl. bar)");
    expect(loadUnit("total", false)).toBe("lb");
    expect(loadUnit("bodyweight", false)).toBe("BW");
    const entry = (name: string, used: string[]) => ({ movement: { movement_name: name }, equipment_used: used }) as never;
    const bar = { name: "Rogue Ohio Bar", load_basis: "total", bar_weight_lb: 45 } as never;
    expect(usesBarbell(entry("Bench Press", ["Rogue Ohio Bar"]), [bar])).toBe(true);
    expect(usesBarbell(entry("Barbell Row", []), [])).toBe(true);
    expect(usesBarbell(entry("Cable Row", ["Cable Tower"]), [bar])).toBe(false);
  });
});
