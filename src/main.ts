import "./styles.css";
import { ensureDailySnapshot } from "./backup/backup.ts";
import { FitnessDb } from "./db/client.ts";
import { formatIsoWithOffset, formatTrainingDate } from "./db/dates.ts";
import { syncCurrentTrainingDay } from "./logging/dayBoundary.ts";
import { pruneDebugLog } from "./debug-log/logger.ts";
import { upgradeStoredData } from "./db/upgrade.ts";
import { getInProgressWorkout, hasPendingWorkoutExport } from "./logging/logger.ts";
import { getSavedOnboardingStepNumber } from "./onboarding/service.ts";
import { getEffectiveParameters, seedParametersAndProfile } from "./parameters/engine.ts";
import { checkStoragePersistence, isIosSafari, isStandaloneMode, registerServiceWorker } from "./pwa/platform.ts";
import { renderHistoryView, renderPrsView } from "./ui/historyView.ts";
import { renderHomeView } from "./ui/homeView.ts";
import { renderOnboardingProgress, renderOnboardingView } from "./ui/onboardingView.ts";
import { renderSettingsView } from "./ui/settingsView.ts";
import { autoSyncOuraIfDue, handleOuraOAuthCallback, syncOuraData } from "./data/oura.ts";
import { DEFAULT_HAE_RELAY_URL, syncHealthAutoExportFromRelay } from "./data/healthAutoExportSync.ts";
import { loadIntegrationSettings } from "./data/settingsStore.ts";
import { healthRelayUiState, renderHealthRelayStatus } from "./ui/healthRelayView.ts";
import { formatRestTime, type ActiveTab, type AppState } from "./ui/state.ts";
import { captureRenderSnapshot, installBetaSessionCapture, recordBetaSessionEvent } from "./beta/sessionEvents.ts";
import { runMidnightBetaSnapshot } from "./beta/snapshots.ts";
import { scheduleBetaReportUpload } from "./beta/upload.ts";
import { initialLaunchTab } from "./ui/launchTab.ts";
import { wireHeightWheels, wireMusclePicker, wirePriorityBricks } from "./ui/profileInteractions.ts";
import { wireSplitSelector } from "./ui/profileForm.ts";
import { renderRestTimerBar, renderWorkoutView, restRingOffset } from "./ui/workoutView.ts";
import { createRestTimerState, syncRestTimerToSession } from "./ui/restTimer.ts";
import {
  ingestNotice,
  renderNotificationBell,
  renderNotificationSheet,
  startPreview,
  syncNotificationPreview,
  wireNotificationHandlers
} from "./ui/notificationCenter.ts";
import { browserScrollEnv, createScrollReset, resetScroll } from "./ui/screenScroll.ts";
import { icon } from "./ui/icons.ts";
import type { HandlerContext } from "./ui/handlers/context.ts";
import { wireOnboardingHandlers } from "./ui/handlers/onboardingHandlers.ts";
import { wireWeekHandlers } from "./ui/handlers/weekHandlers.ts";
import { wireWorkoutHandlers } from "./ui/handlers/workoutHandlers.ts";
import { wireHistoryHandlers } from "./ui/handlers/historyHandlers.ts";
import { wireInjuriesHandlers } from "./ui/handlers/injuriesHandlers.ts";
import { wireScheduleHandlers, wireSettingsHandlers, wireSettingsIntegrationHandlers } from "./ui/handlers/settingsHandlers.ts";
import {
  wireHomeHandlers,
  wireHomeNoticeHandlers,
  wireHomePlanHandlers,
  wireHomeTailHandlers
} from "./ui/handlers/homeHandlers.ts";
import { installOverlayHandlers, syncOverlaysAfterRender } from "./ui/overlays.ts";
import { syncPinnedOffsets } from "./ui/pinnedChrome.ts";
import { dismissLaunchSplash } from "./pwa/splash.ts";
import { createWheelState, stageMovementId } from "./ui/workoutWheel.ts";

