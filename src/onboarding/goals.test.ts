import { afterEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { FitnessDb } from "../db/client.ts";
import { DB_NAME } from "../db/schema.ts";
import { seedParametersAndProfile } from "../parameters/engine.ts";
import {
  buildBackupPayload,
  exportBackupJson,
  parseAndValidateBackup,
  restoreFromBackupJson
} from "../backup/backup.ts";
import { resetAllAppData } from "../backup/reset.ts";
import { setSecret, hasSecret } from "../secrets/store.ts";
import {
  buildGoalPromptPayload,
  normalizeGoalRecord,
  parsePriorityOrder
} from "./goals.ts";
import {
  DEFAULT_AVAILABLE_DAYS_PER_WEEK,
  getActivePrimaryGoal,
  getSavedOnboardingStepNumber,
  saveGoalStep,
  saveOnboardingStepNumber
} from "./service.ts";

describe("Step 3 priorities schema (CL-15, CL-19, CL-20, CL-21)", () => {
  let db: FitnessDb | null = null;

  async function openFresh(): Promise<FitnessDb> {
    db = await FitnessDb.open(DB_NAME, new IDBFactory());
    await seedParametersAndProfile(db);
    return db;
  }

  afterEach(() => {
    db?.close();
    db = null;
  });

  it("defaults available training days to 3", () => {
    expect(DEFAULT_AVAILABLE_DAYS_PER_WEEK).toBe(3);
  });

  it("persists priority_order, additional_goals, aesthetic_preset and syncs goal_type", async () => {
    const conn = await openFresh();
    const saved = await saveGoalStep(conn, {
      priority_order: ["hypertrophy", "endurance_general", "strength"],
      additional_goals: ["plyometrics", "mobility"],
      aesthetic_preset: "beach_shred",
      target_description: " Lean and athletic "
    });
    expect(saved.goal_type).toBe("hypertrophy");

    const active = await getActivePrimaryGoal(conn);
    expect(active?.priority_order).toEqual(["hypertrophy", "endurance_general", "strength"]);
    expect(active?.goal_type).toBe("hypertrophy");
    expect(active?.additional_goals).toEqual(["mobility", "plyometrics"]);
    expect(active?.aesthetic_preset).toBe("beach_shred");
    expect(active?.target_description).toBe("Lean and athletic");

    const resp = await conn.get("onboarding_responses", "step_3_goal");
    expect(resp?.answer).toMatchObject({
      priority_order: ["hypertrophy", "endurance_general", "strength"],
      additional_goals: ["mobility", "plyometrics"],
      aesthetic_preset: "beach_shred"
    });

    const prompt = buildGoalPromptPayload(active);
    expect(prompt.primary_goal).toBe("hypertrophy");
    expect(prompt.priority_order.map((p) => p.rank)).toEqual([1, 2, 3]);
    expect(prompt.priority_order[1]?.goal).toBe("endurance_general");
    expect(prompt.additional_goals.map((g) => g.goal)).toEqual(["mobility", "plyometrics"]);
    expect(prompt.aesthetic_preset?.label).toBe("Beach-ready summer shred");
  });

  it("keeps legacy single-goal calls working and fills defaults", async () => {
    const conn = await openFresh();
    const saved = await saveGoalStep(conn, "endurance_general", null);
    expect(saved.goal_type).toBe("endurance_general");
    expect(saved.priority_order).toEqual(["endurance_general", "strength", "hypertrophy"]);
    expect(saved.additional_goals).toEqual([]);
    expect(saved.aesthetic_preset).toBeNull();
  });

  it("normalizes legacy records that lack the new fields", () => {
    const legacy = normalizeGoalRecord({
      goal_type: "hypertrophy",
      target_description: null,
      is_primary: true,
      active: true
    });
    expect(legacy.priority_order).toEqual(["hypertrophy", "strength", "endurance_general"]);
    expect(legacy.additional_goals).toEqual([]);
    expect(legacy.aesthetic_preset).toBeNull();
  });

  it("rejects invalid rankings, additional goals, and presets", async () => {
    const conn = await openFresh();
    expect(parsePriorityOrder("strength,strength,hypertrophy")).toBeNull();
    expect(parsePriorityOrder("strength,hypertrophy,endurance_general")).toEqual([
      "strength",
      "hypertrophy",
      "endurance_general"
    ]);
    await expect(
      saveGoalStep(conn, { priority_order: ["strength", "strength", "hypertrophy"] })
    ).rejects.toThrow(/rank/i);
    await expect(
      saveGoalStep(conn, {
        priority_order: ["strength", "hypertrophy", "endurance_general"],
        additional_goals: ["yoga" as never]
      })
    ).rejects.toThrow(/Additional/);
    await expect(
      saveGoalStep(conn, {
        priority_order: ["strength", "hypertrophy", "endurance_general"],
        aesthetic_preset: "shredded" as never
      })
    ).rejects.toThrow(/physique/);
    await expect(
      conn.add("goals", {
        goal_type: "strength",
        priority_order: ["hypertrophy", "strength", "endurance_general"],
        target_description: null,
        is_primary: true,
        active: true
      })
    ).rejects.toThrow(/priority_order\[0\]/);
  });

  it("round-trips the new goal fields through backup export and restore", async () => {
    const conn = await openFresh();
    await saveGoalStep(conn, {
      priority_order: ["endurance_general", "strength", "hypertrophy"],
      additional_goals: ["calisthenics"],
      aesthetic_preset: "instagram_body",
      target_description: "Custom detail"
    });
    const { json } = await exportBackupJson(conn);

    const other = await FitnessDb.open(DB_NAME, new IDBFactory());
    await seedParametersAndProfile(other);
    await restoreFromBackupJson(other, json);
    const restored = await getActivePrimaryGoal(other);
    expect(restored?.priority_order).toEqual(["endurance_general", "strength", "hypertrophy"]);
    expect(restored?.additional_goals).toEqual(["calisthenics"]);
    expect(restored?.aesthetic_preset).toBe("instagram_body");
    expect(restored?.target_description).toBe("Custom detail");
    other.close();

    const payload = await buildBackupPayload(conn);
    (payload.stores.goals as Array<Record<string, unknown>>)[0]!.aesthetic_preset = "nope";
    expect(() => parseAndValidateBackup(JSON.stringify(payload))).toThrow(/invalid goals record/);
  });

  it("legacy backups without the new goal fields still restore", async () => {
    const conn = await openFresh();
    const payload = await buildBackupPayload(conn);
    payload.stores.goals = [
      { id: 1, goal_type: "strength", target_description: null, is_primary: true, active: true }
    ];
    await restoreFromBackupJson(conn, JSON.stringify(payload));
    const active = await getActivePrimaryGoal(conn);
    expect(normalizeGoalRecord(active).priority_order).toEqual([
      "strength",
      "hypertrophy",
      "endurance_general"
    ]);
  });

  it("Reset / Clear All App Data wipes user data and secrets, reseeds defaults (CL-04)", async () => {
    const conn = await openFresh();
    await saveGoalStep(conn, { priority_order: ["strength", "hypertrophy", "endurance_general"] });
    await saveOnboardingStepNumber(conn, 7);
    await conn.put("onboarding_responses", {
      question_key: "phase0_first_run_export_done",
      answer: true,
      answered_at: new Date().toISOString()
    });
    await setSecret(conn, "xai_api_key", "test-key-value");
    await exportBackupJson(conn, { recordSnapshot: true });
    const profiles = await conn.getAll("profile");
    await conn.put("profile", { ...profiles[0]!, name: "Alex", onboarding_completed_at: "2026-01-01T00:00:00Z" });

    const result = await resetAllAppData(conn);
    expect(result.clearedStores).toBeGreaterThan(10);

    expect(await conn.count("goals")).toBe(0);
    expect(await conn.count("onboarding_responses")).toBe(0);
    expect(await conn.count("backup_snapshots")).toBe(0);
    expect(await conn.count("secrets")).toBe(0);
    expect(await hasSecret(conn, "xai_api_key")).toBe(false);
    expect(await getSavedOnboardingStepNumber(conn)).toBe(1);
    const reseeded = await conn.getAll("profile");
    expect(reseeded).toHaveLength(1);
    expect(reseeded[0]?.name).toBe("");
    expect(reseeded[0]?.onboarding_completed_at).toBeNull();
    expect(await conn.count("parameter_definitions")).toBeGreaterThan(0);
  });

  it("persists target_muscle_groups (max 2), includes them in prompt payload, and round-trips through backup (CL-39)", async () => {
    const conn = await openFresh();
    const saved = await saveGoalStep(conn, {
      priority_order: ["hypertrophy", "strength", "endurance_general"],
      additional_goals: ["mobility"],
      aesthetic_preset: "athletic_toned",
      target_muscle_groups: ["shoulders", "chest"]
    });
    expect(saved.target_muscle_groups).toEqual(["chest", "shoulders"]);

    const active = await getActivePrimaryGoal(conn);
    expect(active?.target_muscle_groups).toEqual(["chest", "shoulders"]);

    const prompt = buildGoalPromptPayload(active);
    expect(prompt.target_muscle_groups).toEqual([
      { group: "chest", label: "Chest" },
      { group: "shoulders", label: "Shoulders" }
    ]);

    // Rejects > 2 target muscle groups and invalid values
    await expect(
      saveGoalStep(conn, {
        priority_order: ["strength", "hypertrophy", "endurance_general"],
        target_muscle_groups: ["chest", "shoulders", "core"]
      })
    ).rejects.toThrow(/up to 2/);

    await expect(
      saveGoalStep(conn, {
        priority_order: ["strength", "hypertrophy", "endurance_general"],
        target_muscle_groups: ["not_a_muscle" as never]
      })
    ).rejects.toThrow(/valid target muscle/);

    // Legacy record without target_muscle_groups normalizes cleanly to []
    const legacy = normalizeGoalRecord({
      goal_type: "strength",
      target_description: null,
      is_primary: true,
      active: true
    });
    expect(legacy.target_muscle_groups).toEqual([]);

    // Backup export + restore round-trip
    const { json } = await exportBackupJson(conn);
    const parsed = parseAndValidateBackup(json);
    const exportedActive = (parsed.stores.goals as Array<{ active: boolean; target_muscle_groups?: string[] }>).find(
      (g) => g.active
    );
    expect(exportedActive?.target_muscle_groups).toEqual(["chest", "shoulders"]);

    await restoreFromBackupJson(conn, json);
    expect((await getActivePrimaryGoal(conn))?.target_muscle_groups).toEqual(["chest", "shoulders"]);

    // Rejects > 2 target_muscle_groups in backup validation
    const bad = JSON.parse(json) as { stores: { goals: Array<Record<string, unknown>> } };
    bad.stores.goals[0]!.target_muscle_groups = ["chest", "shoulders", "core"];
    expect(() => parseAndValidateBackup(JSON.stringify(bad))).toThrow(/target_muscle_groups/);
  });
});
