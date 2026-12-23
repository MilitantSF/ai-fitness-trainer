import "./styles.css";
import {
  ensureDailySnapshot,
  exportBackupJson,
  restoreFromBackupJson,
  shareOrDownloadBackup
} from "./backup/backup.ts";
import { FitnessDb } from "./db/client.ts";
import type { LoggedSetRecord } from "./db/schema.ts";
import { toWholeRpe } from "./rpe.ts";
import { formatIsoWithOffset } from "./db/dates.ts";
import type {
  BodyArea,
  CoverageGroup,
  FallbackSlot,
  AdditionalGoalType,
  AestheticPreset,
  InjurySeverity,
  InjuryStatus,
  LoadBasis,
  SexValue,
  StopReason
} from "./db/enums.ts";
import { appendDebugLog, listDebugLogs, pruneDebugLog } from "./debug-log/logger.ts";
import { addInjury, rateInjury, updateInjuryStatus } from "./injuries/injuries.ts";
import { upgradeStoredData } from "./db/upgrade.ts";
import { getDayBoundaryStatus, rolloverTrainingDay } from "./logging/dayBoundary.ts";
import {
  addMovementToSession,
  clearPendingWorkoutExport,
  finishWorkoutSession,
  getInProgressWorkout,
  hasPendingWorkoutExport,
  loadWorkoutSession,
  toggleSessionCardioDone,
  toggleSessionWarmupDone,
  startWorkoutSession,
  syncSessionToCatalog,
  updateLoggedMovement,
  upsertLoggedSet
} from "./logging/logger.ts";
import {
  addTypedEquipment,
  completeOnboarding,
  getSavedOnboardingStepNumber,
  saveGoalStep,
  saveOnboardingStepNumber,
  saveProfileStep,
  saveSchedule,
  softRemoveEquipment
} from "./onboarding/service.ts";
import {
  getEffectiveParameters,
  ParameterValidationError,
  resetParameterToDefault,
  seedParametersAndProfile,
  updateParameter
} from "./parameters/engine.ts";
import { assembleFallbackMenu } from "./plans/fallback.ts";
import {
  buildCalibrationWorkout,
  syncCachedFixtureSkeletonsToProfile
} from "./plans/fixtures.ts";
import type { WorkoutPlanPayload } from "./plans/types.ts";
import {
  checkStoragePersistence,
  isIosSafari,
  isStandaloneMode,
  registerServiceWorker,
  requestStoragePersistence
} from "./pwa/platform.ts";
import {
  deleteSecret,
  getOrCreateEncryptionKey,
  getSecret,
  setSecret
} from "./secrets/store.ts";
import { resetAllAppData } from "./backup/reset.ts";
import { renderHistoryView, renderPrsView } from "./ui/historyView.ts";
import { renderHomeView } from "./ui/homeView.ts";
import { renderInjuriesView } from "./ui/injuriesView.ts";
import { renderOnboardingProgress, renderOnboardingView } from "./ui/onboardingView.ts";
import { renderSettingsView } from "./ui/settingsView.ts";
import { buildOuraAuthUrl, disconnectOura, handleOuraOAuthCallback, syncOuraData } from "./data/oura.ts";
import { importHealthAutoExportJson } from "./data/healthAutoExport.ts";
import { saveHumeEntry, updateHumeEntry } from "./data/hume.ts";
import { parseHumeFormData } from "./ui/humeView.ts";
import { toLocalIsoDate } from "./db/dates.ts";
import { loadIntegrationSettings, setAppSetting } from "./data/settingsStore.ts";
import { testXaiConnection } from "./grok/client.ts";
import {
  acknowledgeAdvisoryFlag,
  acknowledgeAllAdvisoryFlags,
  addUserDayOverride,
  cancelDayOverride,
  decideProposal,
  generateLiveDailyPlan
} from "./grok/planEngine.ts";
import { applyFixtureStretchingSession } from "./plans/stretching.ts";
import { formatRestTime, type ActiveTab, type AppState } from "./ui/state.ts";
import { pendingScheduleChange } from "./plans/schedule.ts";
import { combineHeightFeetInches, formatShortDate, parseLayout, type ProfileDraft } from "./ui/profileForm.ts";
import { wireHeightWheels, wireMusclePicker, wirePriorityBricks } from "./ui/profileInteractions.ts";
import { wireSplitSelector } from "./ui/profileForm.ts";
import { parsePriorityOrder } from "./onboarding/goals.ts";
import { renderRestTimerBar, renderWorkoutView, restRingOffset } from "./ui/workoutView.ts";
import {
  REST_ADJUST_STEP_SEC,
  adjustRestTimer,
  createRestTimerState,
  syncRestTimerToSession
} from "./ui/restTimer.ts";
import { noticeRow } from "./ui/components.ts";
import { icon } from "./ui/icons.ts";
import { installOverlayHandlers, syncOverlaysAfterRender } from "./ui/overlays.ts";
import { dismissLaunchSplash } from "./pwa/splash.ts";
import { loadEquipmentPreset } from "./equipment/homeGymPreset.ts";
import {
  createWorkoutAccordionState,
  expandAccordionMovement,
  resolveExpandedMovementId,
  toggleAccordionMovement
} from "./ui/workoutAccordion.ts";

async function bootstrap(): Promise<void> {
  const root = document.querySelector<HTMLDivElement>("#app");
  if (!root) return;
  installOverlayHandlers();

  const db = await FitnessDb.open();
  await seedParametersAndProfile(db);
  await pruneDebugLog(db);
  await ensureDailySnapshot(db);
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
  let initialTab: ActiveTab = "onboarding";
  if (activeSession) {
    initialTab = "workout";
  } else if (onboardingCompleted) {
    initialTab = "home";
  }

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
    inProgressRolloverConfirm: false,
    calibrationReturnToOnboarding: false,
    resetConfirmOpen: false,
    profileDraft: null,
    profileError: null,
    equipmentPresetMessage: null,
    workoutAccordion: createWorkoutAccordionState(),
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

  state.swStatus = await registerServiceWorker((applyUpdate) => {
    state.waitingSwUpdate = applyUpdate;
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
        state.notice = { type: "error", text: cb.error ?? "Oura OAuth callback failed." };
      }
    }
  }

  await render(root, state);
  // CL-02: fade out the launch splash once the first render is on screen.
  dismissLaunchSplash();
}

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