async function bootstrap(): Promise<void> {
  const root = document.querySelector<HTMLDivElement>("#app");
  if (!root) return;
  installOverlayHandlers();
  // A reload starts at the top instead of the offset the browser remembered.
  if ("scrollRestoration" in history) history.scrollRestoration = "manual";

  const db = await FitnessDb.open();
  installBetaSessionCapture(db);
  recordBetaSessionEvent({ category: "ui_state", name: "app_boot", detail: {} });
  await seedParametersAndProfile(db);
  await pruneDebugLog(db);
  await ensureDailySnapshot(db);
  // The training day follows the phone's real local calendar date.
  await syncCurrentTrainingDay(db);
  await upgradeStoredData(db);
  const profile = (await db.getAll("profile"))[0]!;

  const [welcomeResp, exportResp, savedStep, activeSession, pendingExport, persistence] =
    await Promise.all([
      db.get("onboarding_responses", "phase0_welcome_passed"),
      db.get("onboarding_responses", "phase0_first_run_export_done"),
      getSavedOnboardingStepNumber(db),
      getInProgressWorkout(db),
      hasPendingWorkoutExport(db),
      checkStoragePersistence()
    ]);

  const welcomeGatePassed = welcomeResp?.answer === true || persistence.persisted;
  if (welcomeGatePassed && welcomeResp?.answer !== true) {
    await db.put("onboarding_responses", {
      question_key: "phase0_welcome_passed",
      answer: true,
      answered_at: formatIsoWithOffset()
    });
  }

  const onboardingCompleted = profile.onboarding_completed_at !== null;
  const initialTab: ActiveTab = initialLaunchTab({ onboardingCompleted });

  const state: AppState = {
    db,
    tab: initialTab,
    online: navigator.onLine,
    standalone: isStandaloneMode(),
    iosSafari: isIosSafari(),
    persistence,
    welcomeGatePassed,
    firstRunExportDone: exportResp?.answer === true,
    onboardingCompleted,
    onboardingStep: welcomeGatePassed ? Math.max(savedStep, 1) : 1,
    swStatus: { state: "registering", message: "Registering offline shell…" },
    waitingSwUpdate: null,
    pendingWorkoutExport: pendingExport,
    parametersVersion: profile.parameters_version,
    parameters: await getEffectiveParameters(db),
    selectedParamGroup: "ALL",
    paramMessages: {},
    activeSession,
    fallbackMenuOpen: false,
    fallbackSlot: "full body",
    fallbackCandidates: [],
    expandedHistoryLogId: null,
    prCategory: "upper",
    expandedPrKey: null,
    showStopEarlyForm: false,
    restTimer: createRestTimerState(),
    notice: null,
    pendingRestoreJson: null,
    pendingRestoreFilename: null,
    calibrationReturnToOnboarding: false,
    resetConfirmOpen: false,
    profileDraft: null,
    profileError: null,
    equipmentPresetMessage: null,
    workoutWheel: createWheelState(),
    settingsSubmenu: "menu"
  };

  window.addEventListener("online", () => {
    state.online = true;
    void render(root, state);
  });
  window.addEventListener("offline", () => {
    state.online = false;
    void render(root, state);
  });

  // Foreground / resume & midnight refresh: if the real calendar date moved on while the app
  // sat in the background (or stayed open past midnight), sync the training day and redraw.
  let renderedDate = formatTrainingDate(new Date());
  let midnightTimer: number | null = null;
  const refreshIfDateChanged = async () => {
    const today = formatTrainingDate(new Date());
    scheduleMidnightRefresh();
    scheduleBetaReportUpload(state.db, runMidnightBetaSnapshot(state.db));
    if (today === renderedDate) return;
    recordBetaSessionEvent({ category: "calendar", name: "date_rollover", detail: { from: renderedDate, to: today } });
    renderedDate = today;
    await syncCurrentTrainingDay(state.db);
    await render(root, state);
  };
  const scheduleMidnightRefresh = () => {
    if (midnightTimer !== null) window.clearTimeout(midnightTimer);
    const now = new Date();
    const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 2);
    midnightTimer = window.setTimeout(() => void refreshIfDateChanged(), nextMidnight.getTime() - now.getTime());
  };
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") void refreshIfDateChanged();
  });
  window.addEventListener("focus", () => void refreshIfDateChanged());
  window.addEventListener("pageshow", () => void refreshIfDateChanged());
  scheduleMidnightRefresh();
  void runMidnightBetaSnapshot(db).catch(() => undefined);

  state.swStatus = await registerServiceWorker((applyUpdate) => {
    state.waitingSwUpdate = applyUpdate;
    startPreview(state, "An app update is ready", "ok");
    state.swStatus = {
      state: "update-available",
      message: "A newer offline shell is ready.",
      applyUpdate
    };
    void render(root, state);
  });

  // Phase 2: handle Oura OAuth2 PKCE callback if returning from Oura authorize
  if (window.location.search.includes("code=") || window.location.search.includes("error=")) {
    const cb = await handleOuraOAuthCallback(db, window.location.search);
    if (cb.handled) {
      window.history.replaceState({}, document.title, window.location.pathname);
      if (cb.ok) {
        const synced = await syncOuraData(db);
        state.notice = synced.ok
          ? { type: "ok", text: `Oura Ring connected and synced (${synced.daysSynced} days).` }
          : { type: "warn", text: `Oura Ring connected, but initial sync failed: ${synced.error ?? "unknown error"}` };
      } else {
        state.notice = { type: "error", text: cb.error ?? "Oura sign-in could not be completed. Tap Connect Oura Ring to try again." };
      }
    }
  }

  await render(root, state);
  // CL-02: fade out the launch splash once the first render is on screen.
  dismissLaunchSplash();
  // Beta reports saved earlier (including the midnight catch-up) upload silently after first render.
  scheduleBetaReportUpload(db, runMidnightBetaSnapshot(db));

  // Health relay sync never blocks app launch.
  const backgroundHealthSync = () => {
    void (async () => {
      try {
        // Also runs during onboarding, so returning from Health Auto Export on the Connections step pulls data.
        const duringOnboarding = !state.onboardingCompleted;
        const result = await syncHealthAutoExportFromRelay(state.db);
        if (duringOnboarding) {
          if (state.tab !== "onboarding" || state.onboardingCompleted) return;
          if (result.status === "unconfigured" || result.status === "throttled") return;
          const active = document.activeElement;
          if (active && root.contains(active) && active.matches("input, textarea, select")) return;
          if (healthRelayUiState(state.db).busy) return;
          const y = window.scrollY;
          await render(root, state);
          window.scrollTo(0, y);
          return;
        }
        if (result.status === "unconfigured" || result.status === "throttled") return;

        if (state.tab === "settings" && state.settingsSubmenu === "integrations") {
          const status = root.querySelector<HTMLElement>("[data-hae-relay-status]");
          const integrations = await loadIntegrationSettings(state.db);
          if (status) status.innerHTML = renderHealthRelayStatus(state.db, integrations);
        }

        if (result.status !== "synced") return;
        const { metrics_added, workouts_added } = result.imported.summary;
        if (metrics_added + workouts_added === 0) return;

        const notifications = state.notifications ?? [];
        state.notifications = [
          {
            id: Math.max(0, ...notifications.map((n) => n.id)) + 1,
            level: "ok",
            text: `Apple Health updated: ${metrics_added} new metrics and ${workouts_added} new workouts.`,
            read: false
          },
          ...notifications
        ];

        const active = document.activeElement;
        const editing = Boolean(active && root.contains(active) && active.matches("input, textarea, select"));
        if (editing || state.notificationsOpen) return;

        if (state.tab === "home") {
          if (state.weekOpen || state.homeSheet || state.dayOverrideFormOpen) return;
        } else if (state.tab === "settings" && state.settingsSubmenu === "integrations") {
          if (healthRelayUiState(state.db).busy || state.humeEditorOpen) return;
          const integrations = await loadIntegrationSettings(state.db);
          const url = root.querySelector<HTMLInputElement>("#hae-relay-url");
          if (url && url.value !== (integrations.hae_relay_url || DEFAULT_HAE_RELAY_URL)) return;
          if (Array.from(root.querySelectorAll<HTMLInputElement>("main input")).some((input) =>
            input.id !== "hae-relay-url" && input.type !== "file" && input.value !== input.defaultValue
          )) return;
          if (state.tab !== "settings" || state.settingsSubmenu !== "integrations") return;
        } else {
          return;
        }

        const openDetails = Array.from(root.querySelectorAll<HTMLDetailsElement>("main details")).map((d) => d.open);
        const y = window.scrollY;
        await render(root, state);
        root.querySelectorAll<HTMLDetailsElement>("main details").forEach((d, i) => {
          if (openDetails[i]) d.open = true;
        });
        window.scrollTo(0, y);
      } catch {
        // Background sync failures must never interrupt the app.
      }
    })();
  };

  // Oura background sync on launch and resume, throttled, and never blocking the app.
  const backgroundOuraSync = () => {
    if (!state.onboardingCompleted || state.ouraSyncing) return;
    void (async () => {
      try {
        const result = await autoSyncOuraIfDue(state.db);
        if (!result || !result.ok || result.daysSynced === 0) return;
        const active = document.activeElement;
        const editing = Boolean(active && root.contains(active) && active.matches("input, textarea, select"));
        if (editing || state.notificationsOpen || state.activeSession) return;
        if (state.tab === "home" && (state.weekOpen || state.homeSheet || state.dayOverrideFormOpen || state.humeEditorOpen)) return;
        if (state.tab !== "home" && !(state.tab === "settings" && state.settingsSubmenu === "integrations")) return;
        const openDetails = Array.from(root.querySelectorAll<HTMLDetailsElement>("main details")).map((d) => d.open);
        const y = window.scrollY;
        await render(root, state);
        root.querySelectorAll<HTMLDetailsElement>("main details").forEach((d, i) => {
          if (openDetails[i]) d.open = true;
        });
        window.scrollTo(0, y);
      } catch {
        // Background sync failures must never interrupt the app.
      }
    })();
  };

  healthSyncCallbacks.set(state, () => {
    if (state.onboardingCompleted) {
      healthSyncCallbacks.delete(state);
      backgroundHealthSync();
      backgroundOuraSync();
    }
  });
  if (state.onboardingCompleted) {
    healthSyncCallbacks.delete(state);
    backgroundHealthSync();
    backgroundOuraSync();
  }
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      backgroundHealthSync();
      backgroundOuraSync();
    }
  });
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) {
      backgroundHealthSync();
      backgroundOuraSync();
    }
  });
  window.addEventListener("online", () => {
    backgroundHealthSync();
    backgroundOuraSync();
  });
}

