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
import { renderOnboardingView } from "./onboardingView.ts";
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
    workoutAccordion: createWorkoutAccordionState()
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
    const order = ["None / select a physique goal (optional)", "Instagram body", "Beach-ready summer shred", "Athletic toned build", "Body recomposition"];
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