async function render(root: HTMLDivElement, state: AppState): Promise<void> {
  // Phase 3.5: slim one-line strips; the longer explanation opens on tap.
  const persistenceBanner = !state.persistence.persisted
    ? noticeRow({
        level: "warn",
        role: "alert",
        key: "persistence",
        title: "Your data is not yet protected",
        detail: "Install to Home Screen and export regular backups so iOS does not evict your data.",
        actions: '<button class="btn small" data-action="request-persist">Protect My Data</button>'
      })
    : "";

  const swBanner = state.waitingSwUpdate
    ? noticeRow({
        level: "ok",
        title: "An app update is ready",
        actions: '<button class="btn small primary" data-action="apply-sw-update">Activate</button>'
      })
    : "";

  const noticeBanner = state.notice
    ? noticeRow({
        level: state.notice.type === "error" ? "danger" : state.notice.type,
        role: state.notice.type === "error" ? "alert" : "status",
        title: state.notice.text,
        actions: `<button class="icon-btn" data-action="dismiss-notice" aria-label="Dismiss">${icon("close")}</button>`
      })
    : "";

  if (state.tab === "workout") {
    syncRestTimerToSession(state.restTimer, state.activeSession);
    // CL-23: the expanded accordion movement drives the pre-loaded rest duration
    // (never interrupting a running countdown).
    const expandedId = resolveExpandedMovementId(state.workoutAccordion, state.activeSession);
    if (state.activeSession && expandedId !== null) {
      syncRestTimerToSession(state.restTimer, state.activeSession, { movementId: expandedId });
    }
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
      contentHtml = await renderInjuriesView(state);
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
        <button class="nav-btn ${state.tab === "home" || state.tab === "workout" ? "active" : ""}" data-nav="${
          state.activeSession ? "workout" : "home"
        }"${current(state.tab === "home" || state.tab === "workout")}>${icon(state.activeSession ? "dumbbell" : "home")}<span>${state.activeSession ? "Workout" : "Home"}</span></button>
        <button class="nav-btn ${state.tab === "history" ? "active" : ""}" data-nav="history"${current(state.tab === "history")}>${icon("history")}<span>History</span></button>
        <button class="nav-btn ${state.tab === "prs" ? "active" : ""}" data-nav="prs"${current(state.tab === "prs")}>${icon("trophy")}<span>PRs</span></button>
        <button class="nav-btn ${state.tab === "injuries" ? "active" : ""}" data-nav="injuries"${current(state.tab === "injuries")}>${icon("bandage")}<span>Injuries</span></button>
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

  // Review Item 3: Home Notification Center bell, top-right of the header; hidden when nothing is pending.
  const noticeCount = state.tab === "home" ? (state.homeNoticeCount ?? 0) : 0;
  const notificationBell =
    noticeCount > 0
      ? `<button type="button" class="notif-bell glass ${statusAlert ? "has-status" : ""}" data-action="open-notifications" aria-haspopup="dialog" aria-expanded="${
          state.notificationsOpen ? "true" : "false"
        }" aria-label="Notifications, ${noticeCount} pending">${icon("bell")}<span class="notif-badge" aria-hidden="true">${noticeCount}</span></button>`
      : "";

  root.innerHTML = `
    <div class="app-shell">
      <header class="topbar ${liveWorkout ? "topbar-workout" : ""}">
        <div class="brand">
          <img class="brand-watermark" src="${import.meta.env.BASE_URL}icon-192.png" alt="" aria-hidden="true" />
          <h1>Fitness AI</h1>
          ${liveWorkout ? "" : '<span class="subtitle">Your personal trainer, right on your phone</span>'}
          ${liveWorkout ? `<button class="brand-home" data-nav="home">${icon("chevron")}<span>Home</span></button>` : ""}
          ${statusAlert}
          ${notificationBell}
        </div>
        ${state.tab === "onboarding" ? renderOnboardingProgress(state) : ""}
        ${liveWorkout ? renderRestTimerBar(state) : ""}
      </header>

      ${persistenceBanner}
      ${swBanner}
      ${noticeBanner}

      <main>${contentHtml}</main>
    </div>
    ${bottomNav}
  `;

  syncOverlaysAfterRender(root);
  wireEvents(root, state);
  wireHeightWheels(root);
  wireSplitSelector(root);
  wirePriorityBricks(root);
  wireMusclePicker(root);
  wireWorkoutMovementFocus(root, state);
}

/**
 * CL-25: when the user focuses, taps, or types inside a movement card, or scrolls a
 * card to the top of the viewport, swap the sticky rest timer to that movement's
 * prescribed rest (never interrupting a running countdown).
 */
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

