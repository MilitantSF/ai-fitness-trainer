import type { HumeFatIndicator, HumeLeanIndicator, HumeSegment } from "../db/enums.ts";
import type { WheelState } from "./workoutWheel.ts";
import type { FitnessDb } from "../db/client.ts";
import type { FallbackSlot } from "../db/enums.ts";
import type { FullWorkoutSession } from "../logging/logger.ts";
import type { EffectiveParameter } from "../parameters/engine.ts";
import type { FallbackCandidate } from "../plans/types.ts";
import type { PersistenceResult, SwStatus } from "../pwa/platform.ts";

export type ActiveTab =
  | "onboarding"
  | "home"
  | "workout"
  | "history"
  | "prs"
  | "injuries"
  | "parameters"
  | "settings";

export interface UiNotice {
  type: "ok" | "error" | "warn";
  text: string;
}

/** A status message kept in the Notification Center until it is dismissed or the app closes. */
export interface AppNotification {
  id: number;
  level: "ok" | "warn" | "danger";
  text: string;
  read: boolean;
}

export interface NotificationPreview {
  id: number;
  level: AppNotification["level"];
  text: string;
  startedAt: number;
  until: number;
}

export interface RestTimerState {
  remainingSec: number;
  running: boolean;
  totalSec: number;
  intervalId: number | null;
  /** CL-25: workout log and movement the timer is currently pre-loaded for. */
  logId: number | null;
  movementId: number | null;
  /** CL-24: prescribed rest for the current movement (Reset returns to this). */
  prescribedSec: number;
  /** True while the timer counts a cool-down stretch hold instead of rest between sets. */
  hold?: boolean;
  /** Name shown on the timer for the card on stage. */
  stageLabel?: string | null;
}

export interface AppState {
  db: FitnessDb;
  tab: ActiveTab;
  online: boolean;
  standalone: boolean;
  iosSafari: boolean;
  persistence: PersistenceResult;
  welcomeGatePassed: boolean;
  firstRunExportDone: boolean;
  onboardingCompleted: boolean;
  onboardingStep: number;
  swStatus: SwStatus;
  waitingSwUpdate: (() => void) | null;
  pendingWorkoutExport: boolean;
  parametersVersion: number;
  parameters: EffectiveParameter[];
  selectedParamGroup: string;
  paramMessages: Record<string, { type: "ok" | "error"; text: string }>;
  activeSession: FullWorkoutSession | null;
  fallbackMenuOpen: boolean;
  fallbackSlot: FallbackSlot;
  fallbackCandidates: FallbackCandidate[];
  expandedHistoryLogId: number | null;
  /** CL-62: active PR Log category tab (no "All" tab by design). */
  prCategory?: import("../services/personalRecords.ts").PrCategory;
  /** CL-62: expanded PR Log row key, or null. */
  expandedPrKey?: string | null;
  showStopEarlyForm: boolean;
  restTimer: RestTimerState;
  /** Set by handlers. The next render moves it into `notifications` and previews it in the bell. */
  notice: UiNotice | null;
  notifications?: AppNotification[];
  notificationPreview?: NotificationPreview | null;
  pendingRestoreJson: string | null;
  pendingRestoreFilename: string | null;
  calibrationReturnToOnboarding: boolean;
  /** CL-04: Settings reset confirmation panel is open. */
  resetConfirmOpen: boolean;
  /** CL-13: unsaved Profile step values preserved across a validation error. */
  profileDraft: import("./profileForm.ts").ProfileDraft | null;
  profileError: string | null;
  /** CL-22: inline confirmation shown after tapping "Load Home Gym Preset". */
  equipmentPresetMessage: string | null;
  /** Which card of the live workout is on stage. */
  workoutWheel: WheelState;
  /** CL-48: active Settings submenu ("menu" = Settings root list). */
  settingsSubmenu: SettingsSubmenu;
  /** Phase 2: weekly Hume Pod prompt dismissed for current app open only. */
  humePromptDismissedThisOpen?: boolean;
  /** Phase 2: Hume Pod entry/edit drawer open state. */
  humeEditorOpen?: boolean;
  humeEditId?: number | null;
  /** Phase 2: Oura sync in-flight indicator. */
  ouraSyncing?: boolean;
  /** Phase 3: live Grok plan generation / test connection in-flight indicator. */
  grokBusy?: boolean;
  /** Phase 3: day override drawer open on Home. */
  dayOverrideFormOpen?: boolean;
  /** Phase 3.5: movement form opened from the exercise overflow menu. */
  movementForm?: { movementId: number; kind: "substitute" | "pain" } | null;
  /** Home sheet opened from the Before You Train row or the Latest Hume button. */
  homeSheet?: "hume" | "alerts" | null;
  /** The Home widget opened in place. The other one shrinks to a single line. */
  homeExpandedWidget?: HomeWidget | null;
  bodyTargetEditOpen?: boolean;
  bodyCompFlow?: BodyCompFlowState | null;
  /** Completed dates already drawn on Home, so a new check animates once. */
  seenDoneDates?: ReadonlySet<string>;
  /** The Home calendar card is open, showing the full week. */
  weekOpen?: boolean;
  /** Short note shown inside the week view after a move. */
  weekMessage?: string | null;
  /** Review Item 3: Notification Center sheet is open. */
  notificationsOpen?: boolean;
  /** Review Item 3: pending Home notice count from the last Home render (drives the header bell). */
  homeNoticeCount?: number;
  /** Phase 3.5: Add Injury form is open in Settings → Injuries. */
  injuryFormOpen?: boolean;
}

/** A Home widget that can open in place. */
export type HomeWidget = "strength" | "health" | "body";

export interface BodyCompFlowState {
  /** 0 = Lean Mass step (all 5 segments), 1 = Body Fat step (all 5 segments, optional totals, Complete). */
  step: 0 | 1;
  editId: number | null;
  lean: Record<HumeSegment, string>;
  leanIndicator: Record<HumeSegment, HumeLeanIndicator>;
  fat: Record<HumeSegment, string>;
  fatIndicator: Record<HumeSegment, HumeFatIndicator>;
  body_fat_pct: string;
  skeletal_muscle_mass: string;
  visceral_fat: string;
  bmr: string;
  weight_lb: string;
  error: string | null;
  /** Keeps the optional totals section open across re-renders. */
  optionalOpen?: boolean;
}

export type SettingsSubmenu = "menu" | "profile" | "equipment" | "injuries" | "parameters" | "integrations" | "data";

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** "2026-12-22" -> "Tue, Dec 22". */
export function formatFriendlyDate(iso: string): string {
  const date = new Date(iso.slice(0, 10) + "T12:00:00Z");
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
}

export function formatRestTime(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}