// Holds the initial sync until the user finishes onboarding.
const healthSyncCallbacks = new WeakMap<AppState, () => void>();

async function refreshParameters(state: AppState): Promise<void> {
  const profiles = await state.db.getAll("profile");
  state.parametersVersion = profiles[0]?.parameters_version ?? 1;
  state.parameters = await getEffectiveParameters(state.db);
}

function stopTimer(state: AppState): void {
  if (state.restTimer.intervalId !== null) {
    window.clearInterval(state.restTimer.intervalId);
    state.restTimer.intervalId = null;
  }
  state.restTimer.running = false;
}

let scrollReset: ReturnType<typeof createScrollReset> | null = null;

async function render(root: HTMLDivElement, state: AppState): Promise<void> {
  // Status messages never sit above the page: they go to the Notification Center and preview in the bell.
  ingestNotice(state);

  if (state.tab === "workout") {
    syncRestTimerToSession(state.restTimer, state.activeSession);
    // The movement on stage sets the rest duration, never interrupting a running countdown.
    const onStage = state.activeSession ? stageMovementId(state.workoutWheel, state.activeSession) : null;
    if (onStage !== null) {
      syncRestTimerToSession(state.restTimer, state.activeSession, { movementId: onStage });
    }
  }

  // Home's sheets and open widget belong to Home: leaving it closes them.
  if (state.tab !== "home") {
    Object.assign(state, { weekOpen: false, weekDraft: [], weekMessage: null, homeSheet: null, homeExpandedWidget: null });
  }

  let contentHtml = "";
  switch (state.tab) {
    case "onboarding":
      contentHtml = await renderOnboardingView(state);
      break;
    case "home":
      contentHtml = await renderHomeView(state);
      break;
    case "workout":
      contentHtml = await renderWorkoutView(state);
      break;
    case "history":
      contentHtml = await renderHistoryView(state);
      break;
    case "prs":
      contentHtml = await renderPrsView(state);
      break;
    case "injuries":
      // Injuries lives in Settings, so any older link lands there.
      state.tab = "settings";
      state.settingsSubmenu = "injuries";
      contentHtml = await renderSettingsView(state);
      break;
    case "parameters":
      // CL-48: Parameters moved into Settings → Training Parameters.
      state.tab = "settings";
      state.settingsSubmenu = "parameters";
      contentHtml = await renderSettingsView(state);
      break;
    case "settings":
      contentHtml = await renderSettingsView(state);
      break;
  }

  const showBottomNav = state.welcomeGatePassed && (state.onboardingCompleted || state.tab !== "onboarding");
  const current = (active: boolean) => (active ? ' aria-current="page"' : "");
  const bottomNav = showBottomNav
    ? `
      <nav class="bottom-nav glass" aria-label="Main navigation">
        <button class="nav-btn ${state.tab === "home" ? "active" : ""}" data-nav="home"${current(state.tab === "home")}>${icon("home")}<span>Home</span></button>
        <button class="nav-btn ${state.tab === "workout" ? "active" : ""}" data-nav="workout"${current(state.tab === "workout")}>${icon("dumbbell")}<span>Workout</span></button>
        <button class="nav-btn ${state.tab === "prs" ? "active" : ""}" data-nav="prs"${current(state.tab === "prs")}>${icon("trophy")}<span>PRs</span></button>
        <button class="nav-btn ${state.tab === "history" ? "active" : ""}" data-nav="history"${current(state.tab === "history")}>${icon("history")}<span>History</span></button>
        <button class="nav-btn ${state.tab === "settings" ? "active" : ""}" data-nav="settings"${current(state.tab === "settings")}>${icon("settings")}<span>Settings</span></button>
      </nav>
    `
    : "";

  const liveWorkout = state.tab === "workout" && state.activeSession !== null;

  // Phase 3.5: full app status lives in Settings; the header only marks a problem.
  const statusIssues = [
    state.online ? "" : "Offline",
    state.persistence.persisted ? "" : "Data not protected"
  ].filter(Boolean);
  const statusAlert =
    statusIssues.length > 0 && state.tab !== "onboarding"
      ? `<button class="status-alert" data-action="open-app-status" aria-label="${statusIssues.join(", ")}. Open app status"><span aria-hidden="true"></span></button>`
      : "";

  // Notification Center bell, top-right of the header on every tab. Home adds its own pending notices.
  const notificationBell = renderNotificationBell(state, statusAlert !== "");
  const notificationSheet = state.tab === "home" ? "" : renderNotificationSheet(state);

  root.innerHTML = `
    <div class="app-shell">
      <header class="topbar ${liveWorkout ? "topbar-workout" : ""}">
        <div class="brand">
          <h1 class="brand-lockup" aria-label="Fitness AI">
            <svg class="brand-kinetic" viewBox="4.755 4.5 23.389 23" aria-hidden="true" focusable="false" preserveAspectRatio="xMidYMid meet">
              <defs>
                <linearGradient id="kinetic-f-white" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffffff" /><stop offset="1" stop-color="#c6d4e8" /></linearGradient>
                <linearGradient id="kinetic-f-cyan" x1="0" y1="1" x2="1" y2="0"><stop offset="0" stop-color="#2aa8e0" /><stop offset="1" stop-color="#a8e9ff" /></linearGradient>
              </defs>
              <g transform="skewX(-12) translate(3.6 0)">
                <path d="M7 4.5H25.5L23.4 9H7Z" fill="url(#kinetic-f-white)" />
                <path d="M7 4.5H11.6V27.5H7Z" fill="url(#kinetic-f-white)" />
                <path d="M7 13.4H21L18.9 17.9H7Z" fill="url(#kinetic-f-cyan)" />
              </g>
            </svg>
            <span class="brand-fit" aria-hidden="true">ITNESS</span><span class="brand-ai" aria-hidden="true">AI</span>
          </h1>
          ${statusAlert}
          ${notificationBell}
        </div>
        ${state.tab === "onboarding" ? renderOnboardingProgress(state) : ""}
        ${liveWorkout ? renderRestTimerBar(state) : ""}
      </header>

      <main>${contentHtml}</main>
    </div>
    ${notificationSheet}
    ${bottomNav}
  `;

  syncPinnedOffsets(root);
  scrollReset ??= createScrollReset(browserScrollEnv(root));
  scrollReset(state);
  syncNotificationPreview(root, state);
  syncOverlaysAfterRender(root);
  wireEvents(root, state);
  wireHeightWheels(root);
  wireSplitSelector(root);
  wirePriorityBricks(root);
  wireMusclePicker(root);
  wireWorkoutMovementFocus(root, state);
  captureRenderSnapshot(root, state);
}