let workoutScrollHandler: (() => void) | null = null;
function wireWorkoutMovementFocus(root: HTMLDivElement, state: AppState): void {
  if (workoutScrollHandler) {
    window.removeEventListener("scroll", workoutScrollHandler);
    workoutScrollHandler = null;
  }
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

  let scrollTimer: number | null = null;
  workoutScrollHandler = () => {
    if (scrollTimer !== null) window.clearTimeout(scrollTimer);
    scrollTimer = window.setTimeout(() => {
      if (state.tab !== "workout" || !state.activeSession || state.restTimer.running) return;
      const header = root.querySelector<HTMLElement>(".topbar");
      const line = (header?.getBoundingClientRect().bottom ?? 0) + 8;
      let best: HTMLElement | null = null;
      root.querySelectorAll<HTMLElement>("[data-movement-card]").forEach((card) => {
        const rect = card.getBoundingClientRect();
        if (rect.bottom > line && rect.top <= line + window.innerHeight * 0.5) {
          if (!best) best = card;
        }
      });
      if (best) focusMovement(best);
    }, 150);
  };
  // CL-23: scroll position no longer swaps the rest timer; the expanded movement does.
  void workoutScrollHandler;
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
      state.notice = null;
      void render(root, state);
    });
  });

  // CL-48: Settings submenus
  root.querySelectorAll<HTMLButtonElement>('[data-action="open-settings-submenu"]').forEach((btn) => {
    btn.addEventListener("click", () => {
      const sub = btn.dataset.submenu as AppState["settingsSubmenu"] | undefined;
      state.settingsSubmenu = sub ?? "menu";
      state.notice = null;
      state.resetConfirmOpen = false;
      window.scrollTo(0, 0);
      void render(root, state);
    });
  });
  root.querySelector<HTMLButtonElement>('[data-action="open-app-status"]')?.addEventListener("click", () => {
    state.tab = "settings";
    state.settingsSubmenu = "data";
    state.notice = null;
    void render(root, state).then(() => {
      root.querySelector<HTMLElement>("[data-app-status]")?.scrollIntoView({ block: "center" });
    });
  });
  root.querySelector<HTMLButtonElement>('[data-action="settings-back"]')?.addEventListener("click", () => {
    state.settingsSubmenu = "menu";
    state.notice = null;
    state.resetConfirmOpen = false;
    window.scrollTo(0, 0);
    void render(root, state);
  });

  root.querySelector<HTMLButtonElement>('[data-action="dismiss-notice"]')?.addEventListener("click", () => {
    state.notice = null;
    void render(root, state);
  });

  root.querySelector<HTMLButtonElement>('[data-action="apply-sw-update"]')?.addEventListener("click", () => {
    state.waitingSwUpdate?.();
  });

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
      preferred_split: String(fd.get("preferred_split") ?? ""),
      weekday_layout: String(fd.get("weekday_layout") ?? "")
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
        ...(draft.preferred_split ? { preferred_split: draft.preferred_split } : {}),
        weekday_layout: parseLayout(draft.weekday_layout)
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
    // A new key is untested until Test Connection passes.
    await setAppSetting(state.db, "xai_last_test_at", null);
      state.notice = { type: "ok", text: "Your xAI API key is saved securely on this phone." };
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
    state.notice = { type: "ok", text: "Onboarding complete. Today's workout is ready." };
    await render(root, state);
  });

  // Home actions
  root.querySelector<HTMLButtonElement>('[data-action="start-today-workout"]')?.addEventListener("click", async (ev) => {
    const planId = Number((ev.currentTarget as HTMLButtonElement).dataset.planId);
    const planRec = await state.db.get("workout_plans", planId);
    if (!planRec) return;
    state.activeSession = await startWorkoutSession(state.db, {
      plan_id: planId,
      date: planRec.date,
      kind: "prescribed",
      plan: planRec.plan_json as WorkoutPlanPayload
    });
    state.tab = "workout";
    await render(root, state);
  });

  root.querySelector<HTMLButtonElement>('[data-action="start-unplanned-workout"]')?.addEventListener("click", async () => {
    const dayStatus = await getDayBoundaryStatus(state.db);
    state.activeSession = await startWorkoutSession(state.db, {
      plan_id: null,
      date: dayStatus.currentTrainingDay,
      kind: "unplanned",
      plan: null
    });
    state.tab = "workout";
    await render(root, state);
  });

  root.querySelector<HTMLButtonElement>('[data-action="open-fallback-menu"]')?.addEventListener("click", async () => {
    const dayStatus = await getDayBoundaryStatus(state.db);
    state.fallbackCandidates = await assembleFallbackMenu(state.db, {
      day: dayStatus.currentTrainingDay,
      slot: state.fallbackSlot
    });
    state.fallbackMenuOpen = true;
    await render(root, state);
  });

  // Review Item 3: Notification Center open / close (close button, backdrop tap, Escape).
  root.querySelector<HTMLButtonElement>('[data-action="open-notifications"]')?.addEventListener("click", async () => {
    state.notificationsOpen = true;
    state.fallbackMenuOpen = false;
    state.dayOverrideFormOpen = false;
    await render(root, state);
  });

  root.querySelectorAll<HTMLElement>('[data-action="close-notifications"]').forEach((el) => {
    el.addEventListener("click", () => {
      state.notificationsOpen = false;
      void render(root, state).then(() => {
        root.querySelector<HTMLElement>('[data-action="open-notifications"]')?.focus({ preventScroll: true });
      });
    });
  });

  root.querySelectorAll<HTMLElement>('[data-action="close-fallback-menu"]').forEach((el) => {
    el.addEventListener("click", () => {
      state.fallbackMenuOpen = false;
      void render(root, state);
    });
  });

  root.querySelector<HTMLSelectElement>('[data-action="change-fallback-slot"]')?.addEventListener("change", async (ev) => {
    state.fallbackSlot = (ev.target as HTMLSelectElement).value as FallbackSlot;
    const dayStatus = await getDayBoundaryStatus(state.db);
    state.fallbackCandidates = await assembleFallbackMenu(state.db, {
      day: dayStatus.currentTrainingDay,
      slot: state.fallbackSlot
    });
    await render(root, state);
  });

  root.querySelectorAll<HTMLButtonElement>('[data-action="start-fallback"]').forEach((btn) => {
    btn.addEventListener("click", async () => {
      const candidate = state.fallbackCandidates.find((c) => c.id === btn.dataset.candidateId);
      if (!candidate) return;
      state.activeSession = await startWorkoutSession(state.db, {
        plan_id: null,
        date: candidate.plan.day,
        kind: "fallback",
        plan: candidate.plan
      });
      state.fallbackMenuOpen = false;
      state.tab = "workout";
      await render(root, state);
    });
  });

  root.querySelectorAll<HTMLButtonElement>('[data-action="rollover-day"]').forEach((btn) => {
    btn.addEventListener("click", async () => {
      const confirmed = btn.dataset.confirm === "1";
      try {
        const updated = await rolloverTrainingDay(state.db, { confirmWithInProgress: confirmed });
        state.inProgressRolloverConfirm = false;
        state.notice = { type: "ok", text: `Started new training day: ${updated.current_training_day}.` };
      } catch (err) {
        state.inProgressRolloverConfirm = true;
        state.notice = { type: "warn", text: err instanceof Error ? err.message : "Confirm rollover." };
      }
      await render(root, state);
    });
  });

  root.querySelector<HTMLButtonElement>('[data-action="export-pending-backup"]')?.addEventListener("click", async () => {
    try {
      const { json, filename } = await exportBackupJson(state.db, { recordSnapshot: true });
      const mode = await shareOrDownloadBackup(json, filename);
      await clearPendingWorkoutExport(state.db);
      state.pendingWorkoutExport = false;
      state.notice = { type: "ok", text: `Backup ${mode} (${filename}).` };
    } catch (err) {
      if (!(err instanceof DOMException && err.name === "AbortError")) {
        state.notice = { type: "error", text: err instanceof Error ? err.message : "Export failed." };
      }
    }
    await render(root, state);
  });

  // Live Workout Logging actions (§4.5)
  root.querySelector<HTMLButtonElement>('[data-action="timer-toggle"]')?.addEventListener("click", () => {
    if (state.restTimer.running) {
      stopTimer(state);
    } else {
      if (state.restTimer.remainingSec <= 0) {
        state.restTimer.remainingSec = state.restTimer.totalSec;
      }
      state.restTimer.running = true;
      state.restTimer.intervalId = window.setInterval(() => {
        state.restTimer.remainingSec = Math.max(0, state.restTimer.remainingSec - 1);
        if (state.restTimer.remainingSec === 0) {
          stopTimer(state);
        }
        refreshRestTimerBar(root, state);
      }, 1000);
    }
    void render(root, state);
  });

  root.querySelectorAll<HTMLButtonElement>('[data-action="timer-reset"]').forEach((btn) => {
    btn.addEventListener("click", () => {
      stopTimer(state);
      // CL-24: reset returns to the prescribed rest for the current movement.
      syncRestTimerToSession(state.restTimer, state.activeSession, { explicit: true });
      if (!state.activeSession) {
        state.restTimer.remainingSec = state.restTimer.totalSec;
      }
      void render(root, state);
    });
  });

  root.querySelectorAll<HTMLButtonElement>('[data-action="timer-adjust"]').forEach((btn) => {
    btn.addEventListener("click", () => {
      const delta = Number(btn.dataset.delta ?? REST_ADJUST_STEP_SEC);
      adjustRestTimer(state.restTimer, delta);
      void render(root, state);
    });
  });

  // CL-23: accordion headers. Expanding a movement collapses the previous one and
  // pre-loads its prescribed rest; tapping the open header collapses it.
  root.querySelectorAll<HTMLButtonElement>('[data-action="toggle-movement"]').forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (!state.activeSession) return;
      const movId = Number(btn.dataset.movId);
      const expandedId = toggleAccordionMovement(state.workoutAccordion, state.activeSession, movId);
      if (expandedId !== null) {
        syncRestTimerToSession(state.restTimer, state.activeSession, { movementId: expandedId });
      }
      await render(root, state);
      const header = root.querySelector<HTMLElement>("#movement-header-" + movId);
      header?.focus({ preventScroll: true });
    });
  });

  root.querySelectorAll<HTMLButtonElement>('[data-action="accordion-next"]').forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (!state.activeSession) return;
      const movId = Number(btn.dataset.movId);
      expandAccordionMovement(state.workoutAccordion, state.activeSession, movId);
      syncRestTimerToSession(state.restTimer, state.activeSession, { movementId: movId });
      await render(root, state);
      root
        .querySelector<HTMLElement>('[data-movement-card="' + movId + '"]')
        ?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    });
  });

  // CL-58: toggle the planned initial warm-up done or undone (logged_cardio kind "warmup", never counted as cardio).
  root.querySelector<HTMLButtonElement>('[data-action="complete-warmup"]')?.addEventListener("click", async () => {
    if (!state.activeSession?.log.id) return;
    await toggleSessionWarmupDone(state.db, state.activeSession.log.id);
    await render(root, state);
  });

  root.querySelector<HTMLButtonElement>('[data-action="complete-cardio"]')?.addEventListener("click", async () => {
    if (!state.activeSession?.log.id) return;
    await toggleSessionCardioDone(state.db, state.activeSession.log.id);
    await render(root, state);
  });

  // CL-61: RPE is a native <select>; picking a value fires "change" and saves it to
  // IndexedDB immediately (without marking the set done or re-rendering, so unsaved
  // load/reps edits in the same row are kept).
  root.querySelectorAll<HTMLSelectElement>("select[data-set-rpe]").forEach((sel) => {
    sel.addEventListener("change", async () => {
      if (!state.activeSession) return;
      const uuid = sel.dataset.setRpe!;
      let existingSet: LoggedSetRecord | undefined;
      for (const m of state.activeSession.movements) {
        existingSet = m.sets.find((s) => s.client_uuid === uuid);
        if (existingSet) break;
      }
      if (!existingSet) return;
      const picked = sel.value ? Number(sel.value) : null;
      await upsertLoggedSet(state.db, { ...existingSet, rpe: picked });
      existingSet.rpe = picked === null ? null : toWholeRpe(picked);
      if (existingSet.completed) await syncSessionToCatalog(state.db, state.activeSession.log.id!);
    });
  });

  root.querySelectorAll<HTMLButtonElement>('[data-action="save-set"]').forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (!state.activeSession) return;
      const uuid = btn.dataset.uuid!;
      const movId = Number(btn.dataset.movId);
      const movEntry = state.activeSession.movements.find((m) => m.movement.id === movId);
      const existingSet = movEntry?.sets.find((s) => s.client_uuid === uuid);
      if (!existingSet) return;

      const loadEl = root.querySelector<HTMLInputElement>(`[data-set-load="${uuid}"]`);
      const repsEl = root.querySelector<HTMLInputElement>(`[data-set-reps="${uuid}"]`);
      const rpeEl = root.querySelector<HTMLSelectElement>(`[data-set-rpe="${uuid}"]`);
      const painEl = root.querySelector<HTMLInputElement>(`[data-set-pain="${uuid}"]`);
      const painRatingEl = root.querySelector<HTMLInputElement>(`[data-set-pain-rating="${uuid}"]:checked`);

      const painChecked = painEl?.checked ?? false;
      const painRating = painRatingEl
        ? Number(painRatingEl.value)
        : painChecked
          ? existingSet.pain_rating ?? 5
          : null;

      await upsertLoggedSet(state.db, {
        ...existingSet,
        load: Number(loadEl?.value ?? existingSet.load),
        reps: Number(repsEl?.value ?? existingSet.reps),
        rpe: rpeEl?.value ? Number(rpeEl.value) : null,
        completed: true,
        pain_flag: painChecked,
        pain_rating: painRating
      });

      state.activeSession = await loadWorkoutSession(state.db, state.activeSession.log.id!);
      await render(root, state);
    });
  });

  // P21: edits to an already logged set need another tap on its check button, so say so.
  root.querySelectorAll<HTMLElement>(".set-row.set-done").forEach((row) => {
    row.addEventListener("input", (ev) => {
      if (!(ev.target as HTMLElement).matches("select[data-set-rpe]")) row.classList.add("needs-save");
    });
  });

  // P22: Substitute and Log Pain Area open their form in place, keeping unsaved set edits.
  root.querySelectorAll<HTMLButtonElement>('[data-action="open-movement-form"]').forEach((btn) => {
    btn.addEventListener("click", () => {
      const kind = btn.dataset.kind === "pain" ? "pain" : "substitute";
      state.movementForm = { movementId: Number(btn.dataset.movId), kind };
      const card = btn.closest<HTMLElement>("[data-movement-card]");
      card?.querySelectorAll<HTMLFormElement>(".mov-form").forEach((form) => {
        form.hidden = form.dataset.form !== (kind === "pain" ? "mov-pain" : "substitute-mov");
        if (!form.hidden) form.querySelector<HTMLElement>("input, select")?.focus();
      });
    });
  });
  root.querySelectorAll<HTMLButtonElement>('[data-action="close-movement-form"]').forEach((btn) => {
    btn.addEventListener("click", () => {
      state.movementForm = null;
      const form = btn.closest<HTMLFormElement>(".mov-form");
      if (form) form.hidden = true;
    });
  });

  root.querySelectorAll<HTMLButtonElement>('[data-action="toggle-too-easy"]').forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (!state.activeSession) return;
      const movId = Number(btn.dataset.movId);
      const cur = state.activeSession.movements.find((m) => m.movement.id === movId)?.movement;
      if (!cur) return;
      await updateLoggedMovement(state.db, movId, { too_easy: !cur.too_easy });
      state.activeSession = await loadWorkoutSession(state.db, state.activeSession.log.id!);
      // CL-23: logging or editing inside a movement keeps it expanded.
      expandAccordionMovement(state.workoutAccordion, state.activeSession, movId);
      await render(root, state);
    });
  });

  root.querySelectorAll<HTMLButtonElement>('[data-action="toggle-skip"]').forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (!state.activeSession) return;
      const movId = Number(btn.dataset.movId);
      const cur = state.activeSession.movements.find((m) => m.movement.id === movId)?.movement;
      if (!cur) return;
      await updateLoggedMovement(state.db, movId, { skipped: !cur.skipped });
      state.activeSession = await loadWorkoutSession(state.db, state.activeSession.log.id!);
      // CL-23: logging or editing inside a movement keeps it expanded.
      expandAccordionMovement(state.workoutAccordion, state.activeSession, movId);
      await render(root, state);
    });
  });

  root.querySelectorAll<HTMLFormElement>('[data-form="substitute-mov"]').forEach((form) => {
    form.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      if (!state.activeSession) return;
      const movId = Number(form.dataset.movId);
      const fd = new FormData(form);
      const subName = String(fd.get("substitute_name") ?? "").trim();
      if (!subName) return;
      await updateLoggedMovement(state.db, movId, { substitute_name: subName });
      state.movementForm = null;
      state.activeSession = await loadWorkoutSession(state.db, state.activeSession.log.id!);
      // CL-23: logging or editing inside a movement keeps it expanded.
      expandAccordionMovement(state.workoutAccordion, state.activeSession, movId);
      await render(root, state);
    });
  });

  root.querySelectorAll<HTMLFormElement>('[data-form="mov-pain"]').forEach((form) => {
    form.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      if (!state.activeSession) return;
      const movId = Number(form.dataset.movId);
      const fd = new FormData(form);
      const area = String(fd.get("pain_flag_area") ?? "").trim() || null;
      const ratingRaw = String(fd.get("pain_rating") ?? "").trim();
      const rating = ratingRaw ? Number(ratingRaw) : null;
      await updateLoggedMovement(state.db, movId, {
        pain_flag_area: area,
        pain_rating: rating,
        explicitClearPain: rating !== null && rating >= 9
      });
      state.movementForm = null;
      state.activeSession = await loadWorkoutSession(state.db, state.activeSession.log.id!);
      // CL-23: logging or editing inside a movement keeps it expanded.
      expandAccordionMovement(state.workoutAccordion, state.activeSession, movId);
      await render(root, state);
    });
  });

  root.querySelector<HTMLFormElement>('[data-form="add-session-movement"]')?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    if (!state.activeSession) return;
    const fd = new FormData(ev.currentTarget as HTMLFormElement);
    await addMovementToSession(state.db, state.activeSession.log.id!, {
      movement_name: String(fd.get("movement_name") ?? ""),
      load_basis: String(fd.get("load_basis") ?? "bodyweight") as LoadBasis,
      sets_count: Number(fd.get("sets_count") ?? 3),
      load: Number(fd.get("load") ?? 0),
      reps: Number(fd.get("reps") ?? 10)
    });
    state.activeSession = await loadWorkoutSession(state.db, state.activeSession.log.id!);
    // CL-23: expand the newly added movement.
    const addedMov = state.activeSession.movements[state.activeSession.movements.length - 1];
    if (addedMov?.movement.id !== undefined) {
      expandAccordionMovement(state.workoutAccordion, state.activeSession, addedMov.movement.id);
    }
    await render(root, state);
  });

  root.querySelector<HTMLButtonElement>('[data-action="open-stop-early"]')?.addEventListener("click", () => {
    state.showStopEarlyForm = true;
    void render(root, state);
  });
  root.querySelector<HTMLButtonElement>('[data-action="cancel-stop-early"]')?.addEventListener("click", () => {
    state.showStopEarlyForm = false;
    void render(root, state);
  });

  root.querySelector<HTMLFormElement>('[data-form="finish-workout"]')?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    if (!state.activeSession) return;
    stopTimer(state);
    const form = ev.currentTarget as HTMLFormElement;
    const fd = new FormData(form);
    const rpeRaw = String(fd.get("session_rpe") ?? "").trim();
    const stopReasonRaw = String(fd.get("stop_reason") ?? "").trim();
    const notesRaw = String(fd.get("notes") ?? "").trim();

    await finishWorkoutSession(state.db, state.activeSession.log.id!, {
      session_rpe: rpeRaw ? Number(rpeRaw) : null,
      stop_reason: stopReasonRaw ? (stopReasonRaw as StopReason) : null,
      notes: notesRaw || null
    });

    state.activeSession = null;
    state.showStopEarlyForm = false;
    state.pendingWorkoutExport = true;

    if (state.calibrationReturnToOnboarding) {
      state.calibrationReturnToOnboarding = false;
      state.onboardingStep = 8;
      await saveOnboardingStepNumber(state.db, 8);
      state.tab = "onboarding";
      state.notice = { type: "ok", text: "Calibration saved. Your starting weights are ready!" };
    } else {
      state.tab = "home";
      state.notice = { type: "ok", text: "Workout saved and your progress updated." };
    }
    await render(root, state);
  });

  // CL-62: PR category tabs and PR row expansion on the PRs tab.
  root.querySelectorAll<HTMLButtonElement>('[data-action="pr-category"]').forEach((btn) => {
    btn.addEventListener("click", () => {
      const cat = btn.dataset.category;
      if (cat === "upper" || cat === "lower" || cat === "core" || cat === "cardio") {
        state.prCategory = cat;
        state.expandedPrKey = null;
      }
      void render(root, state);
    });
  });

  root.querySelectorAll<HTMLButtonElement>('[data-action="toggle-pr"]').forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.dataset.key ?? null;
      state.expandedPrKey = state.expandedPrKey === key ? null : key;
      void render(root, state);
    });
  });

  // History actions (§4.9)
  root.querySelectorAll<HTMLButtonElement>('[data-action="toggle-history"]').forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = Number(btn.dataset.id);
      state.expandedHistoryLogId = state.expandedHistoryLogId === id ? null : id;
      void render(root, state);
    });
  });

  root.querySelectorAll<HTMLFormElement>('[data-form="history-edit-set"]').forEach((form) => {
    form.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const logId = Number(form.dataset.logId);
      const uuid = form.dataset.uuid!;
      const existing = (await state.db.getByIndex("logged_sets", "client_uuid", uuid))[0];
      if (!existing) return;

      const fd = new FormData(form);
      await upsertLoggedSet(state.db, {
        ...existing,
        load: Number(fd.get("load")),
        reps: Number(fd.get("reps")),
        rpe: fd.get("rpe") ? Number(fd.get("rpe")) : null,
        completed: true
      });
      await syncSessionToCatalog(state.db, logId);
      state.notice = { type: "ok", text: "Set updated and your history refreshed." };
      await render(root, state);
    });
  });

  // Injury actions (§4.4, §4.6)
  root.querySelectorAll<HTMLButtonElement>('[data-action="rate-injury"]').forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = Number(btn.dataset.id);
      const score = Number(btn.dataset.score);
      const ctx = (btn.dataset.ctx === "set" ? "set" : "pre_workout") as "set" | "pre_workout";
      const res = await rateInjury(state.db, id, score, ctx);
      state.notice = res.autoCleared
        ? { type: "ok", text: `Rated ${score}/10 — injury flag cleared automatically (history retained).` }
        : { type: "ok", text: `Recorded ${score}/10 rating.` };
      await render(root, state);
    });
  });

  root.querySelectorAll<HTMLSelectElement>('[data-action="change-injury-status"]').forEach((sel) => {
    sel.addEventListener("change", async () => {
      await updateInjuryStatus(state.db, Number(sel.dataset.id), sel.value as InjuryStatus);
      await render(root, state);
    });
  });

  root.querySelector<HTMLButtonElement>('[data-action="open-injury-form"]')?.addEventListener("click", () => {
    state.injuryFormOpen = true;
    void render(root, state).then(() => {
      root.querySelector<HTMLElement>('[data-form="add-manual-injury"] select')?.focus();
    });
  });
  root.querySelector<HTMLButtonElement>('[data-action="close-injury-form"]')?.addEventListener("click", () => {
    state.injuryFormOpen = false;
    void render(root, state);
  });

  root.querySelector<HTMLFormElement>('[data-form="add-manual-injury"]')?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const fd = new FormData(ev.currentTarget as HTMLFormElement);
    const restrictions = String(fd.get("restrictions") ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    await addInjury(state.db, {
      body_area: String(fd.get("body_area")) as BodyArea,
      severity: String(fd.get("severity")) as InjurySeverity,
      source: "manual",
      description: String(fd.get("description") ?? ""),
      restrictions
    });
    state.injuryFormOpen = false;
    state.notice = { type: "ok", text: "Injury added." };
    await render(root, state);
  });

  root.querySelectorAll<HTMLButtonElement>('[data-action="accept-pain-injury"]').forEach((btn) => {
    btn.addEventListener("click", async () => {
      await addInjury(state.db, {
        body_area: btn.dataset.area as BodyArea,
        severity: "mild",
        source: "pain_flag",
        description: "Added from repeated pain reports"
      });
      state.notice = { type: "ok", text: "Injury added from your pain reports." };
      await render(root, state);
    });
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
    if (!keyVal) return;
    await setSecret(state.db, "xai_api_key", keyVal);
    // A new key is untested until Test Connection passes.
    await setAppSetting(state.db, "xai_last_test_at", null);
    state.notice = { type: "ok", text: "Your xAI API key is saved securely on this phone." };
    await render(root, state);
  });

  root.querySelector<HTMLButtonElement>('[data-action="delete-xai-key"]')?.addEventListener("click", async () => {
    await deleteSecret(state.db, "xai_api_key");
    await setAppSetting(state.db, "xai_last_test_at", null);
    state.notice = { type: "ok", text: "xAI API key removed from device." };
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

  root.querySelector<HTMLButtonElement>('[data-action="selftest-crypto"]')?.addEventListener("click", async () => {
    try {
      const key = await getOrCreateEncryptionKey(state.db);
      const nonExtractable = key.extractable === false;
      const hadKey = (await getSecret(state.db, "xai_api_key")) !== null;
      let roundTripOk = true;
      if (!hadKey) {
        const probe = "probe-" + crypto.randomUUID();
        await setSecret(state.db, "xai_api_key", probe);
        const readBack = await getSecret(state.db, "xai_api_key");
        roundTripOk = readBack?.value === probe;
        await deleteSecret(state.db, "xai_api_key");
      }
      state.notice = {
        type: nonExtractable && roundTripOk ? "ok" : "error",
        text: nonExtractable && roundTripOk ? "Key security check passed. Your private keys are protected." : "Key security check found a problem. Your private keys may not be fully protected."
      };
    } catch (err) {
      state.notice = { type: "error", text: err instanceof Error ? err.message : "Key security check failed." };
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
        inProgressRolloverConfirm: false,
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
    workoutAccordion: createWorkoutAccordionState(),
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

  root.querySelector<HTMLButtonElement>('[data-action="selftest-log"]')?.addEventListener("click", async () => {
    await appendDebugLog(state.db, {
      service: "self-test",
      endpoint: "/phase1/redaction-check",
      http_status: 200,
      latency_ms: 1,
      zdr_header: "true",
      raw_response: '{"note":"Authorization: Bearer synthetic-token-123456789"}'
    });
    state.notice = { type: "ok", text: "Wrote redacted test entry to 30-day debug log." };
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
        state.notice = { type: "error", text: err instanceof Error ? err.message : "Could not start Oura OAuth." };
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

  // Phase 2: Missing-data banner shortcut to Settings -> Integrations
  root.querySelectorAll<HTMLButtonElement>('[data-action="open-integrations-from-home"]').forEach((btn) => {
    btn.addEventListener("click", () => {
      state.tab = "settings";
      state.settingsSubmenu = "integrations";
      state.notice = null;
      window.scrollTo(0, 0);
      void render(root, state);
    });
  });

  // Phase 2: Weekly Hume Pod prompt & entry form
  root.querySelectorAll<HTMLButtonElement>('[data-action="open-hume-editor"]').forEach((btn) => {
    btn.addEventListener("click", () => {
      state.humeEditorOpen = true;
      state.humeEditId = null;
      void render(root, state).then(() => revealHumeForm(root));
    });
  });

  root.querySelectorAll<HTMLButtonElement>('[data-action="edit-hume-entry"]').forEach((btn) => {
    btn.addEventListener("click", () => {
      state.humeEditorOpen = true;
      state.humeEditId = Number(btn.dataset.id);
      void render(root, state).then(() => revealHumeForm(root));
    });
  });

  root.querySelectorAll<HTMLButtonElement>('[data-action="close-hume-editor"]').forEach((btn) => {
    btn.addEventListener("click", () => {
      state.humeEditorOpen = false;
      state.humeEditId = null;
      void render(root, state);
    });
  });

  root.querySelector<HTMLButtonElement>('[data-action="dismiss-hume-prompt"]')?.addEventListener("click", () => {
    state.humePromptDismissedThisOpen = true;
    void render(root, state);
  });

  root.querySelector<HTMLFormElement>('[data-form="hume-entry"]')?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const form = ev.currentTarget as HTMLFormElement;
    const editIdRaw = form.dataset.editId;
    try {
      const parsed = parseHumeFormData(new FormData(form));
      if (editIdRaw) {
        await updateHumeEntry(state.db, Number(editIdRaw), parsed);
        state.notice = { type: "ok", text: "Hume Pod entry updated." };
      } else {
        const saved = await saveHumeEntry(state.db, parsed);
        state.notice = {
          type: "ok",
          text: saved.entry.is_partial
            ? "Hume Pod entry saved (5 main metrics)."
            : "Hume Pod entry saved (5 main metrics + 5 segments)."
        };
      }
      state.humeEditorOpen = false;
      state.humeEditId = null;
    } catch (err) {
      state.notice = { type: "error", text: err instanceof Error ? err.message : "Could not save Hume entry." };
    }
    await render(root, state);
  });

  // Phase 3: Test xAI Connection (one-tap switch from fixture -> live mode)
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

  // Phase 3: Manual toggle between Live AI and Fixture Mode
  root.querySelector<HTMLButtonElement>('[data-action="toggle-app-mode"]')?.addEventListener("click", async (ev) => {
    const next = (ev.currentTarget as HTMLButtonElement).dataset.nextMode === "live" ? "live" : "fixture";
    await setAppSetting(state.db, "app_mode", next);
    state.notice = {
      type: "ok",
      text: next === "live" ? "Switched to Live AI mode." : "Switched to Fixture mode."
    };
    await render(root, state);
  });

  // Phase 3: Dismiss ZDR warning banner
  root.querySelector<HTMLButtonElement>('[data-action="dismiss-zdr-warning"]')?.addEventListener("click", async () => {
    await setAppSetting(state.db, "zdr_warning_dismissed", true);
    await render(root, state);
  });

  // Phase 3: Generate / Retry Live Grok daily plan
  root.querySelectorAll<HTMLButtonElement>('[data-action="generate-live-plan"]').forEach((btn) => {
    btn.addEventListener("click", async () => {
      state.grokBusy = true;
      await render(root, state);
      try {
        const dayStatus = await getDayBoundaryStatus(state.db);
        const res = await generateLiveDailyPlan(state.db, dayStatus.currentTrainingDay, { forceRetry: true });
        state.notice = res.usedFallback
          ? { type: "warn", text: res.fallbackReason ?? "Live Grok unavailable; fallback served." }
          : {
              type: "ok",
              text:
                res.advisoryFlagsCount > 0
                  ? `Live AI plan ready (${res.advisoryFlagsCount} advisory heads-up flag${res.advisoryFlagsCount === 1 ? "" : "s"}).`
                  : "Live AI workout plan generated and validated."
            };
      } catch (err) {
        state.notice = { type: "error", text: err instanceof Error ? err.message : "Failed to generate live plan." };
      } finally {
        state.grokBusy = false;
      }
      await render(root, state);
    });
  });

  // CL-51: optional on-demand stretching / mobility session on a rest day
  root.querySelector<HTMLButtonElement>('[data-action="generate-stretching-session"]')?.addEventListener("click", async () => {
    state.grokBusy = true;
    await render(root, state);
    try {
      const dayStatus = await getDayBoundaryStatus(state.db);
      const integrations = await loadIntegrationSettings(state.db);
      if (integrations.app_mode === "live") {
        const res = await generateLiveDailyPlan(state.db, dayStatus.currentTrainingDay, {
          targetOverride: "stretching"
        });
        state.notice = res.usedFallback
          ? {
              type: "warn",
              text: res.fallbackReason ?? "Live Grok stretching session unavailable; a local stretching session was loaded."
            }
          : { type: "ok", text: "Stretching and mobility session ready. It won't count as a training day." };
      } else {
        await applyFixtureStretchingSession(state.db, dayStatus.currentTrainingDay);
        state.notice = { type: "ok", text: "Bodyweight stretching and mobility session ready. It won't count as a training day." };
      }
    } catch (err) {
      state.notice = { type: "error", text: err instanceof Error ? err.message : "Failed to generate stretching session." };
    } finally {
      state.grokBusy = false;
    }
    await render(root, state);
  });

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

  // CL-53: Acknowledge all Heads Up flags
  root.querySelector<HTMLButtonElement>('[data-action="ack-all-advisory-flags"]')?.addEventListener("click", async () => {
    await acknowledgeAllAdvisoryFlags(state.db);
    await render(root, state);
  });

  // Phase 3: Acknowledge advisory flag
  root.querySelectorAll<HTMLButtonElement>('[data-action="ack-advisory-flag"]').forEach((btn) => {
    btn.addEventListener("click", async () => {
      const ids = String(btn.dataset.ids ?? btn.dataset.id ?? "")
        .split(",")
        .map((x) => Number(x))
        .filter((x) => Number.isFinite(x));
      for (const id of ids) {
        await acknowledgeAdvisoryFlag(state.db, id);
      }
      await render(root, state);
    });
  });

  // Phase 3: Approve / Decline day-count proposal
  root.querySelectorAll<HTMLButtonElement>('[data-action="decide-proposal"]').forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = Number(btn.dataset.id);
      const decision = btn.dataset.decision === "approved" ? "approved" : "declined";
      if (Number.isFinite(id)) {
        await decideProposal(state.db, id, decision);
        const saved = await state.db.get("plan_proposals", id);
        await syncCachedFixtureSkeletonsToProfile(state.db);
        state.notice = {
          type: "ok",
          text: decision === "approved" ? `Proposal approved. It ${saved?.applied_at ? "is active now" : `starts ${saved?.effective_start_date ?? "on its start date"}`}.` : "Proposal declined and logged."
        };
      }
      await render(root, state);
    });
  });

  // Phase 3: User day overrides
  root.querySelector<HTMLButtonElement>('[data-action="open-day-override"]')?.addEventListener("click", () => {
    state.dayOverrideFormOpen = true;
    void render(root, state);
  });
  root.querySelectorAll<HTMLButtonElement>('[data-action="close-day-override"]').forEach((btn) => {
    btn.addEventListener("click", () => {
      state.dayOverrideFormOpen = false;
      void render(root, state);
    });
  });
  root.querySelector<HTMLFormElement>('[data-form="add-day-override"]')?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const fd = new FormData(ev.currentTarget as HTMLFormElement);
    const kind = String(fd.get("kind")) === "remove_day" ? "remove_day" : "extra_day";
    const date = String(fd.get("date") ?? "").trim();
    const note = String(fd.get("note") ?? "").trim() || null;
    if (date) {
      await addUserDayOverride(state.db, { kind, date, note });
      state.notice = { type: "ok", text: kind === "extra_day" ? `Extra training day added for ${date}.` : `${date} is now a rest day.` };
      state.dayOverrideFormOpen = false;
    }
    await render(root, state);
  });
  root.querySelectorAll<HTMLButtonElement>('[data-action="cancel-day-override"]').forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = Number(btn.dataset.id);
      if (Number.isFinite(id)) {
        await cancelDayOverride(state.db, id);
      }
      await render(root, state);
    });
  });
}

void bootstrap();
