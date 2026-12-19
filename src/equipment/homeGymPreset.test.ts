import { afterEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { readFileSync } from "node:fs";
import { FitnessDb } from "../db/client.ts";
import { DB_NAME, type EquipmentRecord } from "../db/schema.ts";
import { seedParametersAndProfile } from "../parameters/engine.ts";
import { addTypedEquipment, listActiveEquipment, softRemoveEquipment } from "../onboarding/service.ts";
import {
  BackupValidationError,
  exportBackupJson,
  restoreFromBackupJson
} from "../backup/backup.ts";
import {
  HOME_GYM_PRESET,
  buildEquipmentPromptPayload,
  EQUIPMENT_PRESETS,
  loadEquipmentPreset,
  loadHomeGymPreset
} from "./homeGymPreset.ts";

describe("Home gym preset (CL-22)", () => {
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

  it("keeps equipment-preload.json as the 9-item source of truth without the J-Cups", () => {
    const raw = JSON.parse(readFileSync("equipment-preload.json", "utf-8")) as {
      items: Array<{ index: number; name: string }>;
    };
    expect(raw.items).toHaveLength(9);
    expect(raw.items.map((i) => i.index)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(JSON.stringify(raw)).not.toContain("J-Cups");
    expect(HOME_GYM_PRESET.map((i) => i.name)).toEqual(raw.items.map((i) => i.name));
  });

  it("does not preload anything on a fresh database", async () => {
    const d = await openFresh();
    expect(await d.getAll("equipment")).toHaveLength(0);
  });

  it("loads all 9 items on first tap with structured profiles, and is idempotent on a second tap", async () => {
    const d = await openFresh();
    const first = await loadHomeGymPreset(d);
    expect(first.added).toBe(9);
    expect(first.message).toBe("Loaded 9 home gym items");

    const active = await listActiveEquipment(d);
    expect(active).toHaveLength(9);
    expect(active.some((e) => e.name.includes("J-Cups"))).toBe(false);
    for (const item of HOME_GYM_PRESET) {
      const rec = active.find((e) => e.preset_id === item.preset_id);
      expect(rec, item.name).toBeDefined();
      expect(rec!.name).toBe(item.name);
      expect(rec!.load_basis).toBe(item.load_basis);
      expect(rec!.is_cardio).toBe(item.is_cardio);
      expect(rec!.load_options_lb).toEqual(item.load_options_lb);
      expect(rec!.brand).toBe(item.brand);
      expect(rec!.model_number).toBe(item.model_number);
      expect(rec!.profile).toEqual(item.profile);
      expect(rec!.profile!.primary_movements.length).toBeGreaterThan(0);
    }
    const dumbbells = active.find((e) => e.name.includes("Dumbbells"))!;
    expect(dumbbells.min_load).toBe(10);
    expect(dumbbells.max_load).toBe(85);

    const second = await loadHomeGymPreset(d);
    expect(second.added).toBe(0);
    expect(second.alreadyPresent).toBe(9);
    expect(second.message).toBe("All 9 preset items already loaded");
    expect(await d.getAll("equipment")).toHaveLength(9);
  });

  it("deduplicates against a manually typed item with the same name and restores removed preset items", async () => {
    const d = await openFresh();
    await addTypedEquipment(d, {
      name: "  rogue ohio bar, 45 LB ",
      is_cardio: false,
      load_basis: "total"
    });
    const res = await loadHomeGymPreset(d);
    expect(res.added).toBe(8);
    expect(res.alreadyPresent).toBe(1);
    const all = await d.getAll("equipment");
    expect(all).toHaveLength(9);
    const ohio = all.find((e) => e.preset_id && e.name.toLowerCase().includes("ohio"))!;
    expect(ohio.profile?.type).toBeTruthy();

    await softRemoveEquipment(d, ohio.id!);
    expect(await listActiveEquipment(d)).toHaveLength(8);
    const again = await loadHomeGymPreset(d);
    expect(again.restored).toBe(1);
    expect(again.message).toContain("Restored 1 previously removed item");
    expect(await listActiveEquipment(d)).toHaveLength(9);
    expect(await d.getAll("equipment")).toHaveLength(9);
  });

  it("builds the Phase 3 equipment prompt payload with structured profiles for active items only", async () => {
    const d = await openFresh();
    await loadHomeGymPreset(d);
    await addTypedEquipment(d, { name: "Yoga Mat", is_cardio: false, load_basis: "none" });
    const rower = (await listActiveEquipment(d)).find((e) => e.name.includes("Echo Rower"))!;
    await softRemoveEquipment(d, rower.id!);

    const payload = await buildEquipmentPromptPayload(d);
    expect(payload.equipment).toHaveLength(9);
    expect(payload.equipment.some((e) => e.name.includes("Echo Rower"))).toBe(false);
    const fm6 = payload.equipment.find((e) => e.name.includes("FM-6"))!;
    expect(fm6.brand).toBe("Rogue Fitness");
    expect(fm6.profile?.distinguishing_features.length).toBeGreaterThan(0);
    const mat = payload.equipment.find((e) => e.name === "Yoga Mat")!;
    expect(mat.profile).toBeNull();
    expect(mat.brand).toBeNull();
  });

  it("round-trips structured equipment through backup and restore, and rejects malformed profiles", async () => {
    const d = await openFresh();
    await loadHomeGymPreset(d);
    const { json } = await exportBackupJson(d);
    const exported = JSON.parse(json) as { stores: { equipment: EquipmentRecord[] } };
    expect(exported.stores.equipment).toHaveLength(9);
    expect(exported.stores.equipment.every((e) => e.profile && e.preset_id)).toBe(true);

    for (const e of await d.getAll("equipment")) await d.delete("equipment", e.id!);
    expect(await d.getAll("equipment")).toHaveLength(0);
    await restoreFromBackupJson(d, json);
    const restored = await d.getAll("equipment");
    expect(restored).toHaveLength(9);
    for (const item of HOME_GYM_PRESET) {
      const rec = restored.find((e) => e.preset_id === item.preset_id)!;
      expect(rec.profile).toEqual(item.profile);
      expect(rec.model_number).toBe(item.model_number);
    }

    const bad = JSON.parse(json) as { stores: { equipment: Array<Record<string, unknown>> } };
    bad.stores.equipment[0]!.profile = { type: "x", load_specs: "y", primary_movements: "nope" };
    await expect(restoreFromBackupJson(d, JSON.stringify(bad))).rejects.toBeInstanceOf(BackupValidationError);
    expect(await d.getAll("equipment")).toHaveLength(9);
  });

  it("keeps legacy equipment records without structured fields valid", async () => {
    const d = await openFresh();
    const legacy = await addTypedEquipment(d, { name: "Kettlebell", is_cardio: false, load_basis: "total" });
    expect(legacy.profile).toBeUndefined();
    await d.put("equipment", { ...legacy, notes: "legacy edit" });
    expect((await d.getAll("equipment"))[0]!.notes).toBe("legacy edit");
  });

  it("persists manual Brand, Item Name, and Model Number end-to-end (CL-43)", async () => {
    const d = await openFresh();
    const added = await addTypedEquipment(d, {
      brand: "  Rogue  ",
      name: "  Echo Bike  ",
      model_number: "  EB-3000  "
    });
    expect(added.brand).toBe("Rogue");
    expect(added.name).toBe("Echo Bike");
    expect(added.model_number).toBe("EB-3000");
    expect(added.is_cardio).toBe(false);
    expect(added.load_basis).toBe("total");

    const payload = await buildEquipmentPromptPayload(d);
    expect(payload.equipment[0]).toMatchObject({
      brand: "Rogue",
      name: "Echo Bike",
      model_number: "EB-3000"
    });

    const { json } = await exportBackupJson(d);
    for (const e of await d.getAll("equipment")) await d.delete("equipment", e.id!);
    await restoreFromBackupJson(d, json);
    const restored = await d.getAll("equipment");
    expect(restored[0]).toMatchObject({
      brand: "Rogue",
      name: "Echo Bike",
      model_number: "EB-3000"
    });
  });

  it("exposes named EQUIPMENT_PRESETS registry and loads by preset id (CL-44)", async () => {
    expect(EQUIPMENT_PRESETS.map((p) => p.id)).toContain("home-gym-1");
    expect(EQUIPMENT_PRESETS[0]?.label).toBe("Home Gym Preset 1");

    const d = await openFresh();
    const res = await loadEquipmentPreset(d, "home-gym-1");
    expect(res.added).toBe(9);
    await expect(loadEquipmentPreset(d, "unknown-preset")).rejects.toThrow(/Unknown equipment preset/);
  });
});
