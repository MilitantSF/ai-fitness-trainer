import { describe, expect, it } from "vitest";
import {
  combineHeightFeetInches,
  defaultProfileDraft,
  formatHeightFeetInches,
  renderHeightWheel,
  splitHeightInches
} from "./profileForm.ts";
import { IDBFactory } from "fake-indexeddb";
import { FitnessDb } from "../db/client.ts";
import { DB_NAME } from "../db/schema.ts";
import { getEffectiveParameters, seedParametersAndProfile } from "../parameters/engine.ts";
import { renderOnboardingProgress, renderOnboardingView } from "./onboardingView.ts";
import { renderSettingsView } from "./settingsView.ts";
import { renderHistoryView } from "./historyView.ts";
import { resolveHeightWheelSelection } from "./profileInteractions.ts";
import { addTypedEquipment, saveGoalStep } from "../onboarding/service.ts";
import type { AppState } from "./state.ts";
import { createRestTimerState } from "./restTimer.ts";
import { createWorkoutAccordionState } from "./workoutAccordion.ts";

describe("Profile step helpers (CL-10, CL-11, CL-12)", () => {
  it("converts between total inches and feet/inches", () => {
    expect(splitHeightInches(70)).toEqual({ feet: 5, inches: 10 });
    expect(splitHeightInches(48)).toEqual({ feet: 4, inches: 0 });
    expect(splitHeightInches(95)).toEqual({ feet: 7, inches: 11 });
    expect(splitHeightInches(null)).toEqual({ feet: 5, inches: 10 });
    expect(combineHeightFeetInches("6", "2")).toBe(74);
    expect(combineHeightFeetInches("6", "x")).toBeNaN();
    expect(formatHeightFeetInches(74)).toBe("6'2\"");
  });

  it("defaults available training days to 3 and sex to Unselected", () => {
    const draft = defaultProfileDraft({});
    expect(draft.available_days_per_week).toBe("3");
    expect(draft.sex).toBe("");
    expect(defaultProfileDraft({ sex: "unspecified" }).sex).toBe("");
    expect(defaultProfileDraft({ available_days_per_week: 5 }).available_days_per_week).toBe("5");
  });

  it("renders feet 4-7 and inches 0-11 wheels synced to hidden total inches", () => {
    const html = renderHeightWheel("5", "10");
    expect(html.match(/data-wheel="ft"/g)).toHaveLength(1);
    expect((html.match(/data-wheel-value=/g) ?? []).length).toBe(4 + 12);
    expect(html).toContain('name="height_in" value="70"');
    expect(html).toContain(">4'<");
    expect(html).toContain(">7'<");
    expect(html).toContain(">11\"<");
  });
});


async function makeState(db: FitnessDb): Promise<AppState> {
  const profile = (await db.getAll("profile"))[0]!;
  return {
    db,
    tab: "onboarding",
    online: true,
    standalone: true,
    iosSafari: true,
    persistence: { persisted: true, supported: true, status: "persisted" },
    welcomeGatePassed: true,
    firstRunExportDone: false,
    onboardingCompleted: false,
    onboardingStep: 2,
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
  };
}

