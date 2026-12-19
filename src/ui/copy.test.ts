import { afterEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { FitnessDb } from "../db/client.ts";
import { DB_NAME } from "../db/schema.ts";
import { getEffectiveParameters, seedParametersAndProfile } from "../parameters/engine.ts";
import { saveOnboardingStepNumber } from "../onboarding/service.ts";
import { startWorkoutSession } from "../logging/logger.ts";
import { renderHistoryView } from "./historyView.ts";
import { renderHomeView } from "./homeView.ts";
import { renderInjuriesView } from "./injuriesView.ts";
import { renderOnboardingProgress, renderOnboardingView } from "./onboardingView.ts";
import { renderParametersView } from "./parametersView.ts";
import { renderSettingsView } from "./settingsView.ts";
import { renderWorkoutView } from "./workoutView.ts";
import type { AppState } from "./state.ts";
import { createRestTimerState } from "./restTimer.ts";
import { createWorkoutAccordionState } from "./workoutAccordion.ts";

async function makeState(db: FitnessDb): Promise<AppState> {
  const profile = (await db.getAll("profile"))[0]!;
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
    onboardingStep: 1,
    swStatus: { state: "active", message: "Offline ready." },
    waitingSwUpdate: null,
    pendingWorkoutExport: true,
    parametersVersion: profile.parameters_version,
    parameters: await getEffectiveParameters(db),
    selectedParamGroup: "ALL",
    paramMessages: {},
    activeSession: null,
    fallbackMenuOpen: true,
    fallbackSlot: "full body",
    fallbackCandidates: [],
    expandedHistoryLogId: null,
    showStopEarlyForm: true,
    restTimer: createRestTimerState(),
    notice: null,
    pendingRestoreJson: "{}",
    pendingRestoreFilename: "backup.json",
    inProgressRolloverConfirm: true,
    calibrationReturnToOnboarding: false,
    resetConfirmOpen: true,
    profileDraft: null,
    profileError: null,
    equipmentPresetMessage: null,
    workoutAccordion: createWorkoutAccordionState(),
    settingsSubmenu: "menu"
  };
}

describe("User-facing copy (CL-26, CL-27, CL-29, CL-30)", () => {
  let db: FitnessDb | null = null;
  afterEach(() => {
    db?.close();
    db = null;
  });

  it("renders no spec section references and only plain Skip labels on every screen", async () => {
    db = await FitnessDb.open(DB_NAME, new IDBFactory());
    await seedParametersAndProfile(db);
    const state = await makeState(db);
    const html: string[] = [];

    for (let step = 1; step <= 10; step++) {
      state.onboardingStep = step;
      await saveOnboardingStepNumber(db, step);
      html.push(await renderOnboardingView(state));
      html.push(renderOnboardingProgress(state));
    }
    html.push(await renderHomeView(state));
    html.push(await renderHistoryView(state));
    html.push(await renderInjuriesView(state));
    html.push(await renderParametersView(state));
    for (const sub of ["menu", "profile", "equipment", "parameters", "integrations", "data"] as const) {
      state.settingsSubmenu = sub;
      html.push(await renderSettingsView(state));
    }

    state.activeSession = await startWorkoutSession(db, {
      plan_id: null,
      date: "2026-12-18",
      kind: "unplanned",
      plan: null
    });
    const workout = await renderWorkoutView(state);
    html.push(workout);

    for (const chunk of html) {
      expect(chunk).not.toContain("§");
      expect(chunk).not.toMatch(/\bsection\s+\d/i);
      expect(chunk).not.toMatch(/Skip (for now|Calibration|\()/i);
    }

    const onboarding = html.join("");
    expect(onboarding).toContain(">Skip<");
    expect(workout).not.toContain("Every set saves locally");
    expect(workout).not.toContain('data-nav="home"');
  });
});
