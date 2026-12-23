import { afterEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { FitnessDb } from "../db/client.ts";
import { DB_NAME } from "../db/schema.ts";
import { seedParametersAndProfile } from "../parameters/engine.ts";
import {
  getSessionCardio,
  getSessionWarmup,
  startWorkoutSession,
  toggleSessionCardioDone,
  toggleSessionWarmupDone
} from "./logger.ts";
import type { WorkoutPlanPayload } from "../plans/types.ts";
import { renderWorkoutView } from "../ui/workoutView.ts";
import type { AppState } from "../ui/state.ts";

function plan(): WorkoutPlanPayload {
  return {
    source: "fallback",
    fallback_tier: "safe_standard",
    day: "2026-12-23",
    goal_type: "hypertrophy",
    session_type: "hypertrophy",
    day_label: "Safe Standard — PUSH",
    day_kind: "training",
    today_target: null,
    fallback_slot: "push",
    hard_groups: ["chest"],
    est_minutes: 40,
    warmup: { equipment_name: "Rogue Echo Rower", minutes: 5 },
    cardio_session: { equipment_name: "Rogue Echo Rower", minutes: 20, effort: "moderate", timing: "after_resistance" },
    exercises: [
      {
        movement_name: "Dumbbell Bench Press",
        movement_key: "dumbbell bench press",
        exercise_order: 1,
        category: "main",
        movement_pattern: "horizontal_push",
        equipment_used: ["Adjustable Dumbbells"],
        load_basis: "per_hand",
        primary_groups: ["chest"],
        secondary_groups: [],
        unilateral: false,
        note: null,
        sets: [1, 2, 3].map((n) => ({
          set_number: n,
          set_type: "working" as const,
          load: 40,
          load_basis: "per_hand" as const,
          reps: 10,
          reps_max: null,
          rpe: 7,
          rest_sec: 90
        }))
      }
    ]
  } as unknown as WorkoutPlanPayload;
}

describe("Warm-up and cardio completion toggle in place (review Item 1)", () => {
  let db: FitnessDb | null = null;
  afterEach(() => {
    db?.close();
    db = null;
  });

  async function setup() {
    const d = await FitnessDb.open(DB_NAME, new IDBFactory());
    db = d;
    await seedParametersAndProfile(d);
    const session = await startWorkoutSession(d, { plan_id: null, date: "2026-12-23", kind: "fallback", plan: plan() });
    const state = {
      db: d,
      activeSession: session,
      workoutAccordion: { expandedMovementId: null, userCollapsed: false }
    } as unknown as AppState;
    return { d, session, state, logId: session.log.id! };
  }

  it("warm-up: check → uncheck → re-check round-trips in logged_cardio", async () => {
    const { d, state, logId } = await setup();
    let html = await renderWorkoutView(state);
    expect(html).toContain('aria-label="Mark Warm-up Done"');
    expect(html).toMatch(/data-action="complete-warmup"[^>]*aria-pressed="false"/);

    expect(await toggleSessionWarmupDone(d, logId)).toBe(true);
    expect((await d.getAll("logged_cardio")).filter((r) => r.kind === "warmup")).toHaveLength(1);
    html = await renderWorkoutView(state);
    expect(html).toContain('aria-label="Undo Warm-up Done"');
    expect(html).toMatch(/data-action="complete-warmup"[^>]*aria-pressed="true"/);
    expect(html).not.toMatch(/data-action="complete-warmup"[^>]*disabled/);

    expect(await toggleSessionWarmupDone(d, logId)).toBe(false);
    expect((await d.getAll("logged_cardio")).filter((r) => r.kind === "warmup")).toHaveLength(0);
    expect((await getSessionWarmup(d, logId)).done).toBe(false);
    html = await renderWorkoutView(state);
    expect(html).toContain('aria-label="Mark Warm-up Done"');
    expect(html).not.toContain("✓ Warm-up done");

    expect(await toggleSessionWarmupDone(d, logId)).toBe(true);
    expect((await d.getAll("logged_cardio")).filter((r) => r.kind === "warmup")).toHaveLength(1);
  });

  it("cardio: check → uncheck → re-check round-trips in logged_cardio", async () => {
    const { d, state, logId } = await setup();
    const cardio = await getSessionCardio(d, logId);
    expect(cardio.cardio).not.toBeNull();

    expect(await toggleSessionCardioDone(d, logId)).toBe(true);
    expect((await d.getAll("logged_cardio")).filter((r) => r.kind === "dedicated")).toHaveLength(1);
    let html = await renderWorkoutView(state);
    expect(html).toContain('aria-label="Undo Cardio Done"');
    expect(html).toMatch(/data-action="complete-cardio"[^>]*aria-pressed="true"/);

    expect(await toggleSessionCardioDone(d, logId)).toBe(false);
    expect((await d.getAll("logged_cardio")).filter((r) => r.kind === "dedicated")).toHaveLength(0);
    html = await renderWorkoutView(state);
    expect(html).toContain('aria-label="Mark Cardio Done"');

    expect(await toggleSessionCardioDone(d, logId)).toBe(true);
    const rows = (await d.getAll("logged_cardio")).filter((r) => r.kind === "dedicated");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ log_id: logId, equipment_name: "Rogue Echo Rower", minutes: 20, effort: "moderate" });
  });

  it("undoing one does not touch the other", async () => {
    const { d, logId } = await setup();
    await toggleSessionWarmupDone(d, logId);
    await toggleSessionCardioDone(d, logId);
    await toggleSessionWarmupDone(d, logId);
    const kinds = (await d.getAll("logged_cardio")).map((r) => r.kind);
    expect(kinds).toEqual(["dedicated"]);
    await toggleSessionCardioDone(d, logId);
    await toggleSessionWarmupDone(d, logId);
    await toggleSessionCardioDone(d, logId);
    expect((await d.getAll("logged_cardio")).map((r) => r.kind)).toEqual(["warmup", "dedicated"]);
    await toggleSessionCardioDone(d, logId);
    expect((await d.getAll("logged_cardio")).map((r) => r.kind)).toEqual(["warmup"]);
  });
});
