import { listBetaBundles, saveManualBetaBundle, setBetaAutoExportSetting } from "../../beta/snapshots.ts";
import { recordBetaSessionEvent } from "../../beta/sessionEvents.ts";
import { exportBackupJson, restoreFromBackupJson, shareOrDownloadBackup } from "../../backup/backup.ts";
import { resetAllAppData } from "../../backup/reset.ts";
import { importHealthAutoExportJson } from "../../data/healthAutoExport.ts";
import { buildOuraAuthUrl, disconnectOura, syncOuraData } from "../../data/oura.ts";
import { loadIntegrationSettings, setAppSetting } from "../../data/settingsStore.ts";
import { formatIsoWithOffset, toLocalIsoDate } from "../../db/dates.ts";
import { upgradeStoredData } from "../../db/upgrade.ts";
import { listDebugLogs, pruneDebugLog } from "../../debug-log/logger.ts";
import { testXaiConnection } from "../../grok/client.ts";
import { getDayBoundaryStatus } from "../../logging/dayBoundary.ts";
import { clearPendingWorkoutExport, getInProgressWorkout } from "../../logging/logger.ts";
import { saveSchedule } from "../../onboarding/service.ts";
import { saveTargetWeight } from "../../services/bodyComposition.ts";
import { ParameterValidationError, resetParameterToDefault, seedParametersAndProfile, updateParameter } from "../../parameters/engine.ts";
import { syncCachedFixtureSkeletonsToProfile } from "../../plans/fixtures.ts";
import { pendingScheduleChange } from "../../plans/schedule.ts";
import { checkStoragePersistence } from "../../pwa/platform.ts";
import { deleteSecret, getSecret, setSecret } from "../../secrets/store.ts";
import { formatShortDate, parseLayout } from "../profileForm.ts";
import type { AppState } from "../state.ts";
import { createWheelState } from "../workoutWheel.ts";
import type { HandlerContext } from "./context.ts";
import { wireHealthRelayHandlers } from "./healthRelayHandlers.ts";

