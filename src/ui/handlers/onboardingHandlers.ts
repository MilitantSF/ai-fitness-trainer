import { exportBackupJson, shareOrDownloadBackup } from "../../backup/backup.ts";
import type { FitnessDb } from "../../db/client.ts";
import { formatIsoWithOffset } from "../../db/dates.ts";
import type { BodyArea, CoverageGroup, AdditionalGoalType, AestheticPreset, InjurySeverity, SexValue } from "../../db/enums.ts";
import { addInjury } from "../../injuries/injuries.ts";
import { getDayBoundaryStatus } from "../../logging/dayBoundary.ts";
import { startWorkoutSession } from "../../logging/logger.ts";
import { addTypedEquipment, completeOnboarding, saveGoalStep, saveOnboardingStepNumber, saveProfileStep, softRemoveEquipment } from "../../onboarding/service.ts";
import { buildCalibrationWorkout, syncCachedFixtureSkeletonsToProfile } from "../../plans/fixtures.ts";
import { requestStoragePersistence } from "../../pwa/platform.ts";
import { hasSecret, setSecret } from "../../secrets/store.ts";
import { setAppSetting } from "../../data/settingsStore.ts";
import { testXaiConnection } from "../../grok/client.ts";
import { combineHeightFeetInches, type ProfileDraft } from "../profileForm.ts";
import { parsePriorityOrder } from "../../onboarding/goals.ts";
import { loadEquipmentPreset } from "../../equipment/homeGymPreset.ts";
import type { HandlerContext } from "./context.ts";

/**
 * What finishing onboarding announces. Calibration is the last onboarding step, so when it was
 * done today, today's training is already finished and no workout is waiting.
 */
export async function onboardingCompleteMessage(db: FitnessDb): Promise<string> {
  const today = (await getDayBoundaryStatus(db)).currentTrainingDay;
  const calibratedToday = (await db.getAll("workout_logs")).some(
    (log) => log.kind === "calibration" && log.state === "completed" && log.date === today
  );
  return calibratedToday
    ? "Onboarding complete. Calibration is done, so today's training is complete."
    : "Onboarding complete. Today's workout is ready.";
}

