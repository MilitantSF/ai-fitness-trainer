import "./styles.css";
import { ensureDailySnapshot } from "./backup/backup.ts";
import { FitnessDb } from "./db/client.ts";
import { formatIsoWithOffset } from "./db/dates.ts";
import { pruneDebugLog } from "./debug-log/logger.ts";
import { upgradeStoredData } from "./db/upgrade.ts";
import { getInProgressWorkout, hasPendingWorkoutExport } from "./logging/logger.ts";
import { getSavedOnboardingStepNumber } from "./onboarding/service.ts";
import { getEffectiveParameters, seedParametersAndProfile } from "./parameters/engine.ts";
import { checkStoragePersistence, isIosSafari, isStandaloneMode, registerServiceWorker } from "./pwa/platform.ts";
import { renderHistoryView, renderPrsView } from "./ui/historyView.ts";
import { renderHomeView } from "./ui/homeView.ts";
import { renderInjuriesView } from "./ui/injuriesView.ts";
import { renderOnboardingProgress, renderOnboardingView } from "./ui/onboardingView.ts";
import { renderSettingsView } from "./ui/settingsView.ts";
import { handleOuraOAuthCallback, syncOuraData } from "./data/oura.ts";
import { formatRestTime, type ActiveTab, type AppState } from "./ui/state.ts";
import { wireHeightWheels, wireMusclePicker, wirePriorityBricks } from "./ui/profileInteractions.ts";
import { wireSplitSelector } from "./ui/profileForm.ts";
import { renderRestTimerBar, renderWorkoutView, restRingOffset } from "./ui/workoutView.ts";
import { createRestTimerState, syncRestTimerToSession } from "./ui/restTimer.ts";
import { noticeRow } from "./ui/components.ts";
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
import { createWorkoutAccordionState, resolveExpandedMovementId } from "./ui/workoutAccordion.ts";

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

  syncPinnedOffsets(root);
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

function handlerCtx(root: HTMLDivElement, state: AppState): HandlerContext {
  return { root, state, render, refreshParameters, stopTimer, refreshRestTimerBar, revealHumeForm };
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

  wireOnboardingHandlers(handlerCtx(root, state));
  wireHomeHandlers(handlerCtx(root, state));
  wireWeekHandlers(handlerCtx(root, state));
  wireWorkoutHandlers(handlerCtx(root, state));
  wireHistoryHandlers(handlerCtx(root, state));
  wireInjuriesHandlers(handlerCtx(root, state));
  wireSettingsHandlers(handlerCtx(root, state));
  wireHomeNoticeHandlers(handlerCtx(root, state));
  wireSettingsIntegrationHandlers(handlerCtx(root, state));
  wireHomePlanHandlers(handlerCtx(root, state));
  wireScheduleHandlers(handlerCtx(root, state));
  wireHomeTailHandlers(handlerCtx(root, state));

}

void bootstrap();
