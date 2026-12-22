import { afterEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { FitnessDb } from "../db/client.ts";
import { DB_NAME } from "../db/schema.ts";
import { PARAMETER_DEFINITIONS_SEED } from "./definitions.ts";
import {
  getEffectiveParameter,
  getEffectiveParameters,
  getParameterChanges,
  getParameterSnapshots,
  getParametersSnapshot,
  ParameterValidationError,
  resetParameterToDefault,
  seedParametersAndProfile,
  updateParameter
} from "./engine.ts";

describe("Master parameters seed & engine (§3.5, §3.6, §5.2, §5.5)", () => {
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

  it("seeds exactly 52 parameter definitions (4 rigid, 48 soft, 17 off by default)", async () => {
    const conn = await openFresh();
    expect(PARAMETER_DEFINITIONS_SEED).toHaveLength(52);

    const defs = await conn.getAll("parameter_definitions");
    expect(defs).toHaveLength(52);

    const rigid = defs.filter((d) => d.kind === "rigid");
    const soft = defs.filter((d) => d.kind === "soft");
    const offByDefault = defs.filter((d) => !d.default_on);

    expect(rigid.map((d) => d.key).sort()).toEqual([
      "max_warmup_minutes",
      "min_cardio_minutes",
      "min_gap_days_same_muscle",
      "min_training_days"
    ]);
    expect(soft).toHaveLength(48);
    expect(offByDefault).toHaveLength(17);

    // Idempotent re-seed does not duplicate or alter version
    const second = await seedParametersAndProfile(conn);
    expect(second.seededCount).toBe(52);
    expect(second.profile.parameters_version).toBe(1);
  });

  it("initializes a new profile at version 1 with defaults and null for off soft params", async () => {
    const conn = await openFresh();
    const profiles = await conn.getAll("profile");
    expect(profiles).toHaveLength(1);
    expect(profiles[0]?.parameters_version).toBe(1);

    const snap = await getParametersSnapshot(conn);
    expect(snap.version).toBe(1);
    expect(Object.keys(snap.rigid)).toHaveLength(4);
    expect(Object.keys(snap.soft)).toHaveLength(48);
    expect(snap.rigid.min_training_days).toBe(3);
    expect(snap.soft.rpe_max).toBe(9);
    // Shipped switched off -> null for Grok
    expect(snap.soft.weekly_sets_per_muscle_max).toBeNull();

    const storedSnapshots = await getParameterSnapshots(conn);
    expect(storedSnapshots).toHaveLength(1);
    expect(storedSnapshots[0]?.version).toBe(1);
  });

  it("enforces inclusive min/max bounds and integer validation", async () => {
    const conn = await openFresh();

    // Below min
    await expect(
      updateParameter(conn, { key: "min_training_days", value: 0 })
    ).rejects.toThrow(ParameterValidationError);

    // Above max
    await expect(
      updateParameter(conn, { key: "min_training_days", value: 8 })
    ).rejects.toThrow(ParameterValidationError);

    // Fraction on integer param
    await expect(
      updateParameter(conn, { key: "min_training_days", value: 3.5 })
    ).rejects.toThrow(/integer/);

    // NaN / Infinity
    await expect(
      updateParameter(conn, { key: "rpe_max", value: Number.NaN })
    ).rejects.toThrow(/finite/);
    await expect(
      updateParameter(conn, { key: "rpe_max", value: Number.POSITIVE_INFINITY })
    ).rejects.toThrow(/finite/);

    // CL-61: RPE parameters are whole numbers only.
    await expect(
      updateParameter(conn, { key: "rpe_max", value: 8.5 })
    ).rejects.toThrow(/integer/);

    // Decimal allowed on "number" value_type (e.g., load_step_pct)
    const res = await updateParameter(conn, { key: "load_step_pct", value: 2.5 });
    expect(res.changed).toBe(true);
    expect(res.parameter.value).toBe(2.5);

    // Inclusive boundary values allowed (min=1, max=7)
    const atMin = await updateParameter(conn, { key: "min_training_days", value: 1 });
    expect(atMin.changed).toBe(true);
    expect(atMin.parameter.value).toBe(1);
    const atMax = await updateParameter(conn, { key: "min_training_days", value: 7 });
    expect(atMax.changed).toBe(true);
    expect(atMax.parameter.value).toBe(7);
  });

  it("refuses switching off any rigid parameter", async () => {
    const conn = await openFresh();

    for (const rigidKey of [
      "min_training_days",
      "min_gap_days_same_muscle",
      "min_cardio_minutes",
      "max_warmup_minutes"
    ]) {
      await expect(
        updateParameter(conn, { key: rigidKey, enabled: false })
      ).rejects.toThrow(/cannot be switched off/);
    }

    // Version remains 1 and no history written
    const snap = await getParametersSnapshot(conn);
    expect(snap.version).toBe(1);
    expect(await getParameterChanges(conn)).toHaveLength(0);
  });

  it("ignores no-op edits, bumps version on valid edits, writes history & snapshots, and resets to default", async () => {
    const conn = await openFresh();

    // No-op edit does not bump version or write history
    const noop = await updateParameter(conn, { key: "rpe_max", value: 9, enabled: true });
    expect(noop.changed).toBe(false);
    expect(noop.version).toBe(1);
    expect(await getParameterChanges(conn)).toHaveLength(0);

    // Toggle soft parameter on -> version 2
    const toggledOn = await updateParameter(conn, {
      key: "weekly_sets_per_muscle_max",
      enabled: true,
      value: 14,
      reason: "Enable weekly cap"
    });
    expect(toggledOn.changed).toBe(true);
    expect(toggledOn.version).toBe(2);
    expect(toggledOn.parameter.is_overridden).toBe(true);
    expect(toggledOn.parameter.effective_value_for_grok).toBe(14);

    // Snapshot v2 reflects live value
    const snap2 = await getParametersSnapshot(conn);
    expect(snap2.version).toBe(2);
    expect(snap2.soft.weekly_sets_per_muscle_max).toBe(14);

    // Reset to default deletes user_parameters row, bumps version to 3, writes history
    const reset = await resetParameterToDefault(conn, "weekly_sets_per_muscle_max");
    expect(reset.changed).toBe(true);
    expect(reset.version).toBe(3);
    expect(reset.parameter.is_overridden).toBe(false);
    expect(reset.parameter.enabled).toBe(false);
    expect(reset.parameter.value).toBe(16);
    expect(reset.parameter.effective_value_for_grok).toBeNull();
    expect(await conn.get("user_parameters", "weekly_sets_per_muscle_max")).toBeUndefined();

    const changes = await getParameterChanges(conn, "weekly_sets_per_muscle_max");
    expect(changes).toHaveLength(2);
    expect(changes[0]?.new_enabled).toBe(false);
    expect(changes[1]?.new_value).toBe(14);

    const snapshots = await getParameterSnapshots(conn);
    expect(snapshots.map((s) => s.version)).toEqual([3, 2, 1]);

    const effective = await getEffectiveParameter(conn, "weekly_sets_per_muscle_max");
    expect(effective.effective_value_for_grok).toBeNull();

    const allEffective = await getEffectiveParameters(conn);
    expect(allEffective).toHaveLength(52);
  });
});
