import { afterEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { FitnessDb } from "../db/client.ts";
import { DB_NAME, type EquipmentRecord } from "../db/schema.ts";
import { seedParametersAndProfile } from "../parameters/engine.ts";
import {
  BackupValidationError,
  exportBackupJson,
  restoreFromBackupJson
} from "../backup/backup.ts";
import {
  HOME_GYM_PRESET,
  buildEquipmentPromptPayload,
  formatLoadModesSummary,
  loadHomeGymPreset,
  parseLoadModes
} from "./homeGymPreset.ts";
import { renderOnboardingView } from "../ui/onboardingView.ts";
import { renderSettingsView } from "../ui/settingsView.ts";
import type { AppState } from "../ui/state.ts";
import { createRestTimerState } from "../ui/restTimer.ts";
import { createWorkoutAccordionState } from "../ui/workoutAccordion.ts";

const FM6 = "Rogue FM-6 Twin Stack Functional Trainer";
const SUMMARY =
  "Functional Trainer Pulleys (2:1): 5\u2013150 lb (5 lb steps) \u00b7 Lat Pulldown & Low Row (dual stack): 10\u2013300 lb (10 lb steps)";
const range = (start: number, end: number, step: number) => {
  const out: number[] = [];
  for (let v = start; v <= end; v += step) out.push(v);
  return out;
};

async function makeState(db: FitnessDb): Promise<AppState> {
  return {
    db,
    tab: "onboarding",
    online: true,
    standalone: true,
    iosSafari: true,
    persistence: { persisted: true, status: "persisted" } as AppState["persistence"],
    welcomeGatePassed: true,
    firstRunExportDone: false,
    onboardingCompleted: false,
    onboardingStep: 5,
    swStatus: { state: "active", message: "Offline ready." },
    waitingSwUpdate: null,
    pendingWorkoutExport: false,
    parametersVersion: 1,
    parameters: {},
    selectedParamGroup: "ALL",
    paramMessages: {},
    activeSession: null,
    fallbackMenuOpen: false,
    fallbackSlot: "full body",
    fallbackCandidates: [],
    expandedHistoryLogId: null,
    showStopEarlyForm: false,
    restTimer: createRestTimerState(),
    notice: null,
    pendingRestoreJson: null,
    pendingRestoreFilename: null,
    inProgressRolloverConfirm: false,
    calibrationReturnToOnboarding: false,
    resetConfirmOpen: false,
    profileDraft: null,
    profileError: null,
    equipmentPresetMessage: null,
    workoutAccordion: createWorkoutAccordionState(),
    settingsSubmenu: "menu"
  } as unknown as AppState;
}

describe("FM-6 per-station load modes", () => {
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

  function expectFm6Modes(rec: { load_modes?: EquipmentRecord["load_modes"] }) {
    const modes = rec.load_modes!;
    expect(modes).toHaveLength(2);
    const [pulleys, stack] = modes;
    expect(pulleys).toEqual({
      id: "functional_trainer_pulleys",
      label: "Functional Trainer Pulleys (2:1)",
      load_basis: "per_hand",
      min_load_lb: 5,
      max_load_lb: 150,
      increment_lb: 5,
      load_options_lb: range(5, 150, 5)
    });
    expect(pulleys!.load_options_lb).toHaveLength(30);
    expect(stack).toEqual({
      id: "lat_pulldown_low_row",
      label: "Lat Pulldown & Low Row (dual stack)",
      load_basis: "total",
      min_load_lb: 10,
      max_load_lb: 300,
      increment_lb: 10,
      load_options_lb: range(10, 300, 10)
    });
    expect(stack!.load_options_lb).toHaveLength(30);
  }

  it("keeps the FM-6 as one preset item with two stations and no merged top-level list", () => {
    const fm6Items = HOME_GYM_PRESET.filter((i) => i.name.includes("FM-6"));
    expect(fm6Items).toHaveLength(1);
    expect(fm6Items[0]!.name).toBe(FM6);
    expectFm6Modes(fm6Items[0]!);
    expect(fm6Items[0]!.load_options_lb).toBeNull();
    for (const item of HOME_GYM_PRESET) {
      if (item.name !== FM6) expect(item.load_modes).toBeNull();
    }
    expect(DB_NAME).toBe("fitness-trainer");
  });

  it("rejects malformed load_modes in the preload data", () => {
    expect(() => parseLoadModes("nope", "x")).toThrow();
    expect(() => parseLoadModes([{ id: "a", label: "A", load_basis: "per_side" }], "x")).toThrow();
    expect(parseLoadModes(undefined, "x")).toBeNull();
  });

  it("formats both station ranges distinctly", () => {
    const fm6 = HOME_GYM_PRESET.find((i) => i.name === FM6)!;
    expect(formatLoadModesSummary(fm6.load_modes!)).toBe(SUMMARY);
  });

  it("stores load_modes on first tap and refreshes pre-existing merged FM-6 records idempotently", async () => {
    const d = await openFresh();
    // Simulate a record created by the previous preset version (merged 5-300 list, no load_modes).
    const merged = [...range(5, 150, 5), ...range(160, 300, 10)];
    await d.add("equipment", {
      name: FM6,
      is_cardio: false,
      load_basis: "total",
      load_options_lb: merged,
      min_load: 5,
      max_load: 300,
      added_at: "2026-12-18T10:00:00-08:00",
      removed_at: null,
      notes: "keep me",
      preset_id: HOME_GYM_PRESET.find((i) => i.name === FM6)!.preset_id
    });

    await loadHomeGymPreset(d);
    let all = await d.getAll("equipment");
    expect(all).toHaveLength(9);
    let fm6 = all.find((e) => e.name === FM6)!;
    expectFm6Modes(fm6);
    expect(fm6.load_options_lb).toBeNull();
    expect(fm6.min_load).toBeNull();
    expect(fm6.max_load).toBeNull();
    expect(fm6.notes).toBe("keep me");
    expect(fm6.added_at).toBe("2026-12-18T10:00:00-08:00");

    // Strip load_modes to simulate an older stored record, then tap again.
    const { load_modes: _drop, ...withoutModes } = fm6;
    await d.put("equipment", { ...withoutModes, load_options_lb: merged, min_load: 5, max_load: 300 });
    const again = await loadHomeGymPreset(d);
    expect(again.added).toBe(0);
    all = await d.getAll("equipment");
    expect(all).toHaveLength(9);
    fm6 = all.find((e) => e.name === FM6)!;
    expectFm6Modes(fm6);
    expect(fm6.load_options_lb).toBeNull();
    expect(fm6.max_load).toBeNull();

    await loadHomeGymPreset(d);
    all = await d.getAll("equipment");
    expect(all).toHaveLength(9);
    expectFm6Modes(all.find((e) => e.name === FM6)!);
  });

  it("includes load_modes in the Phase 3 Grok equipment prompt payload", async () => {
    const d = await openFresh();
    await loadHomeGymPreset(d);
    const payload = await buildEquipmentPromptPayload(d);
    const fm6 = payload.equipment.find((e) => e.name === FM6)!;
    expectFm6Modes(fm6);
    expect(fm6.load_options_lb).toBeNull();
    const dumbbells = payload.equipment.find((e) => e.name.includes("Dumbbells"))!;
    expect(dumbbells.load_modes).toBeNull();
    expect(JSON.parse(JSON.stringify(payload)).equipment.find((e: { name: string }) => e.name === FM6).load_modes).toHaveLength(2);
  });

  it("round-trips load_modes through backup/restore and rejects malformed load_modes", async () => {
    const d = await openFresh();
    await loadHomeGymPreset(d);
    const { json } = await exportBackupJson(d);
    const exported = JSON.parse(json) as { stores: { equipment: EquipmentRecord[] } };
    expectFm6Modes(exported.stores.equipment.find((e) => e.name === FM6)!);

    for (const e of await d.getAll("equipment")) await d.delete("equipment", e.id!);
    await restoreFromBackupJson(d, json);
    const restored = (await d.getAll("equipment")).find((e) => e.name === FM6)!;
    expectFm6Modes(restored);
    expect(restored.load_options_lb).toBeNull();

    const badModes: unknown[] = [
      "nope",
      [{ id: "a" }],
      [{ ...restored.load_modes![0], load_basis: "per_side" }],
      [{ ...restored.load_modes![0], load_options_lb: [] }],
      [{ ...restored.load_modes![0], increment_lb: "5" }],
      [restored.load_modes![0], restored.load_modes![0]]
    ];
    for (const bad of badModes) {
      const candidate = JSON.parse(json) as { stores: { equipment: Array<Record<string, unknown>> } };
      candidate.stores.equipment.find((e) => e.name === FM6)!.load_modes = bad;
      await expect(restoreFromBackupJson(d, JSON.stringify(candidate))).rejects.toBeInstanceOf(
        BackupValidationError
      );
    }
    expectFm6Modes((await d.getAll("equipment")).find((e) => e.name === FM6)!);

    // Legacy backups without load_modes still restore.
    const legacy = JSON.parse(json) as { stores: { equipment: Array<Record<string, unknown>> } };
    for (const e of legacy.stores.equipment) delete e.load_modes;
    await restoreFromBackupJson(d, JSON.stringify(legacy));
    expect((await d.getAll("equipment")).find((e) => e.name === FM6)!.load_modes).toBeUndefined();
  });

  it("renders both FM-6 station ranges in Equipment onboarding and Settings, not a generic 5-300 range", async () => {
    const d = await openFresh();
    await loadHomeGymPreset(d);
    const state = await makeState(d);
    const onboarding = await renderOnboardingView(state);
    state.settingsSubmenu = "equipment";
    const settings = await renderSettingsView(state);
    for (const html of [onboarding, settings]) {
      expect(html).toContain("Functional Trainer Pulleys (2:1): 5\u2013150 lb (5 lb steps)");
      expect(html).toContain("Lat Pulldown &amp; Low Row (dual stack): 10\u2013300 lb (10 lb steps)");
      expect(html).not.toContain("5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60, 65, 70, 75, 80, 85, 90, 95, 100, 105, 110, 115, 120, 125, 130, 135, 140, 145, 150, 160");
      expect(html).not.toMatch(/5\s*[\u2013-]\s*300 lb/);
      expect(html).not.toContain("\u00a7");
    }
    // Other equipment still shows its flat list.
    expect(onboarding).toContain("10, 15, 20");
  });
});