export function wireSettingsHandlers(ctx: HandlerContext): void {
  const { root, state, render } = ctx;
  const refreshParameters = ctx.refreshParameters;
  const stopTimer = ctx.stopTimer;
  root.querySelector<HTMLFormElement>('[data-form="settings-target-weight"]')?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const fd = new FormData(ev.currentTarget as HTMLFormElement);
    const raw = String(fd.get("target_weight_lb") ?? "").trim();
    try {
      await saveTargetWeight(state.db, raw === "" ? null : Number(raw));
      state.notice = { type: "ok", text: raw === "" ? "Target weight cleared." : "Target weight saved." };
    } catch (err) {
      state.notice = { type: "error", text: err instanceof Error ? err.message : "Invalid target weight." };
    }
    await render(root, state);
  });

  // Parameters actions (§3.5)
  root.querySelector<HTMLSelectElement>('[data-action="filter-group"]')?.addEventListener("change", (ev) => {
    state.selectedParamGroup = (ev.target as HTMLSelectElement).value;
    void render(root, state);
  });

  root.querySelectorAll<HTMLButtonElement>('[data-action="save-param"]').forEach((btn) => {
    btn.addEventListener("click", async () => {
      const key = btn.dataset.key;
      if (!key) return;
      const valInput = root.querySelector<HTMLInputElement>(`[data-input-value="${key}"]`);
      const enInput = root.querySelector<HTMLInputElement>(`[data-input-enabled="${key}"]`);
      if (!valInput || !enInput) return;
      try {
        const res = await updateParameter(state.db, {
          key,
          value: Number(valInput.value),
          enabled: enInput.checked
        });
        await refreshParameters(state);
        state.paramMessages[key] = res.changed
          ? { type: "ok", text: `Saved. Settings version v${res.version}.` }
          : { type: "ok", text: "No changes to save." };
      } catch (err) {
        state.paramMessages[key] = {
          type: "error",
          text:
            err instanceof ParameterValidationError || err instanceof Error
              ? err.message
              : "Invalid parameter value."
        };
      }
      await render(root, state);
    });
  });

  root.querySelectorAll<HTMLButtonElement>('[data-action="reset-param"]').forEach((btn) => {
    btn.addEventListener("click", async () => {
      const key = btn.dataset.key;
      if (!key) return;
      const res = await resetParameterToDefault(state.db, key);
      await refreshParameters(state);
      state.paramMessages[key] = res.changed
        ? { type: "ok", text: `Reset to default. Settings version v${res.version}.` }
        : { type: "ok", text: "Already at default." };
      await render(root, state);
    });
  });

  // Settings / Backup / Secrets / Debug Log actions
  root.querySelector<HTMLFormElement>('[data-form="settings-xai-key"]')?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const fd = new FormData(ev.currentTarget as HTMLFormElement);
    const keyVal = String(fd.get("xai_api_key") ?? "").trim();
    if (keyVal) {
      await setSecret(state.db, "xai_api_key", keyVal);
      // A new key is untested until the connection test passes.
      await setAppSetting(state.db, "xai_last_test_at", null);
    } else if (!(await getSecret(state.db, "xai_api_key"))) {
      state.notice = { type: "warn", text: "Paste your xAI API key first." };
      await render(root, state);
      return;
    }
    state.grokBusy = true;
    await render(root, state);
    try {
      const res = await testXaiConnection(state.db);
      state.notice = { type: res.ok ? "ok" : "error", text: res.message };
    } catch (err) {
      state.notice = { type: "error", text: err instanceof Error ? err.message : "Connection test failed." };
    } finally {
      state.grokBusy = false;
    }
    await render(root, state);
  });

  root.querySelector<HTMLButtonElement>('[data-action="delete-xai-key"]')?.addEventListener("click", async () => {
    await deleteSecret(state.db, "xai_api_key");
    await setAppSetting(state.db, "xai_last_test_at", null);
    await setAppSetting(state.db, "app_mode", "fixture");
    state.notice = { type: "ok", text: "xAI API key removed. Fitness AI will use Built-in workouts." };
    await render(root, state);
  });

  root.querySelector<HTMLButtonElement>('[data-action="export-backup"]')?.addEventListener("click", async () => {
    try {
      const { json, filename } = await exportBackupJson(state.db, { recordSnapshot: true });
      const mode = await shareOrDownloadBackup(json, filename);
      await clearPendingWorkoutExport(state.db);
      state.pendingWorkoutExport = false;
      state.notice = { type: "ok", text: `Backup ${mode} (${filename}). Secrets excluded.` };
    } catch (err) {
      if (!(err instanceof DOMException && err.name === "AbortError")) {
        state.notice = { type: "error", text: err instanceof Error ? err.message : "Export failed." };
      }
    }
    await render(root, state);
  });

  root.querySelector<HTMLInputElement>("#restore-file-input")?.addEventListener("change", async (ev) => {
    const file = (ev.target as HTMLInputElement).files?.[0];
    if (!file) return;
    state.pendingRestoreJson = await file.text();
    state.pendingRestoreFilename = file.name;
    await render(root, state);
  });

  root.querySelector<HTMLButtonElement>('[data-action="cancel-restore"]')?.addEventListener("click", () => {
    state.pendingRestoreJson = null;
    state.pendingRestoreFilename = null;
    void render(root, state);
  });

  root.querySelector<HTMLButtonElement>('[data-action="confirm-restore"]')?.addEventListener("click", async () => {
    if (!state.pendingRestoreJson) return;
    try {
      await restoreFromBackupJson(state.db, state.pendingRestoreJson);
      state.pendingRestoreJson = null;
      state.pendingRestoreFilename = null;
      await seedParametersAndProfile(state.db);
      await upgradeStoredData(state.db);
      await refreshParameters(state);
      const profiles = await state.db.getAll("profile");
      state.onboardingCompleted = profiles[0]?.onboarding_completed_at !== null;
      state.activeSession = await getInProgressWorkout(state.db);
      state.notice = {
        type: "ok",
        text: "Backup restored. A copy of your previous data was saved first, and your private keys were kept."
      };
    } catch (err) {
      state.pendingRestoreJson = null;
      state.pendingRestoreFilename = null;
      state.notice = { type: "error", text: err instanceof Error ? err.message : "Restore failed." };
    }
    await render(root, state);
  });

  // CL-04: confirmed Reset / Clear All App Data
  root.querySelector<HTMLButtonElement>('[data-action="open-reset-confirm"]')?.addEventListener("click", async () => {
    state.resetConfirmOpen = true;
    state.notice = null;
    await render(root, state);
  });
  root.querySelector<HTMLButtonElement>('[data-action="cancel-reset"]')?.addEventListener("click", async () => {
    state.resetConfirmOpen = false;
    await render(root, state);
  });
  root.querySelector<HTMLButtonElement>('[data-action="confirm-reset"]')?.addEventListener("click", async () => {
    stopTimer(state);
    try {
      await resetAllAppData(state.db);
      const persistence = await checkStoragePersistence();
      Object.assign(state, {
        tab: "onboarding",
        persistence,
        welcomeGatePassed: persistence.persisted,
        firstRunExportDone: false,
        onboardingCompleted: false,
        onboardingStep: 1,
        pendingWorkoutExport: false,
        selectedParamGroup: "ALL",
        paramMessages: {},
        activeSession: null,
        fallbackMenuOpen: false,
        fallbackCandidates: [],
        expandedHistoryLogId: null,
        showStopEarlyForm: false,
        pendingRestoreJson: null,
        pendingRestoreFilename: null,
        calibrationReturnToOnboarding: false,
        resetConfirmOpen: false,
        settingsSubmenu: "menu",
        movementForm: null,
        injuryFormOpen: false,
        dayOverrideFormOpen: false,
        humeEditorOpen: false,
        profileDraft: null,
        profileError: null,
        equipmentPresetMessage: null,
    workoutWheel: createWheelState(),
        notifications: [],
        notificationPreview: null,
        notificationsOpen: false,
        homeSheet: null,
        homeExpandedWidget: null,
        weekOpen: false,
        notice: { type: "ok", text: "All app data was cleared. You can start onboarding again from the beginning." }
      } satisfies Partial<AppState>);
      if (persistence.persisted) {
        await state.db.put("onboarding_responses", {
          question_key: "phase0_welcome_passed",
          answer: true,
          answered_at: formatIsoWithOffset()
        });
      }
      await refreshParameters(state);
    } catch (err) {
      state.resetConfirmOpen = false;
      state.notice = { type: "error", text: err instanceof Error ? err.message : "Reset failed." };
    }
    await render(root, state);
  });

  root.querySelector<HTMLButtonElement>('[data-action="prune-logs"]')?.addEventListener("click", async () => {
    const pruned = await pruneDebugLog(state.db);
    state.notice = { type: "ok", text: `Pruned ${pruned} debug log entries older than 30 days.` };
    await render(root, state);
  });

  root.querySelector<HTMLButtonElement>('[data-action="export-logs"]')?.addEventListener("click", async () => {
    try {
      const logs = await listDebugLogs(state.db);
      const mode = await shareOrDownloadBackup(
        JSON.stringify(logs, null, 2),
        `fitness-ai-debug-log-${toLocalIsoDate()}.json`
      );
      state.notice = { type: "ok", text: `Debug log ${mode} (${logs.length} entries).` };
    } catch (err) {
      if (!(err instanceof DOMException && err.name === "AbortError")) {
        state.notice = { type: "error", text: err instanceof Error ? err.message : "Export failed." };
      }
    }
    await render(root, state);
  });

  // Beta report: live export, saved bundles, auto-export toggles
  root.querySelector<HTMLButtonElement>('[data-action="export-beta-report"]')?.addEventListener("click", async () => {
    try {
      const saved = await saveManualBetaBundle(state.db);
      recordBetaSessionEvent({ category: "interaction", name: "beta_report_exported", detail: { trigger: "manual" } });
      const mode = await shareOrDownloadBackup(saved.bundle_json, saved.filename);
      state.notice = { type: "ok", text: `Beta report ${mode}.` };
    } catch (err) {
      if (!(err instanceof DOMException && err.name === "AbortError")) {
        state.notice = { type: "error", text: err instanceof Error ? err.message : "Beta report export failed." };
      }
    }
    await render(root, state);
  });

  root.querySelectorAll<HTMLButtonElement>('[data-action="share-beta-bundle"]').forEach((btn) => {
    btn.addEventListener("click", async () => {
      try {
        const bundle = (await listBetaBundles(state.db)).find((b) => b.id === btn.dataset.bundleId);
        if (!bundle) throw new Error("That saved beta report is no longer available.");
        const mode = await shareOrDownloadBackup(bundle.bundle_json, bundle.filename);
        state.notice = { type: "ok", text: `Saved beta report ${mode}.` };
      } catch (err) {
        if (!(err instanceof DOMException && err.name === "AbortError")) {
          state.notice = { type: "error", text: err instanceof Error ? err.message : "Beta report export failed." };
        }
      }
      await render(root, state);
    });
  });

  root.querySelectorAll<HTMLInputElement>('[data-action="toggle-beta-auto"]').forEach((input) => {
    input.addEventListener("change", async () => {
      const which = input.dataset.betaToggle === "post_workout" ? "post_workout" : "midnight";
      await setBetaAutoExportSetting(state.db, which, input.checked);
      recordBetaSessionEvent({ category: "interaction", name: "settings_saved", detail: { setting: "beta_" + which + "_auto_export", on: input.checked } });
      state.notice = {
        type: "ok",
        text: `${which === "midnight" ? "Daily midnight" : "Post-workout"} auto-export turned ${input.checked ? "on" : "off"}.`
      };
      await render(root, state);
    });
  });

  // Phase 2: Oura Ring connect / sync / disconnect
  root.querySelectorAll<HTMLFormElement>('[data-form="oura-connect"]').forEach((form) => {
    form.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const fd = new FormData(form);
      const clientId = String(fd.get("oura_client_id") ?? "").trim();
      try {
        const { url } = await buildOuraAuthUrl(clientId);
        window.location.assign(url);
      } catch (err) {
        state.notice = { type: "error", text: err instanceof Error ? err.message : "Could not start Oura sign-in. Please try again." };
        await render(root, state);
      }
    });
  });

  root.querySelectorAll<HTMLButtonElement>('[data-action="sync-oura"]').forEach((btn) => {
    btn.addEventListener("click", async () => {
      state.ouraSyncing = true;
      await render(root, state);
      try {
        const res = await syncOuraData(state.db);
        state.notice = res.ok
          ? { type: "ok", text: `Oura synced (${res.daysSynced} days updated).` }
          : { type: "warn", text: res.error ?? "Oura sync failed." };
      } catch (err) {
        state.notice = { type: "error", text: err instanceof Error ? err.message : "Oura sync failed." };
      } finally {
        state.ouraSyncing = false;
      }
      await render(root, state);
    });
  });

  root.querySelector<HTMLButtonElement>('[data-action="disconnect-oura"]')?.addEventListener("click", async () => {
    await disconnectOura(state.db);
    state.notice = { type: "ok", text: "Oura Ring disconnected and tokens removed from this device." };
    await render(root, state);
  });

  // Phase 2: Health Auto Export JSON file import
  root.querySelectorAll<HTMLInputElement>('[data-hae-input="1"]').forEach((input) => {
    input.addEventListener("change", async () => {
      const file = input.files?.[0];
      if (!file) return;
      try {
        const raw = await file.text();
        const res = await importHealthAutoExportJson(state.db, raw, file.name);
        state.notice = {
          type: "ok",
          text: `Imported ${res.summary.metrics_added} metrics and ${res.summary.workouts_added} workouts (${res.summary.metrics_skipped + res.summary.workouts_skipped} duplicates skipped).`
        };
      } catch (err) {
        state.notice = { type: "error", text: err instanceof Error ? err.message : "Health Auto Export import failed." };
      }
      await render(root, state);
    });
  });
}