describe("Profile and Priorities step rendering (CL-11, CL-12, CL-13, CL-15 to CL-21)", () => {
  it("shows default 3 days, Unselected sex with only Male/Female, and preserves draft on error", async () => {
    const db = await FitnessDb.open(DB_NAME, new IDBFactory());
    await seedParametersAndProfile(db);
    const state = await makeState(db);

    const fresh = await renderOnboardingView(state);
    expect(fresh).toContain('name="available_days_per_week" min="3" max="6" step="1" value="3"');
    expect(fresh).not.toContain("50–600");
    expect(fresh).toContain(">Unselected</option>");
    const sexSelect = fresh.slice(fresh.indexOf('name="sex"'), fresh.indexOf("</select>", fresh.indexOf('name="sex"')));
    expect(sexSelect).toContain(">Male<");
    expect(sexSelect).toContain(">Female<");
    expect(sexSelect).not.toContain("unspecified");
    expect((sexSelect.match(/<option/g) ?? []).length).toBe(3);
    expect(fresh).toContain('data-wheel="ft"');

    state.profileDraft = {
      name: "Alex",
      birth_date: "2030-01-01",
      height_ft: "6",
      height_inch: "1",
      weight_lb: "172",
      sex: "female",
      available_days_per_week: "5"
    };
    state.profileError = "Age must be between 18 and 100 (computed 0).";
    const errored = await renderOnboardingView(state);
    expect(errored).toContain("data-profile-error");
    expect(errored).toContain("Age must be between 18 and 100");
    expect(errored).toContain('name="name" required value="Alex"');
    expect(errored).toContain('value="2030-01-01"');
    expect(errored).toContain('name="height_in" value="73"');
    expect(errored).toContain('value="172"');
    expect(errored).toContain('<option value="female" selected>Female</option>');
    expect(errored).toContain('step="1" value="5"');

    state.onboardingStep = 3;
    const step3 = await renderOnboardingView(state);
    expect(step3).toContain("<h2>Primary Training Priorities</h2>");
    expect(step3).toContain("<h2>Additional Training Goals</h2>");
    expect((step3.match(/class="priority-brick"/g) ?? []).length).toBe(3);
    expect(step3).not.toContain('type="radio"');
    expect((step3.match(/name="additional_goals"/g) ?? []).length).toBe(3);
    const presetBlock = step3.slice(step3.indexOf('name="aesthetic_preset"'));
    const order = ["None / select a physique goal", "Instagram body", "Beach-ready summer shred", "Athletic toned build", "Body recomposition"];
    let last = -1;
    for (const label of order) {
      const idx = presetBlock.indexOf(label);
      expect(idx).toBeGreaterThan(last);
      last = idx;
    }
    expect(step3).toContain('name="target_description"');
    expect(step3).toContain('name="priority_order" value="strength,hypertrophy,endurance_general"');
    db.close();
  });
});


