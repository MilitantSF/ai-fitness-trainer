
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { FitnessDb } from "../db/client.ts";
import { DB_NAME } from "../db/schema.ts";
import { getEffectiveParameters, seedParametersAndProfile, updateParameter } from "../parameters/engine.ts";
import { loadEquipmentPreset } from "../equipment/homeGymPreset.ts";
import {
  addMovementToSession,
  finishWorkoutSession,
  loadWorkoutSession,
  startWorkoutSession,
  upsertLoggedSet
} from "../logging/logger.ts";
import { assembleFallbackMenu } from "../plans/fallback.ts";
import { buildCalibrationWorkout, getOrCreateDailyFixturePlan } from "../plans/fixtures.ts";
import { renderWorkoutView } from "../ui/workoutView.ts";
import { movementKey } from "../ui/workoutWheel.ts";
import type { AppState } from "../ui/state.ts";
import { formatRpe, renderRpeOptions, toWholeRpe } from "../rpe.ts";
import { renderPromptP2 } from "./prompt.ts";
import { normalizeWholeNumberRpe } from "./normalize.ts";
import { WORKOUT_V2_RESPONSE_SCHEMA } from "./config.ts";

describe("CL-61 whole-number integer RPE (1-10) everywhere", () => {
  let db: FitnessDb | null = null;
  afterEach(() => {
    db?.close();
    db = null;
  });
  async function openSeeded(): Promise<FitnessDb> {
    db = await FitnessDb.open(DB_NAME, new IDBFactory());
    await seedParametersAndProfile(db);
    await loadEquipmentPreset(db, "home-gym-1");
    return db;
  }

  it("toWholeRpe rounds down and clamps to 1..10", () => {
    expect(toWholeRpe(7.5)).toBe(7);
    expect(toWholeRpe(8.2)).toBe(8);
    expect(toWholeRpe(6.5)).toBe(6);
    expect(toWholeRpe(0)).toBe(1);
    expect(toWholeRpe(12)).toBe(10);
    expect(formatRpe(7.5)).toBe("7");
    expect(formatRpe(8)).toBe("8");
    expect(formatRpe(null)).toBe("7");
  });

  it("normalize.ts rounds fractional rpe_target values (7.5 -> 7, 8.2 -> 8) and clamps to 1..10", () => {
    const raw = {
      exercises: [
        { sets: [{ rpe_target: 7.5 }, { rpe_target: 8.2 }, { rpe_target: 0.4 }, { rpe_target: 11 }] },
        { sets: [{ rpe_target: 6 }] }
      ]
    };
    const out = normalizeWholeNumberRpe(raw);
    const ex = (out.value as typeof raw).exercises;
    expect(ex[0]!.sets.map((s) => s.rpe_target)).toEqual([7, 8, 1, 10]);
    expect(ex[1]!.sets[0]!.rpe_target).toBe(6);
    expect(out.normalizations).toHaveLength(1);
    expect(raw.exercises[0]!.sets[0]!.rpe_target).toBe(7.5); // input not mutated

    const clean = { exercises: [{ sets: [{ rpe_target: 7 }] }] };
    const same = normalizeWholeNumberRpe(clean);
    expect(same.value).toBe(clean);
    expect(same.normalizations).toEqual([]);
  });

  it("strict schema declares rpe_target as integer and prompt requires whole-number RPE", async () => {
    const schemaText = JSON.stringify(WORKOUT_V2_RESPONSE_SCHEMA);
    expect(schemaText).toContain('"rpe_target":{"type":"integer"}');
    expect(schemaText).not.toContain('"rpe_target":{"type":"number"}');
    const d = await openSeeded();
    const prompt = renderPromptP2(await getEffectiveParameters(d));
    expect(prompt).toContain("CL-61 WHOLE-NUMBER RPE");
    expect(prompt).toMatch(/whole-number integer from 1 to 10/);
    expect(prompt).toContain("NEVER use fractional RPE");
  });

  it("fallback, calibration, and daily fixture plans produce only integer rpe_target values", async () => {
    const d = await openSeeded();
    const check = (payload: { exercises: Array<{ sets: Array<{ rpe_target: number }> }> }) => {
      let n = 0;
      for (const ex of payload.exercises) for (const s of ex.sets) {
        expect(Number.isInteger(s.rpe_target)).toBe(true);
        expect(s.rpe_target).toBeGreaterThanOrEqual(1);
        expect(s.rpe_target).toBeLessThanOrEqual(10);
        n++;
      }
      return n;
    };
    expect(check(await buildCalibrationWorkout(d, "2026-12-18"))).toBeGreaterThan(0);
    const fixture = await getOrCreateDailyFixturePlan(d, "2026-12-18");
    check(fixture.payload);
    const menu = await assembleFallbackMenu(d, { day: "2026-12-18", slot: "full body" });
    expect(menu.length).toBeGreaterThan(0);
    for (const c of menu) check(c.plan);
  });

  it("logger rounds logged set RPE and session RPE to whole numbers", async () => {
    const d = await openSeeded();
    const plan = await buildCalibrationWorkout(d, "2026-12-18");
    // Simulate an old fractional prescription stored before CL-61.
    for (const ex of plan.exercises) for (const s of ex.sets) s.rpe_target = 6.5;
    const session = await startWorkoutSession(d, { plan_id: null, date: "2026-12-18", kind: "calibration", plan });
    for (const m of session.movements) for (const s of m.sets) expect(s.rpe).toBe(6);

    const first = session.movements[0]!.sets[0]!;
    const updated = await upsertLoggedSet(d, { ...first, rpe: 8.2, completed: true });
    expect(updated.rpe).toBe(8);
    const again = await upsertLoggedSet(d, { ...first, rpe: 7.5, completed: true, client_logged_at: "2099-01-01T00:00:00.000Z" });
    expect(again.rpe).toBe(7);

    const mov = await addMovementToSession(d, session.log.id!, {
      movement_name: "Test Curl",
      load_basis: "per_hand",
      sets_count: 1,
      load: 20,
      reps: 10,
      rpe: 9.6
    });
    const added = (await loadWorkoutSession(d, session.log.id!))!.movements.find((m) => m.movement.id === mov.id)!;
    expect(added.sets[0]!.rpe).toBe(9);

    const finished = await finishWorkoutSession(d, session.log.id!, { session_rpe: 6.5 });
    expect(finished.session_rpe).toBe(6);
  });

  it("RPE pickers are native selects with whole numbers 1-10 and anchor labels", async () => {
    const opts = renderRpeOptions(8);
    expect(opts.match(/<option /g)).toHaveLength(10);
    expect(opts).toContain('<option value="1">1 — Very Easy</option>');
    expect(opts).toContain('<option value="5">5 — Moderate</option>');
    expect(opts).toContain('<option value="10">10 — All Out</option>');
    expect(opts).toContain('<option value="8" selected>8</option>');
    const optional = renderRpeOptions(null, { optional: true });
    expect(optional.match(/<option /g)).toHaveLength(11);
    expect(optional).toContain('<option value="" selected>—</option>');

    const d = await openSeeded();
    const plan = await buildCalibrationWorkout(d, "2026-12-18");
    plan.exercises[0]!.sets[0]!.rpe_target = 7.5;
    const session = await startWorkoutSession(d, { plan_id: null, date: "2026-12-18", kind: "calibration", plan });
    const state = {
      db: d,
      activeSession: session,
      workoutWheel: { logId: session.log.id, key: movementKey(session.movements[0]!.movement.id), selectorOpen: false }
    } as unknown as AppState;
    const setsHtml = await renderWorkoutView(state);
    state.workoutWheel.key = "finish";
    const html = setsHtml + (await renderWorkoutView(state));
    expect(html).toContain("<select data-set-rpe=");
    expect(html).not.toMatch(/<input[^>]*data-set-rpe/);
    expect(html).not.toContain('step="0.5" min="1" max="10"');
    expect(html).not.toMatch(/<input[^>]*name="session_rpe"/);
    expect(html).toContain('name="session_rpe"');
    expect(html).toContain("1 — Very Easy");
    expect(html).not.toMatch(/RPE \d+\.\d/);
  });

  it("the workout handlers save the set RPE select on change to IndexedDB", () => {
    const src = readFileSync(new URL("../ui/handlers/workoutHandlers.ts", import.meta.url), "utf8");
    expect(src).toMatch(/querySelectorAll<HTMLSelectElement>\("select\[data-set-rpe\]"\)/);
    const block = src.slice(src.indexOf('select[data-set-rpe]'));
    expect(block.slice(0, 1200)).toContain('addEventListener("change"');
    expect(block.slice(0, 1200)).toContain("upsertLoggedSet(");
  });

  it("RPE parameters are integer settings and legacy fractional values are upgraded", async () => {
    const d = await openSeeded();
    const defs = await d.getAll("parameter_definitions");
    const rpeDefs = defs.filter((x) => x.unit === "rpe");
    expect(rpeDefs.length).toBe(5);
    for (const def of rpeDefs) expect(def.value_type).toBe("integer");
    await expect(updateParameter(d, { key: "rpe_max", value: 8.5 })).rejects.toThrow(/integer/);

    // Existing install from before CL-61: definition typed "number", saved override 8.5.
    const rpeMax = (await d.get("parameter_definitions", "rpe_max"))!;
    await d.put("parameter_definitions", { ...rpeMax, value_type: "number" });
    await d.put("user_parameters", { key: "rpe_max", value: 8.5, enabled: true, reason: null, updated_at: "2026-12-01T00:00:00.000Z" });
    await seedParametersAndProfile(d);
    expect((await d.get("parameter_definitions", "rpe_max"))!.value_type).toBe("integer");
    expect((await d.get("user_parameters", "rpe_max"))!.value).toBe(8);
  });
});