export function wireSettingsIntegrationHandlers(ctx: HandlerContext): void {
  const { root, state, render } = ctx;
  wireHealthRelayHandlers(ctx);
  // Test xAI connection (switches to Live AI when it passes)
  root.querySelectorAll<HTMLButtonElement>('[data-action="test-xai-connection"]').forEach((btn) => {
    btn.addEventListener("click", async () => {
      state.grokBusy = true;
      await render(root, state);
      try {
        const res = await testXaiConnection(state.db);
        state.notice = { type: res.ok ? "ok" : "error", text: res.message };
      } catch (err) {
        state.notice = { type: "error", text: err instanceof Error ? err.message : "Connection test failed." };
      } finally {
        state.grokBusy = false;
      }
      await render(root, state);
    });
  });

  // Manual toggle between Live AI and Built-in workouts
  root.querySelector<HTMLButtonElement>('[data-action="toggle-app-mode"]')?.addEventListener("click", async (ev) => {
    const next = (ev.currentTarget as HTMLButtonElement).dataset.nextMode === "live" ? "live" : "fixture";
    if (next === "live") {
      const integrations = await loadIntegrationSettings(state.db);
      const verified =
        (await getSecret(state.db, "xai_api_key")) !== null &&
        integrations.xai_last_test_at !== null &&
        integrations.xai_last_error === null;
      if (!verified) {
        state.notice = { type: "warn", text: "Save and test your xAI API key before switching to Live AI." };
        await render(root, state);
        return;
      }
    }
    await setAppSetting(state.db, "app_mode", next);
    state.notice = {
      type: "ok",
      text: next === "live" ? "Switched to Live AI workouts." : "Switched to Built-in workouts."
    };
    await render(root, state);
  });
}

export function wireScheduleHandlers(ctx: HandlerContext): void {
  const { root, state, render } = ctx;
  // CL-52: Settings → Profile & Goals schedule (split add-ons and weekdays)
  root.querySelector<HTMLFormElement>('[data-form="settings-schedule"]')?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const fd = new FormData(ev.currentTarget as HTMLFormElement);
    try {
      await saveSchedule(state.db, {
        preferred_split: String(fd.get("preferred_split") ?? ""),
        weekday_layout: parseLayout(String(fd.get("weekday_layout") ?? ""))
      });
      await syncCachedFixtureSkeletonsToProfile(state.db);
      const today = (await getDayBoundaryStatus(state.db)).currentTrainingDay;
      const change = await pendingScheduleChange(state.db, today);
      state.notice = {
        type: "ok",
        text: change
          ? `Schedule saved. This week stays as planned; the new layout starts Monday, ${formatShortDate(change.starts_on)}.`
          : "Schedule saved."
      };
    } catch (err) {
      state.notice = { type: "error", text: err instanceof Error ? err.message : "Could not save your schedule." };
    }
    await render(root, state);
  });
}