/** Updates the header rest timer in place, without a full render. */
function refreshRestTimerBar(root: HTMLDivElement, state: AppState): void {
  const bar = root.querySelector<HTMLElement>("[data-rest-timer]");
  if (!bar) return;
  const t = state.restTimer;
  const disp = bar.querySelector<HTMLElement>(".timer-display");
  if (disp) disp.textContent = formatRestTime(t.remainingSec);
  const label = bar.querySelector<HTMLElement>(".rest-timer-movement");
  const current = state.activeSession?.movements.find((m) => m.movement.id === t.movementId);
  if (label) label.textContent = current?.movement.movement_name ?? "Current set";
  bar
    .querySelector("[data-rest-ring]")
    ?.setAttribute("stroke-dashoffset", String(restRingOffset(t.remainingSec, t.totalSec)));
  const reset = bar.querySelector<HTMLElement>('[data-action="timer-reset"]');
  if (reset) reset.textContent = "Reset " + formatRestTime(t.prescribedSec);
  const toggle = bar.querySelector<HTMLElement>('[data-action="timer-toggle"]');
  if (toggle) toggle.textContent = t.running ? "Pause" : "Start";
}

/**
 * CL-25: focusing or tapping a movement card swaps the header rest timer to that movement's
 * prescribed rest (never interrupting a running countdown).
 */
