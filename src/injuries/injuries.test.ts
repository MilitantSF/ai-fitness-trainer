import { afterEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { upsertMovementHistoryAndProgression } from "../catalog/catalog.ts";
import { FitnessDb } from "../db/client.ts";
import { DB_NAME } from "../db/schema.ts";
import { seedParametersAndProfile } from "../parameters/engine.ts";
import {
  addInjury,
  findPainToInjurySuggestions,
  getFlaggedInjuries,
  rateInjury
} from "./injuries.ts";

describe("Injury management & 1-10 pain policy (§4.4, §4.5, §4.6)", () => {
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

  it("auto-clears injury at rating 9 or 10 while retaining full rating_history", async () => {
    const conn = await openFresh();
    const injury = await addInjury(conn, {
      body_area: "shoulder_r",
      severity: "mild",
      source: "onboarding",
      description: "impingement on overhead press"
    });

    // Rating 7 keeps injury active and appends history
    const r7 = await rateInjury(conn, injury.id!, 7, "pre_workout");
    expect(r7.autoCleared).toBe(false);
    expect(r7.injury.status).toBe("active");
    expect(r7.injury.rating_history).toHaveLength(1);
    expect(await getFlaggedInjuries(conn)).toHaveLength(1);

    // Rating 9 auto-clears with zero friction and keeps full history
    const r9 = await rateInjury(conn, injury.id!, 9, "pre_workout");
    expect(r9.autoCleared).toBe(true);
    expect(r9.injury.status).toBe("resolved");
    expect(r9.injury.resolved_at).not.toBeNull();
    expect(r9.injury.rating_history).toHaveLength(2);
    expect(r9.injury.rating_history[1]?.pain_rating).toBe(9);
    expect(await getFlaggedInjuries(conn)).toHaveLength(0);
  });

  it("detects pain->injury suggestions after pain_reports_to_restrict within pain_window_days", async () => {
    const conn = await openFresh();
    const now = new Date("2026-12-18T12:00:00Z");

    await upsertMovementHistoryAndProgression(conn, {
      movement_name: "Barbell Back Squat",
      date: "2026-12-14",
      log_id: 1,
      log_kind: "prescribed",
      equipment_used: ["Barbell"],
      load_basis: "total",
      sets: [{ set_number: 1, set_type: "working", load: 135, reps: 8, rpe: 7, completed: true, pain_flag: true, pain_rating: 5 }],
      prescribed: null,
      user_override: null,
      too_easy: false,
      skipped: false,
      pain_flag_area: "knee_l",
      pain_rating: 5
    });

    // Only 1 report -> no suggestion yet (default threshold = 2)
    expect(await findPainToInjurySuggestions(conn, now)).toHaveLength(0);

    await upsertMovementHistoryAndProgression(conn, {
      movement_name: "Bulgarian Split Squat",
      date: "2026-12-17",
      log_id: 2,
      log_kind: "prescribed",
      equipment_used: ["Dumbbells"],
      load_basis: "per_hand",
      sets: [{ set_number: 1, set_type: "working", load: 30, reps: 8, rpe: 7, completed: true, pain_flag: true, pain_rating: 6 }],
      prescribed: null,
      user_override: null,
      too_easy: false,
      skipped: false,
      pain_flag_area: "knee_l",
      pain_rating: 6
    });

    const suggestions = await findPainToInjurySuggestions(conn, now);
    expect(suggestions).toHaveLength(1);
    expect(suggestions[0]?.body_area).toBe("knee_l");
    expect(suggestions[0]?.report_count).toBe(2);

    // Once user accepts and adds injury, suggestion disappears
    await addInjury(conn, {
      body_area: "knee_l",
      severity: "mild",
      source: "pain_flag"
    });
    expect(await findPainToInjurySuggestions(conn, now)).toHaveLength(0);
  });
});