describe("Onboarding batch CL-36, CL-38, CL-39, CL-40, CL-42, CL-43, CL-44, CL-45", () => {
  it("resets inches to 0 when feet wheel changes, without resetting on inches or same-feet selection (CL-36)", () => {
    expect(resolveHeightWheelSelection("ft", "5", "10", "6")).toEqual({
      feet: "6",
      inches: "0",
      resetInches: true
    });
    expect(resolveHeightWheelSelection("ft", "5", "10", "5")).toEqual({
      feet: "5",
      inches: "10",
      resetInches: false
    });
    expect(resolveHeightWheelSelection("in", "5", "10", "11")).toEqual({
      feet: "5",
      inches: "11",
      resetInches: false
    });
  });

  it("renders CL-38 helper, CL-39 muscle chips, CL-40 clean headings, CL-42 nav order, CL-43/44 equipment UI, and CL-45 final CTA", async () => {
    const db = await FitnessDb.open(DB_NAME, new IDBFactory());
    await seedParametersAndProfile(db);
    const state = await makeState(db);

    // CL-40: No parenthetical tags in any onboarding step progress title or <h2> heading (Steps 1-8)
    for (let step = 1; step <= 8; step++) {
      state.onboardingStep = step;
      const prog = renderOnboardingProgress(state);
      const view = await renderOnboardingView(state);
      expect(prog).not.toMatch(/\([^)]+\)/);
      const h2s = Array.from(view.matchAll(/<h2[^>]*>(.*?)<\/h2>/g)).map((m) => m[1] ?? "");
      expect(h2s.length).toBeGreaterThan(0);
      for (const h2 of h2s) {
        expect(h2).not.toMatch(/\([^)]+\)/);
      }
    }

    // CL-40: Settings and History <h2> headings have no parenthetical tags
    const settingsViews: string[] = [];
    for (const sub of ["menu", "profile", "equipment", "parameters", "integrations", "data"] as const) {
      state.settingsSubmenu = sub;
      settingsViews.push(await renderSettingsView(state));
    }
    for (const view of [...settingsViews, await renderHistoryView(state)]) {
      const h2s = Array.from(view.matchAll(/<h2[^>]*>(.*?)<\/h2>/g)).map((m) => m[1] ?? "");
      for (const h2 of h2s) {
        expect(h2).not.toMatch(/\([^)]+\)/);
      }
    }

    // CL-38 & CL-39: Step 3 helper & 10 muscle chips (capped at 2)
    await saveGoalStep(db, {
      priority_order: ["strength", "hypertrophy", "endurance_general"],
      target_muscle_groups: ["chest", "shoulders"]
    });
    state.onboardingStep = 3;
    const step3 = await renderOnboardingView(state);
    expect(step3).toContain("Drag to rank your priorities from 1 to 3.");
    expect((step3.match(/name="target_muscle_groups"/g) ?? []).length).toBe(10);
    expect(step3).toContain("2/2 max");
    expect((step3.match(/class="muscle-chip is-selected /g) ?? []).length).toBe(2);
    expect((step3.match(/is-disabled/g) ?? []).length).toBe(8);

    // CL-42: Step 4 & Step 7 group Skip immediately before primary button inside .nav-forward
    state.onboardingStep = 4;
    const step4 = await renderOnboardingView(state);
    const s4Forward = step4.slice(step4.indexOf('class="nav-forward"'));
    expect(s4Forward.indexOf(">Skip<")).toBeGreaterThan(-1);
    expect(s4Forward.indexOf("Continue →")).toBeGreaterThan(s4Forward.indexOf(">Skip<"));

    state.onboardingStep = 7;
    const step9 = await renderOnboardingView(state);
    const s9Forward = step9.slice(step9.indexOf('class="nav-forward"'));
    expect(s9Forward.indexOf(">Skip<")).toBeGreaterThan(-1);
    expect(s9Forward.indexOf("Start Calibration")).toBeGreaterThan(s9Forward.indexOf(">Skip<"));

    // Review Item 2: the merged Connections step keeps Skip inside .nav-forward, before Continue
    for (const s of [4]) {
      state.onboardingStep = s;
      const view = await renderOnboardingView(state);
      expect(view).toContain('class="nav-forward"');
      expect(view).toContain(">Skip<");
    }

    // CL-43 & CL-44: Step 5 Equipment & Settings use Brand, Item Name, Model Number + Load Preset dropdown
    await addTypedEquipment(db, { brand: "Rogue", name: "Ohio Bar", model_number: "RA2889" });
    state.onboardingStep = 5;
    const step7 = await renderOnboardingView(state);
    state.settingsSubmenu = "equipment";
    const settingsEquip = await renderSettingsView(state);
    state.settingsSubmenu = "profile";
    const settings = settingsEquip + (await renderSettingsView(state));
    for (const html of [step7, settings]) {
      expect(html).toContain('name="brand"');
      expect(html).toContain('name="name"');
      expect(html).toContain('name="model_number"');
      expect(html).not.toContain('name="is_cardio"');
      expect(html).not.toContain('name="load_basis"');
      expect(html).not.toContain('data-action="load-home-gym-preset"');
      expect(html).toContain('data-action="load-equipment-preset"');
      expect(html).toContain("Home Gym Preset 1");
      expect(html).toContain("Rogue");
      expect(html).toContain("Ohio Bar");
      expect(html).toContain("Model RA2889");
    }
    expect(settings).toContain("Chest, Shoulders");

    // CL-45: Step 8 final CTA label
    state.onboardingStep = 8;
    const step10 = await renderOnboardingView(state);
    expect(step10).toContain("Finish &amp; Go to Home Screen");
    expect(step10).not.toContain("Finish &amp; Go to Today's Workout");

    db.close();
  });
});
