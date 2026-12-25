import { afterEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { FitnessDb } from "../db/client.ts";
import { DB_NAME } from "../db/schema.ts";
import type { EquipmentRecord, MovementHistoryRecord, ProgressionStateRecord } from "../db/schema.ts";
import { loadEquipmentPreset } from "../equipment/homeGymPreset.ts";
import { barWeight, loadableWeight, nextLoad, warmupLoads, type LoadEquipment } from "../equipment/loads.ts";
import { addInjury } from "../injuries/injuries.ts";
import { seedParametersAndProfile } from "../parameters/engine.ts";
import { assembleFallbackMenu, buildWarmupSets, SAFE_STANDARD_SLOTS } from "./fallback.ts";
import { buildCalibrationWorkout, detectEquipmentCapabilities, getOrCreateDailyFixturePlan, pickMovementForPattern } from "./fixtures.ts";
import type { WorkoutPlanPayload } from "./types.ts";

/** Every total one bar and one pair each of 25, 35, 45 and 55 lb can make, by brute force. */
const barTotals = (bar: number) => {
  const totals: number[] = [];
  for (let mask = 0; mask < 16; mask++) totals.push(bar + [25, 35, 45, 55].reduce((s, p, i) => s + (mask & (1 << i) ? 2 * p : 0), 0));
  return totals;
};
const steps = (from: number, to: number, by: number) => Array.from({ length: (to - from) / by + 1 }, (_, i) => from + i * by);

/** Independent of the app's own load code, so a shared mistake cannot hide. */
function realLoads(equipment: readonly string[], basis: string): number[] {
  if (basis === "bodyweight") return [0];
  const names = equipment.join("|");
  if (/Ohio Bar/.test(names)) return barTotals(45);
  if (/Transformer Bar/.test(names)) return barTotals(55);
  if (/Dumbbells/.test(names)) return steps(10, 85, 5);
  if (/FM-6/.test(names)) return basis === "per_hand" ? steps(5, 150, 5) : steps(10, 300, 10);
  throw new Error("No known loads for " + names);
}

function expectReal(plan: WorkoutPlanPayload, where: string): number {
  let checked = 0;
  for (const ex of plan.exercises) {
    for (const s of ex.sets) {
      expect(realLoads(ex.equipment_used, s.load_basis), `${where}: ${ex.movement_name} ${s.set_type} ${s.load} lb`).toContain(s.load);
      checked++;
    }
  }
  return checked;
}

const DAYS = [14, 15, 16, 17, 18, 19, 20].map((n) => "2026-12-" + n);
const BARS = /Ohio|Transformer/;
/** The owned gym with parts of it missing, so barbell and cable paths run as well as dumbbells. */
const GYMS: Record<string, (name: string) => boolean> = {
  "full gym": () => true,
  "Ohio bar only": (n) => !/Dumbbells|FM-6|Transformer/.test(n),
  "Kabuki bar only": (n) => !/Dumbbells|FM-6|Ohio/.test(n),
  "bars and cable": (n) => !/Dumbbells/.test(n),
  "cable only": (n) => !/Dumbbells/.test(n) && !BARS.test(n)
};

let db: FitnessDb;
afterEach(() => db.close());

async function open(keep: (name: string) => boolean): Promise<EquipmentRecord[]> {
  db = await FitnessDb.open(DB_NAME, new IDBFactory());
  await seedParametersAndProfile(db);
  await loadEquipmentPreset(db, "home-gym-1");
  for (const e of await db.getAll("equipment")) {
    if (!keep(e.name)) await db.put("equipment", { ...e, removed_at: "2026-12-01T00:00:00-08:00" });
  }
  return (await db.getAll("equipment")).filter((e) => e.removed_at === null);
}

const OPTS = { setsCount: 3, repMin: 8, repMax: 10, rpeTarget: 7, restSec: 90, order: 1 };
const ALL_PATTERNS = [
  ...new Set([...Object.values(SAFE_STANDARD_SLOTS).flat(), "vertical_pull", "calves", "core_plank", "mobility_hip"])
];

describe("every planned weight can be loaded", () => {
  it.each(Object.entries(GYMS))("offline plans, calibration and fallbacks: %s", async (gym, keep) => {
    let checked = 0;
    for (const split of ["ppl_2x_6", "full_body_3"]) {
      await open(keep);
      const p = (await db.getAll("profile"))[0]!;
      await db.put("profile", { ...p, available_days_per_week: split === "ppl_2x_6" ? 6 : 3, preferred_split: split, current_training_day: DAYS[0]! });
      for (const day of DAYS) checked += expectReal((await getOrCreateDailyFixturePlan(db, day)).payload, gym + " " + day);
      checked += expectReal(await buildCalibrationWorkout(db, DAYS[0]!), gym + " calibration");
      for (const slot of Object.keys(SAFE_STANDARD_SLOTS) as Array<keyof typeof SAFE_STANDARD_SLOTS>) {
        for (const c of await assembleFallbackMenu(db, { day: DAYS[0]!, slot })) checked += expectReal(c.plan, gym + " fallback " + slot);
      }
    }
    expect(checked).toBeGreaterThan(100);
  });

  it.each(Object.entries(GYMS))("repairs old progression and calibration weights: %s", async (_gym, keep) => {
    const active = await open(keep);
    const caps = detectEquipmentCapabilities(active);
    for (const pattern of ALL_PATTERNS) {
      const key = pickMovementForPattern(pattern, caps, new Map(), new Map(), OPTS).movement_key;
      for (const load of [5, 12.5, 20, 33, 65, 75, 100, 137.5, 212, 400]) {
        const prog = new Map([[key, { last_load: load, next_suggested_load: null } as ProgressionStateRecord]]);
        const next = new Map([[key, { last_load: load, next_suggested_load: load + 2.5 } as ProgressionStateRecord]]);
        const cal = new Map([[key, { load } as never]]);
        for (const args of [[prog, new Map()], [next, new Map()], [new Map(), cal]] as const) {
          const ex = pickMovementForPattern(pattern, caps, args[0], args[1], OPTS);
          for (const s of ex.sets) expect(realLoads(ex.equipment_used, s.load_basis), `${ex.movement_name} from ${load}`).toContain(s.load);
        }
      }
    }
  });

  it("repairs weights from past sessions, their warm-ups, and the lighter injury version", async () => {
    for (const hurt of [false, true]) {
      for (const load of [20, 65, 75, 100, 142, 250]) {
        const active = await open(() => true);
        const bar = active.find((e) => /Ohio/.test(e.name))!;
        await db.add("movement_history", {
          movement_key: "barbell back squat", movement_name: "Barbell Back Squat", date: "2026-12-12", log_id: 1, log_kind: "prescribed",
          equipment_used: [bar.name], load_basis: "total", top_load: load, skipped: false, pain_rating: null, too_easy: false,
          pain_flag_area: null, prescribed: null, user_override: null,
          sets: [1, 2, 3].map((n) => ({ set_number: n, set_type: "working", reps: 8, load, completed: true }))
        } as unknown as MovementHistoryRecord);
        if (hurt) {
          const id = await addInjury(db, { body_area: "knee_l", severity: "mild", source: "manual", description: "", restrictions: [] } as never);
          const inj = (await db.getAll("injuries"))[0]!;
          expect(id).toBeTruthy();
          await db.put("injuries", { ...inj, rating_history: [{ rated_at: "2026-12-13T08:00:00-08:00", pain_rating: 7, context: "pre_workout" }] } as never);
        }
        const menu = await assembleFallbackMenu(db, { day: DAYS[0]!, slot: "legs", now: new Date("2026-12-14T12:00:00Z") });
        for (const c of menu) expectReal(c.plan, `squat logged at ${load}`);
        const squats = menu.flatMap((c) => c.plan.exercises).filter((e) => e.movement_name === "Barbell Back Squat");
        if (!hurt) expect(squats.length).toBeGreaterThan(0);
        for (const s of squats.flatMap((e) => e.sets)) expect(s.load).toBeLessThanOrEqual(Math.max(45, load));
      }
    }
  });
});

describe("loadable weights", () => {
  const ohio: LoadEquipment = { name: "Rogue Ohio Bar, 45 lb", load_basis: "total", load_options_lb: null };
  const kabuki: LoadEquipment = { name: "Kabuki Transformer Bar", load_basis: "total", load_options_lb: null, profile: { load_specs: "Unloaded weight 25 kg (~55 lb)" } };
  const bumpers: LoadEquipment = {
    name: "Bumper Plates", load_basis: "total", load_options_lb: [25, 35, 45, 55], profile: { load_specs: "2×25, 2×35, 2×45, 2×55 lb" }
  };

  it("counts the bar in every barbell total and never goes below it", () => {
    const at = (bar: LoadEquipment, n: number) => loadableWeight(n, [bar], "total", [bar, bumpers]);
    expect([20, 45, 65, 75, 94, 95, 114, 365, 500].map((n) => at(ohio, n))).toEqual([45, 45, 45, 45, 45, 95, 95, 365, 365]);
    expect([20, 65, 104, 105, 500].map((n) => at(kabuki, n))).toEqual([55, 55, 55, 105, 375]);
  });

  it("reads a bar's own weight, not a set size or rating beside it", () => {
    const bar = (name: string, load_specs = "") => barWeight({ name, load_basis: "total", load_options_lb: null, profile: { load_specs } });
    expect(bar("Olympic Barbell 300 lb Set")).toBe(45);
    expect(bar("Barbell", "Rated to 1500 lb. Bar weight 35 lb.")).toBe(35);
    expect(bar("Barbell 15 kg")).toBe(35);
    expect(bar("EZ Curl Bar")).toBe(25);
  });

  it("stays above the bar in 5 lb steps when no plates are listed, without capping the lift", () => {
    expect([20, 45, 52, 137, 405].map((n) => loadableWeight(n, [ohio], "total", [ohio]))).toEqual([45, 45, 50, 135, 405]);
    expect(nextLoad(135, 5, [ohio], "total", [ohio])).toBe(140);
    // Sizes known but not how many: combinations only, and still no cap.
    const loose = { ...bumpers, profile: null };
    expect([65, 95, 100, 595].map((n) => loadableWeight(n, [ohio], "total", [ohio, loose]))).toEqual([45, 95, 95, 595]);
    // A plate entry with no sizes says nothing about what can be loaded.
    expect(loadableWeight(225, [ohio], "total", [ohio, { ...bumpers, load_options_lb: null, profile: null }])).toBe(225);
  });

  it("warms up with the empty bar when no plates are listed", () => {
    const working = { set_number: 1, set_type: "working" as const, rep_min: 5, rep_max: 5, load: 135, load_basis: "total" as const, rest_sec: 120, rpe_target: 8 };
    const warm = buildWarmupSets(working, 1, 50, warmupLoads([ohio], "total", [ohio]));
    expect(warm.map((s) => s.load)).toEqual([45]);
    expect(buildWarmupSets({ ...working, load: 45 }, 1, 50, warmupLoads([ohio], "total", [ohio, bumpers]))).toEqual([]);
  });

  it("does not pick a pad, collars or a cable handle as something to load", () => {
    const gear = (name: string) => ({ id: 1, name, is_cardio: false, load_basis: "total", load_options_lb: null, removed_at: null }) as unknown as EquipmentRecord;
    const caps = detectEquipmentCapabilities(["Barbell Pad", "Barbell Collars", "Barbell Plates", "V-Grip Cable Attachment"].map(gear));
    expect(caps).toMatchObject({ barbell: null, cable: null });
    expect(detectEquipmentCapabilities([gear("Barbell Pad"), gear("Rogue Barbell")]).barbell?.name).toBe("Rogue Barbell");
  });
});
