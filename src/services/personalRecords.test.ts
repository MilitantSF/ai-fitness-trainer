import { afterEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { FitnessDb } from "../db/client.ts";
import { DB_NAME, DB_VERSION } from "../db/schema.ts";
import type { LoadBasis, SetType, WorkoutLogState } from "../db/enums.ts";
import { normalizeMovementKey } from "../catalog/catalog.ts";
import {
  buildPersonalRecordsForGrok,
  categorizeByName,
  categorizeMovement,
  computePrBadges,
  derivePersonalRecords,
  estimateOneRepMax,
  loadPersonalRecords,
  loadPrSourceData,
  priorBaselineFor,
  recordsForCategory,
  type PersonalRecord,
  type ResistanceRecord
} from "./personalRecords.ts";
import { buildGrokRequestPayload } from "../grok/requestBuilder.ts";
import { renderPromptP2 } from "../grok/prompt.ts";
import { seedParametersAndProfile } from "../parameters/engine.ts";

let db: FitnessDb | null = null;
afterEach(() => {
  db?.close();
  db = null;
});

async function openDb(): Promise<FitnessDb> {
  db = await FitnessDb.open(DB_NAME, new IDBFactory());
  return db;
}

interface SetSpec {
  load?: number;
  reps?: number;
  set_type?: SetType;
  completed?: boolean;
  load_basis?: LoadBasis;
}

let uuidCounter = 0;

async function addSession(
  d: FitnessDb,
  date: string,
  movements: Array<{ name: string; skipped?: boolean; sets: SetSpec[] }>,
  state: WorkoutLogState = "completed"
): Promise<{ logId: number; uuids: string[][] }> {
  const logId = Number(
    await d.add("workout_logs", {
      client_uuid: `log-${++uuidCounter}`,
      plan_id: null,
      date,
      kind: "unplanned",
      state,
      started_at: `${date}T10:00:00-08:00`,
      ended_at: state === "completed" ? `${date}T11:00:00-08:00` : null,
      session_rpe: null,
      stop_reason: null,
      notes: null
    })
  );
  const uuids: string[][] = [];
  let order = 0;
  for (const m of movements) {
    order++;
    const movId = Number(
      await d.add("logged_movements", {
        log_id: logId,
        movement_key: normalizeMovementKey(m.name),
        movement_name: m.name,
        exercise_order: order,
        too_easy: false,
        skipped: m.skipped ?? false,
        substituted_for_key: null,
        pain_flag_area: null,
        pain_rating: null
      })
    );
    const row: string[] = [];
    let n = 0;
    for (const s of m.sets) {
      n++;
      const uuid = `set-${++uuidCounter}`;
      await d.add("logged_sets", {
        client_uuid: uuid,
        logged_movement_id: movId,
        set_number: n,
        set_type: s.set_type ?? "working",
        reps: s.reps ?? 5,
        target_reps: null,
        load: s.load ?? 100,
        load_basis: s.load_basis ?? "total",
        completed: s.completed ?? true,
        rpe: null,
        pain_flag: false,
        pain_rating: null,
        client_logged_at: `${date}T10:30:00-08:00`
      });
      row.push(uuid);
    }
    uuids.push(row);
  }
  return { logId, uuids };
}

async function addCardio(
  d: FitnessDb,
  logId: number,
  equipment_name: string,
  minutes: number,
  kind: "dedicated" | "warmup" = "dedicated"
): Promise<void> {
  await d.add("logged_cardio", { log_id: logId, equipment_name, kind, minutes, effort: "moderate" });
}

function find(records: PersonalRecord[], name: string): ResistanceRecord {
  const r = records.find((x) => x.exercise === name);
  if (!r || r.kind !== "resistance") throw new Error(`missing ${name}`);
  return r;
}

describe("CL-62 personal records derivation", () => {
  it("estimates 1RM with Epley for 1-12 reps only", () => {
    expect(estimateOneRepMax(225, 1)).toBe(225);
    expect(estimateOneRepMax(200, 5)).toBe(Math.round(200 * (1 + 5 / 30)));
    expect(estimateOneRepMax(100, 12)).toBe(140);
    expect(estimateOneRepMax(100, 13)).toBeNull();
    expect(estimateOneRepMax(0, 5)).toBeNull();
  });

  it("buckets movements into upper, lower, and core by keywords", () => {
    for (const n of ["Barbell Bench Press", "Lat Pulldown", "Dumbbell Curl", "Pull-Up", "Cable Fly", "Lateral Raise", "Overhead Press"]) {
      expect(categorizeByName(n), n).toBe("upper");
    }
    for (const n of ["Back Squat", "Deadlift", "Romanian Deadlift RDL", "Walking Lunge", "Leg Press", "Calf Raise", "Hip Thrust", "Leg Curl"]) {
      expect(categorizeByName(n), n).toBe("lower");
    }
    for (const n of ["Plank", "Cable Crunch", "Pallof Press", "Hanging Leg Raise", "Ab Wheel Rollout", "Dead Bug", "Farmer Carry"]) {
      expect(categorizeByName(n), n).toBe("core");
    }
  });

  it("prefers stored primary muscle-group metadata over name keywords", () => {
    const groups = new Map([["mystery move", ["glutes"] as const]]);
    expect(categorizeMovement("Mystery Move", "mystery move", groups)).toBe("lower");
    const core = new Map([["bench press", ["core"] as const]]);
    expect(categorizeMovement("Bench Press", "bench press", core)).toBe("core");
    expect(categorizeMovement("Bench Press", "bench press")).toBe("upper");
  });

  it("derives heaviest set, estimated 1RM, and best set volume with dates", async () => {
    const d = await openDb();
    await addSession(d, "2026-12-01", [{ name: "Bench Press", sets: [{ load: 185, reps: 5 }, { load: 135, reps: 12 }] }]);
    await addSession(d, "2026-12-08", [{ name: "Bench Press", sets: [{ load: 225, reps: 2 }, { load: 155, reps: 12 }] }]);
    const rec = find(await loadPersonalRecords(d), "Bench Press");
    expect(rec.mode).toBe("weighted");
    expect(rec.category).toBe("upper");
    expect(rec.heaviest).toEqual({ load: 225, reps: 2, date: "2026-12-08" });
    // 155x12 = 217; 135x12 = 189; 185x5 = 215.8; 225x2 = 240
    expect(rec.estOneRepMax?.value).toBe(240);
    expect(rec.estOneRepMax?.date).toBe("2026-12-08");
    expect(rec.bestVolume?.volume).toBe(1860);
    expect(rec.bestVolume?.date).toBe("2026-12-08");
    expect(rec.headline).toBe("225 lb × 2");
  });

  it("excludes warm-up sets, incomplete sets, skipped movements, and 0-rep sets", async () => {
    const d = await openDb();
    await addSession(d, "2026-12-01", [
      {
        name: "Back Squat",
        sets: [
          { load: 315, reps: 5, set_type: "warmup" },
          { load: 405, reps: 1, completed: false },
          { load: 300, reps: 0 },
          { load: 225, reps: 5 }
        ]
      },
      { name: "Leg Press", skipped: true, sets: [{ load: 900, reps: 5 }] }
    ]);
    const records = await loadPersonalRecords(d);
    const squat = find(records, "Back Squat");
    expect(squat.heaviest?.load).toBe(225);
    expect(squat.category).toBe("lower");
    expect(records.find((r) => r.exercise === "Leg Press")).toBeUndefined();
  });

  it("counts back-off sets as eligible working sets", async () => {
    const d = await openDb();
    await addSession(d, "2026-12-01", [{ name: "Deadlift", sets: [{ load: 300, reps: 3 }, { load: 250, reps: 8, set_type: "backoff" }] }]);
    const rec = find(await loadPersonalRecords(d), "Deadlift");
    expect(rec.bestVolume?.volume).toBe(2000);
  });

  it("omits estimated 1RM when every set is over 12 reps", async () => {
    const d = await openDb();
    await addSession(d, "2026-12-01", [{ name: "Leg Extension", sets: [{ load: 80, reps: 15 }, { load: 70, reps: 20 }] }]);
    const rec = find(await loadPersonalRecords(d), "Leg Extension");
    expect(rec.estOneRepMax).toBeNull();
    expect(rec.estOneRepMaxUnavailable).toBe(true);
  });

  it("tracks max reps for bodyweight movements", async () => {
    const d = await openDb();
    await addSession(d, "2026-12-01", [{ name: "Pull-Up", sets: [{ load: 0, reps: 8, load_basis: "bodyweight" }] }]);
    await addSession(d, "2026-12-05", [{ name: "Pull-Up", sets: [{ load: 0, reps: 12, load_basis: "bodyweight" }, { load: 0, reps: 10, load_basis: "bodyweight" }] }]);
    const rec = find(await loadPersonalRecords(d), "Pull-Up");
    expect(rec.mode).toBe("bodyweight");
    expect(rec.maxReps).toEqual({ reps: 12, date: "2026-12-05" });
    expect(rec.headline).toBe("12 reps");
    expect(rec.milestones).toEqual([{ date: "2026-12-05", label: "12 reps" }]);
  });

  it("records up to 3 most recent PR milestones, newest first, excluding the first-session baseline", async () => {
    const d = await openDb();
    const loads = [100, 110, 120, 130, 140];
    for (let i = 0; i < loads.length; i++) {
      await addSession(d, `2026-12-0${i + 1}`, [{ name: "Barbell Row", sets: [{ load: loads[i]!, reps: 5 }] }]);
    }
    const rec = find(await loadPersonalRecords(d), "Barbell Row");
    expect(rec.milestones.map((m) => m.date)).toEqual(["2026-12-05", "2026-12-04", "2026-12-03"]);
    expect(rec.milestones[0]?.label).toBe("140 lb × 5");
  });

  it("does not list a milestone when later sessions fail to beat the baseline", async () => {
    const d = await openDb();
    await addSession(d, "2026-12-01", [{ name: "Barbell Row", sets: [{ load: 100, reps: 5 }] }]);
    await addSession(d, "2026-12-03", [{ name: "Barbell Row", sets: [{ load: 100, reps: 5 }, { load: 90, reps: 5 }] }]);
    const rec = find(await loadPersonalRecords(d), "Barbell Row");
    expect(rec.milestones).toEqual([]);
  });

  it("derives cardio records by machine, excluding warm-up cardio", async () => {
    const d = await openDb();
    const a = await addSession(d, "2026-12-01", []);
    const b = await addSession(d, "2026-12-03", []);
    await addCardio(d, a.logId, "Rower", 20);
    await addCardio(d, b.logId, "Rower", 30);
    await addCardio(d, b.logId, "Bike", 60, "warmup");
    await addCardio(d, b.logId, "Treadmill", 25);
    const records = await loadPersonalRecords(d);
    const cardio = recordsForCategory(records, "cardio");
    expect(cardio.map((c) => c.exercise).sort()).toEqual(["Rower", "Treadmill"]);
    const rower = cardio.find((c) => c.exercise === "Rower")!;
    expect(rower.kind).toBe("cardio");
    if (rower.kind === "cardio") {
      expect(rower.bestMinutes).toEqual({ minutes: 30, date: "2026-12-03" });
      expect(rower.sessions).toBe(2);
    }
    expect(rower.headline).toBe("30 min");
  });

  it("excludes in-progress sessions from the PR Log", async () => {
    const d = await openDb();
    await addSession(d, "2026-12-01", [{ name: "Bench Press", sets: [{ load: 135, reps: 5 }] }]);
    await addSession(d, "2026-12-02", [{ name: "Bench Press", sets: [{ load: 300, reps: 5 }] }], "in_progress");
    expect(find(await loadPersonalRecords(d), "Bench Press").heaviest?.load).toBe(135);
  });

  it("needs no schema migration: no PR schema migration and no PR store exists", async () => {
    const d = await openDb();
    expect(DB_VERSION).toBeGreaterThanOrEqual(1);
    const names = Array.from(d.raw.objectStoreNames);
    expect(names.some((n) => /record|pr_/i.test(n))).toBe(false);
  });
});

describe("CL-62 PR badge detection", () => {
  it("never flags a PR on the first-ever session of a movement", async () => {
    const d = await openDb();
    const s = await addSession(d, "2026-12-01", [{ name: "Bench Press", sets: [{ load: 135, reps: 5 }, { load: 155, reps: 5 }, { load: 185, reps: 3 }] }]);
    const badges = computePrBadges(await loadPrSourceData(d));
    for (const u of s.uuids[0]!) expect(badges.prSetUuids.has(u)).toBe(false);
    const base = priorBaselineFor(await loadPrSourceData(d), "bench press", s.logId);
    expect(base.established).toBe(false);
  });

  it("flags a heavier set, a higher est 1RM, or a higher set volume in a later session", async () => {
    const d = await openDb();
    await addSession(d, "2026-12-01", [{ name: "Bench Press", sets: [{ load: 185, reps: 5 }] }]);
    const heavier = await addSession(d, "2026-12-03", [{ name: "Bench Press", sets: [{ load: 190, reps: 3 }] }]);
    const badges1 = computePrBadges(await loadPrSourceData(d));
    expect(badges1.prSetUuids.has(heavier.uuids[0]![0]!)).toBe(true);

    // Same load, more reps -> higher est 1RM and volume.
    const moreReps = await addSession(d, "2026-12-05", [{ name: "Bench Press", sets: [{ load: 190, reps: 6 }] }]);
    const badges2 = computePrBadges(await loadPrSourceData(d));
    expect(badges2.prSetUuids.has(moreReps.uuids[0]![0]!)).toBe(true);

    // Lighter load but more total volume (185x5=925; 150x8=1200) and not heavier.
    const volume = await addSession(d, "2026-12-07", [{ name: "Bench Press", sets: [{ load: 150, reps: 8 }] }]);
    const badges3 = computePrBadges(await loadPrSourceData(d));
    expect(badges3.prSetUuids.has(volume.uuids[0]![0]!)).toBe(true);

    const worse = await addSession(d, "2026-12-09", [{ name: "Bench Press", sets: [{ load: 150, reps: 5 }, { load: 185, reps: 5 }] }]);
    const badges4 = computePrBadges(await loadPrSourceData(d));
    for (const u of worse.uuids[0]!) expect(badges4.prSetUuids.has(u)).toBe(false);
  });

  it("never flags warm-up, incomplete, or 0-rep sets, even if heavier than the baseline", async () => {
    const d = await openDb();
    await addSession(d, "2026-12-01", [{ name: "Back Squat", sets: [{ load: 185, reps: 5 }] }]);
    const s = await addSession(d, "2026-12-03", [
      {
        name: "Back Squat",
        sets: [
          { load: 250, reps: 5, set_type: "warmup" },
          { load: 260, reps: 5, completed: false },
          { load: 270, reps: 0 }
        ]
      }
    ]);
    const badges = computePrBadges(await loadPrSourceData(d));
    for (const u of s.uuids[0]!) expect(badges.prSetUuids.has(u)).toBe(false);
  });

  it("flags bodyweight rep PRs only against a prior bodyweight baseline", async () => {
    const d = await openDb();
    const first = await addSession(d, "2026-12-01", [{ name: "Push-Up", sets: [{ load: 0, reps: 20, load_basis: "bodyweight" }] }]);
    const second = await addSession(d, "2026-12-03", [{ name: "Push-Up", sets: [{ load: 0, reps: 25, load_basis: "bodyweight" }, { load: 0, reps: 20, load_basis: "bodyweight" }] }]);
    const badges = computePrBadges(await loadPrSourceData(d));
    expect(badges.prSetUuids.has(first.uuids[0]![0]!)).toBe(false);
    expect(badges.prSetUuids.has(second.uuids[0]![0]!)).toBe(true);
    expect(badges.prSetUuids.has(second.uuids[0]![1]!)).toBe(false);
  });

  it("flags PRs inside an in-progress session against completed prior sessions", async () => {
    const d = await openDb();
    await addSession(d, "2026-12-01", [{ name: "Overhead Press", sets: [{ load: 95, reps: 5 }] }]);
    const live = await addSession(d, "2026-12-03", [{ name: "Overhead Press", sets: [{ load: 100, reps: 5 }, { load: 90, reps: 5, completed: false }] }], "in_progress");
    const badges = computePrBadges(await loadPrSourceData(d));
    expect(badges.prSetUuids.has(live.uuids[0]![0]!)).toBe(true);
    expect(badges.prSetUuids.has(live.uuids[0]![1]!)).toBe(false);
  });

  it("compares against strictly earlier sessions, so later sessions do not erase an earlier PR badge", async () => {
    const d = await openDb();
    await addSession(d, "2026-12-01", [{ name: "Bench Press", sets: [{ load: 135, reps: 5 }] }]);
    const pr = await addSession(d, "2026-12-03", [{ name: "Bench Press", sets: [{ load: 145, reps: 5 }] }]);
    await addSession(d, "2026-12-05", [{ name: "Bench Press", sets: [{ load: 185, reps: 5 }] }]);
    const badges = computePrBadges(await loadPrSourceData(d));
    expect(badges.prSetUuids.has(pr.uuids[0]![0]!)).toBe(true);
  });

  it("reflects History edits because records are derived from logged sets", async () => {
    const d = await openDb();
    await addSession(d, "2026-12-01", [{ name: "Bench Press", sets: [{ load: 135, reps: 5 }] }]);
    const second = await addSession(d, "2026-12-03", [{ name: "Bench Press", sets: [{ load: 145, reps: 5 }] }]);
    const sets = await d.getAll("logged_sets");
    const target = sets.find((s) => s.client_uuid === second.uuids[0]![0]!)!;
    await d.put("logged_sets", { ...target, load: 125 });
    const badges = computePrBadges(await loadPrSourceData(d));
    expect(badges.prSetUuids.has(target.client_uuid)).toBe(false);
    expect(find(await loadPersonalRecords(d), "Bench Press").heaviest?.load).toBe(135);
  });
});

describe("CL-62 compact Grok summary", () => {
  it("builds compact entries and omits inapplicable fields", async () => {
    const d = await openDb();
    await addSession(d, "2026-12-01", [
      { name: "Bench Press", sets: [{ load: 185, reps: 5 }] },
      { name: "Pull-Up", sets: [{ load: 0, reps: 8, load_basis: "bodyweight" }] }
    ]);
    const c = await addSession(d, "2026-12-02", []);
    await addCardio(d, c.logId, "Rower", 20);
    const summary = buildPersonalRecordsForGrok(derivePersonalRecords(await loadPrSourceData(d)));
    const bench = summary.find((s) => s.exercise === "Bench Press")!;
    expect(bench).toEqual({
      exercise: "Bench Press",
      category: "upper",
      best_weight_lb: 185,
      best_reps: 5,
      est_1rm_lb: Math.round(185 * (1 + 5 / 30)),
      last_pr_date: "2026-12-01"
    });
    const pull = summary.find((s) => s.exercise === "Pull-Up")!;
    expect(pull.best_weight_lb).toBeUndefined();
    expect(pull.best_reps).toBe(8);
    const rower = summary.find((s) => s.exercise === "Rower")!;
    expect(rower).toEqual({ exercise: "Rower", category: "cardio", best_duration_min: 20, last_pr_date: "2026-12-02" });
    for (const s of summary) for (const v of Object.values(s)) expect(v).not.toBeNull();
  });

  it("caps the summary at 25 most recently trained movements", async () => {
    const d = await openDb();
    for (let i = 0; i < 30; i++) {
      const day = String((i % 28) + 1).padStart(2, "0");
      await addSession(d, `2026-11-${day}`, [{ name: `Bench Press Variant ${i}`, sets: [{ load: 100 + i, reps: 5 }] }]);
    }
    const summary = buildPersonalRecordsForGrok(derivePersonalRecords(await loadPrSourceData(d)));
    expect(summary.length).toBe(25);
    expect(summary[0]!.last_pr_date! >= summary[summary.length - 1]!.last_pr_date!).toBe(true);
  });

  it("includes personal_records in the req-2 payload and mentions it in the prompt", async () => {
    const d = await openDb();
    await seedParametersAndProfile(d);
    await addSession(d, "2026-12-01", [{ name: "Bench Press", sets: [{ load: 185, reps: 5 }] }]);
    await addSession(d, "2026-12-03", [{ name: "Bench Press", sets: [{ load: 195, reps: 5 }] }]);
    const { payload } = await buildGrokRequestPayload(d, "2026-12-04");
    expect(payload.schema_version).toBe("req-2");
    expect(Array.isArray(payload.personal_records)).toBe(true);
    const bench = payload.personal_records.find((p) => p.exercise === "Bench Press");
    expect(bench?.best_weight_lb).toBe(195);
    expect(bench?.last_pr_date).toBe("2026-12-03");
    const prompt = renderPromptP2([]);
    expect(prompt).toContain("personal_records");
    expect(prompt).toContain("progressive overload");
  });

  it("sends an empty personal_records array when nothing is logged", async () => {
    const d = await openDb();
    await seedParametersAndProfile(d);
    const { payload } = await buildGrokRequestPayload(d, "2026-12-04");
    expect(payload.personal_records).toEqual([]);
  });
});