function wireWorkoutMovementFocus(root: HTMLDivElement, state: AppState): void {
  if (state.tab !== "workout" || !state.activeSession) return;

  const focusMovement = (target: EventTarget | null) => {
    const card = (target as HTMLElement | null)?.closest<HTMLElement>("[data-movement-card]");
    if (!card || !state.activeSession) return;
    const id = Number(card.dataset.movementCard);
    if (id === state.restTimer.movementId) return;
    if (syncRestTimerToSession(state.restTimer, state.activeSession, { movementId: id })) {
      // Update the sticky timer in place: a full re-render here would replace the
      // tapped button between pointerdown and click and swallow the tap.
      refreshRestTimerBar(root, state);
    }
  };
  root.querySelectorAll<HTMLElement>("[data-movement-card]").forEach((card) => {
    card.addEventListener("focusin", (ev) => focusMovement(ev.target));
    card.addEventListener("pointerdown", (ev) => focusMovement(ev.target));
  });
}

/** The Hume form can open far from the control that opened it, so bring it into view. */
function revealHumeForm(root: HTMLDivElement): void {
  root.querySelector<HTMLElement>('[data-form="hume-entry"]')?.scrollIntoView({ block: "start", behavior: "smooth" });
}

function wireEvents(root: HTMLDivElement, state: AppState): void {
  // Navigation
  root.querySelectorAll<HTMLButtonElement>("[data-nav]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = btn.dataset.nav as ActiveTab;
      if (!state.welcomeGatePassed && target !== "onboarding") return;
      state.tab = target;
      // CL-48: tapping the Settings tab always opens the Settings root menu.
      if (target === "settings") state.settingsSubmenu = "menu";
      state.notificationsOpen = false;
      state.fallbackMenuOpen = false;
      // The render below resets the scroll on a new screen; this covers tapping the current tab.
      resetScroll(browserScrollEnv(root));
      void render(root, state);
    });
  });

  // CL-48: Settings submenus
  root.querySelectorAll<HTMLButtonElement>('[data-action="open-settings-submenu"]').forEach((btn) => {
    btn.addEventListener("click", () => {
      const sub = btn.dataset.submenu as AppState["settingsSubmenu"] | undefined;
      state.settingsSubmenu = sub ?? "menu";
      state.resetConfirmOpen = false;
      window.scrollTo(0, 0);
      void render(root, state);
    });
  });
  root.querySelector<HTMLButtonElement>('[data-action="open-app-status"]')?.addEventListener("click", () => {
    state.tab = "settings";
    state.settingsSubmenu = "data";
    void render(root, state).then(() => {
      root.querySelector<HTMLElement>("[data-app-status]")?.scrollIntoView({ block: "center" });
    });
  });
  root.querySelector<HTMLButtonElement>('[data-action="settings-back"]')?.addEventListener("click", () => {
    state.settingsSubmenu = "menu";
    state.resetConfirmOpen = false;
    window.scrollTo(0, 0);
    void render(root, state);
  });

  wireNotificationHandlers(root, state, render);

  root.querySelectorAll<HTMLButtonElement>('[data-action="apply-sw-update"]').forEach((btn) => {
    btn.addEventListener("click", () => state.waitingSwUpdate?.());
  });

  const ctx: HandlerContext = { root, state, render, refreshParameters, stopTimer, refreshRestTimerBar, revealHumeForm };
  wireOnboardingHandlers(ctx);
  wireHomeHandlers(ctx);
  wireWeekHandlers(ctx);
  wireWorkoutHandlers(ctx);
  wireHistoryHandlers(ctx);
  wireInjuriesHandlers(ctx);
  wireSettingsHandlers(ctx);
  wireHomeNoticeHandlers(ctx);
  wireSettingsIntegrationHandlers(ctx);
  wireHomePlanHandlers(ctx);
  wireScheduleHandlers(ctx);
  wireHomeTailHandlers(ctx);
  healthSyncCallbacks.get(state)?.();
}

void bootstrap();
