import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { FitnessDb } from "../db/client.ts";
import { DB_NAME } from "../db/schema.ts";
import { getEffectiveParameters, seedParametersAndProfile } from "../parameters/engine.ts";
import { addTypedEquipment } from "../onboarding/service.ts";
import { renderSettingsView } from "./settingsView.ts";
import type { AppState, SettingsSubmenu } from "./state.ts";
import { createRestTimerState } from "./restTimer.ts";
import { createWorkoutAccordionState } from "./workoutAccordion.ts";

async function makeState(db: FitnessDb): Promise<AppState> {
  const profile = (await db.getAll("profile"))[0]!;
  return {
    db,
    tab: "settings",
    online: true,
    standalone: true,
    iosSafari: true,
    persistence: { persisted: true, status: "persisted" },
    welcomeGatePassed: true,
    firstRunExportDone: true,
    onboardingCompleted: true,
    onboardingStep: 10,
    swStatus: { state: "active", message: "" },
    waitingSwUpdate: null,
    pendingWorkoutExport: false,
    parametersVersion: profile.parameters_version,
    parameters: await getEffectiveParameters(db),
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

describe("CL-48: Settings submenus and Parameters moved into Settings", () => {
  let db: FitnessDb | null = null;
  afterEach(() => {
    db?.close();
    db = null;
  });
  async function openFresh(): Promise<FitnessDb> {
    db = await FitnessDb.open(DB_NAME, new IDBFactory());
    await seedParametersAndProfile(db);
    return db;
  }

  it("shows a centered Settings root menu with the five submenu rows", async () => {
    const d = await openFresh();
    const state = await makeState(d);
    const html = await renderSettingsView(state);
    expect(html).toContain("<h2>Settings</h2>");
    const ids = Array.from(html.matchAll(/data-submenu="([a-z]+)"/g)).map((m) => m[1]);
    expect(ids).toEqual(["profile", "equipment", "parameters", "integrations", "data"]);
    for (const title of [
      "Profile &amp; Goals",
      "Home Equipment",
      "Training Parameters",
      "Integrations &amp; Private Keys",
      "Backup, Export &amp; Data"
    ]) {
      expect(html).toContain(`<span class="settings-menu-title">${title}</span>`);
    }
    expect((html.match(/settings-menu-chevron/g) ?? []).length).toBe(5);
    // Root menu does not embed the long stacked sections.
    expect(html).not.toContain('data-form="settings-add-equip"');
    expect(html).not.toContain('data-action="export-backup"');
    expect(html).not.toContain('data-action="save-param"');
  });

  it("renders each submenu with a ← Settings back button and its own controls", async () => {
    const d = await openFresh();
    await addTypedEquipment(d, { brand: "Rogue", name: "Ohio Bar", model_number: "RA2889" });
    const state = await makeState(d);
    const render = async (sub: SettingsSubmenu) => {
      state.settingsSubmenu = sub;
      return renderSettingsView(state);
    };

    const profile = await render("profile");
    expect(profile).toContain('data-action="settings-back"');
    expect(profile).toContain("← Settings");
    expect(profile).toContain('<h2 class="settings-submenu-title">Profile &amp; Goals</h2>');
    expect(profile).toContain("Training Days per Week");
    expect(profile).toContain('data-action="revisit-onb" data-step="2"');

    const equipment = await render("equipment");
    expect(equipment).toContain('data-action="settings-back"');
    expect(equipment).toContain('<h2 class="settings-submenu-title">Home Equipment</h2>');
    expect(equipment).toContain('data-form="settings-add-equip"');
    expect(equipment).toContain('data-action="load-equipment-preset"');
    expect(equipment).toContain('data-action="settings-remove-equip"');
    expect(equipment).toContain("Ohio Bar");

    const params = await render("parameters");
    expect(params).toContain('data-action="settings-back"');
    expect(params).toContain('<h2 class="settings-submenu-title">Training Parameters</h2>');
    expect(params).toContain('data-action="filter-group"');
    expect(params).toContain("Change History");
    expect((params.match(/data-action="save-param"/g) ?? []).length).toBe(state.parameters.length);
    expect(state.parameters.length).toBeGreaterThan(40);

    const integrations = await render("integrations");
    expect(integrations).toContain('data-form="settings-xai-key"');
    expect(integrations).toContain('data-action="selftest-crypto"');
    expect(integrations).toContain("Oura Ring");
    expect(integrations).toContain("Apple Health");

    const data = await render("data");
    expect(data).toContain('data-action="export-backup"');
    expect(data).toContain('id="restore-file-input"');
    expect(data).toContain('data-action="export-logs"');
    expect(data).toContain('data-action="open-reset-confirm"');

    for (const html of [profile, equipment, params, integrations, data]) {
      const h2s = Array.from(html.matchAll(/<h2[^>]*>(.*?)<\/h2>/g)).map((m) => m[1] ?? "");
      for (const h2 of h2s) expect(h2).not.toMatch(/\([^)]+\)/);
    }
  });

  it("removes Parameters from the main bottom navigation, leaving Home, History, Injuries, Settings", () => {
    const main = readFileSync(new URL("../main.ts", import.meta.url), "utf8");
    const navStart = main.indexOf('<nav class="bottom-nav glass"');
    const nav = main.slice(navStart, main.indexOf("</nav>", navStart));
    const tabs = Array.from(nav.matchAll(/data-nav="([^"]+)"/g)).map((m) => m[1]);
    expect(tabs).not.toContain("parameters");
    expect(nav).not.toContain(">Params<");
    expect(tabs.slice(1)).toEqual(["history", "prs", "injuries", "settings"]);
    expect(tabs).toHaveLength(5);
    expect(main).toContain('state.settingsSubmenu = "parameters"');
  });
});