export function wireOnboardingHandlers(ctx: HandlerContext): void {
  const { root, state, render } = ctx;
  // Persistence request (§1.1)
  root.querySelectorAll<HTMLButtonElement>('[data-action="request-persist"]').forEach((btn) => {
    btn.addEventListener("click", async () => {
      state.persistence = await requestStoragePersistence();
      if (state.persistence.persisted) {
        state.welcomeGatePassed = true;
        await state.db.put("onboarding_responses", {
          question_key: "phase0_welcome_passed",
          answer: true,
          answered_at: formatIsoWithOffset()
        });
        state.notice = { type: "ok", text: "Your data is now protected on this phone." };
      } else {
        state.notice = {
          type: "error",
          text: "Your data is not protected yet. Add the app to your Home Screen first, then try again."
        };
      }
      await render(root, state);
    });
  });

  // Review Item 2: Connections rows behave like an accordion; opening one collapses the others.
  root.querySelectorAll<HTMLDetailsElement>("details.conn-row").forEach((row) => {
    row.addEventListener("toggle", () => {
      if (!row.open) return;
      root.querySelectorAll<HTMLDetailsElement>("details.conn-row").forEach((other) => {
        if (other !== row) other.open = false;
      });
    });
  });

  // Onboarding navigation & steps (§4.1)
  root.querySelectorAll<HTMLButtonElement>('[data-action="onb-goto"]').forEach((btn) => {
    btn.addEventListener("click", async () => {
      const step = Number(btn.dataset.step);
      if (step > 1 && !state.welcomeGatePassed) return;
      state.onboardingStep = step;
      await saveOnboardingStepNumber(state.db, step);
      state.notice = null;
      state.profileDraft = null;
      state.profileError = null;
      await render(root, state);
    });
  });

  root.querySelectorAll<HTMLButtonElement>('[data-action="revisit-onb"]').forEach((btn) => {
    btn.addEventListener("click", async () => {
      state.onboardingStep = Number(btn.dataset.step ?? "2");
      state.tab = "onboarding";
      await render(root, state);
    });
  });

  root.querySelector<HTMLButtonElement>('[data-action="first-run-export"]')?.addEventListener("click", async () => {
    try {
      const { json, filename } = await exportBackupJson(state.db, { recordSnapshot: true });
      await shareOrDownloadBackup(json, filename);
      state.firstRunExportDone = true;
      await state.db.put("onboarding_responses", {
        question_key: "phase0_first_run_export_done",
        answer: true,
        answered_at: formatIsoWithOffset()
      });
      state.notice = { type: "ok", text: `Backup saved as ${filename}. Private keys were not included.` };
    } catch (err) {
      if (!(err instanceof DOMException && err.name === "AbortError")) {
        state.notice = { type: "error", text: err instanceof Error ? err.message : "Export failed." };
      }
    }
    await render(root, state);
  });

  root.querySelector<HTMLFormElement>('[data-form="onb-profile"]')?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const form = ev.currentTarget as HTMLFormElement;
    const fd = new FormData(form);
    // CL-13: capture everything the user entered before any re-render.
    const draft: ProfileDraft = {
      name: String(fd.get("name") ?? ""),
      birth_date: String(fd.get("birth_date") ?? ""),
      height_ft: String(fd.get("height_ft") ?? ""),
      height_inch: String(fd.get("height_inch") ?? ""),
      weight_lb: String(fd.get("weight_lb") ?? ""),
      sex: String(fd.get("sex") ?? ""),
      available_days_per_week: String(fd.get("available_days_per_week") ?? ""),
      preferred_split: String(fd.get("preferred_split") ?? "")
    };
    try {
      const weightRaw = draft.weight_lb.trim();
      const availRaw = draft.available_days_per_week.trim();
      const heightRaw = String(fd.get("height_in") ?? "").trim();
      await saveProfileStep(state.db, {
        name: draft.name,
        birth_date: draft.birth_date,
        height_in: heightRaw ? Number(heightRaw) : combineHeightFeetInches(draft.height_ft, draft.height_inch),
        weight_lb: weightRaw ? Number(weightRaw) : null,
        sex: (draft.sex || "unspecified") as SexValue,
        available_days_per_week: availRaw ? Number(availRaw) : null,
        ...(draft.preferred_split ? { preferred_split: draft.preferred_split } : {})
      });
      state.onboardingStep = 3;
      await saveOnboardingStepNumber(state.db, 3);
      // CL-47: refresh cached fixture weekly skeletons so the Home calendar strip
      // matches the newly saved available training days per week.
      await syncCachedFixtureSkeletonsToProfile(state.db);
      state.notice = null;
      state.profileDraft = null;
      state.profileError = null;
    } catch (err) {
      state.profileDraft = draft;
      state.profileError = err instanceof Error ? err.message : "Please check your profile details.";
      state.notice = null;
    }
    await render(root, state);
    if (state.profileError) {
      root.querySelector<HTMLElement>("[data-profile-error]")?.scrollIntoView({ block: "center" });
    }
  });

  root.querySelector<HTMLFormElement>('[data-form="onb-goal"]')?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const fd = new FormData(ev.currentTarget as HTMLFormElement);
    try {
      const order = parsePriorityOrder(String(fd.get("priority_order") ?? ""));
      if (!order) {
        throw new Error("Please rank Strength, Hypertrophy, and Endurance.");
      }
      const presetRaw = String(fd.get("aesthetic_preset") ?? "");
      await saveGoalStep(state.db, {
        priority_order: order,
        additional_goals: fd.getAll("additional_goals").map(String) as AdditionalGoalType[],
        aesthetic_preset: presetRaw ? (presetRaw as AestheticPreset) : null,
        target_muscle_groups: fd.getAll("target_muscle_groups").map(String) as CoverageGroup[],
        target_description: String(fd.get("target_description") ?? "")
      });
      await syncCachedFixtureSkeletonsToProfile(state.db);
      state.onboardingStep = 4;
      await saveOnboardingStepNumber(state.db, 4);
      state.notice = null;
    } catch (err) {
      state.notice = { type: "error", text: err instanceof Error ? err.message : "Could not save priorities." };
    }
    await render(root, state);
  });

  root.querySelector<HTMLFormElement>('[data-form="onb-xai-key"]')?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const fd = new FormData(ev.currentTarget as HTMLFormElement);
    const keyVal = String(fd.get("xai_api_key") ?? "").trim();
    if (keyVal) {
      await setSecret(state.db, "xai_api_key", keyVal);
      // A new key is untested until the connection test passes.
      await setAppSetting(state.db, "xai_last_test_at", null);
    }
    if (keyVal || (await hasSecret(state.db, "xai_api_key"))) {
      state.grokBusy = true;
      try {
        const res = await testXaiConnection(state.db);
        state.notice = { type: res.ok ? "ok" : "error", text: res.message };
      } catch (err) {
        state.notice = { type: "error", text: err instanceof Error ? err.message : "Connection test failed." };
      } finally {
        state.grokBusy = false;
      }
    }
    // Review Item 2: saving the xAI key stays on the Connections step.
    state.onboardingStep = 4;
    await saveOnboardingStepNumber(state.db, 4);
    await render(root, state);
  });

  root
    .querySelectorAll<HTMLFormElement>('[data-form="onb-add-equip"], [data-form="settings-add-equip"]')
    .forEach((form) => {
      form.addEventListener("submit", async (ev) => {
        ev.preventDefault();
        const fd = new FormData(ev.currentTarget as HTMLFormElement);
        try {
          await addTypedEquipment(state.db, {
            brand: String(fd.get("brand") ?? ""),
            name: String(fd.get("name") ?? ""),
            model_number: String(fd.get("model_number") ?? "")
          });
          state.notice = null;
          state.equipmentPresetMessage = null;
        } catch (err) {
          state.notice = {
            type: "error",
            text: err instanceof Error ? err.message : "Could not add equipment."
          };
        }
        await render(root, state);
      });
    });

  // CL-44: equipment preset dropdown beside Add Equipment (Onboarding Step 7 and Settings).
  root
    .querySelectorAll<HTMLSelectElement>('select[data-action="load-equipment-preset"]')
    .forEach((select) => {
      select.addEventListener("change", async () => {
        const presetId = select.value;
        if (!presetId) return;
        select.value = "";
        try {
          const result = await loadEquipmentPreset(state.db, presetId);
          state.equipmentPresetMessage = result.message;
        } catch (err) {
          state.equipmentPresetMessage = null;
          state.notice = {
            type: "error",
            text: err instanceof Error ? err.message : "Could not load the equipment preset."
          };
        }
        await render(root, state);
      });
    });

  root
    .querySelectorAll<HTMLButtonElement>(
      '[data-action="onb-remove-equip"], [data-action="settings-remove-equip"]'
    )
    .forEach((btn) => {
      btn.addEventListener("click", async () => {
        await softRemoveEquipment(state.db, Number(btn.dataset.id));
        state.equipmentPresetMessage = null;
        await render(root, state);
      });
    });

  root.querySelector<HTMLFormElement>('[data-form="onb-add-injury"]')?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const fd = new FormData(ev.currentTarget as HTMLFormElement);
    const restrictions = String(fd.get("restrictions") ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    await addInjury(state.db, {
      body_area: String(fd.get("body_area")) as BodyArea,
      severity: String(fd.get("severity")) as InjurySeverity,
      source: "onboarding",
      description: String(fd.get("description") ?? ""),
      restrictions
    });
    await render(root, state);
  });

  root.querySelector<HTMLButtonElement>('[data-action="start-calibration"]')?.addEventListener("click", async () => {
    const dayStatus = await getDayBoundaryStatus(state.db);
    const calPlan = await buildCalibrationWorkout(state.db, dayStatus.currentTrainingDay);
    state.activeSession = await startWorkoutSession(state.db, {
      plan_id: null,
      date: dayStatus.currentTrainingDay,
      kind: "calibration",
      plan: calPlan
    });
    state.calibrationReturnToOnboarding = !state.onboardingCompleted;
    state.tab = "workout";
    await render(root, state);
  });

  root.querySelector<HTMLButtonElement>('[data-action="complete-onboarding"]')?.addEventListener("click", async () => {
    await completeOnboarding(state.db);
    state.onboardingCompleted = true;
    state.tab = "home";
    state.notice = { type: "ok", text: await onboardingCompleteMessage(state.db) };
    await render(root, state);
  });
}
