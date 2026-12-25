import { bottomSheet, noticeRow, type NoticeOptions } from "./components.ts";
import { icon } from "./icons.ts";
import { escapeHtml, type AppNotification, type AppState } from "./state.ts";

/**
 * The header bell and its sheet. Every short status message (state.notice) lands here instead of in
 * a bar above the page: the bell opens into a one-line preview, then closes back to its badge.
 */
export const PREVIEW_MS = 10_000;
const MAX_MESSAGES = 20;
const MAX_PILL_WIDTH = 320;
/** Text inset on the left, and the round icon on the right. */
const PILL_CHROME = 14 + 46;
const MARQUEE_DELAY_MS = 1300;

/** Moves a message set by a handler into the list and starts its preview. */
export function ingestNotice(state: AppState, now: number = Date.now()): void {
  const notice = state.notice;
  if (!notice) return;
  state.notice = null;
  const level: AppNotification["level"] = notice.type === "error" ? "danger" : notice.type;
  const list = state.notifications ?? [];
  const id = Math.max(0, ...list.map((n) => n.id), state.notificationPreview?.id ?? 0) + 1;
  const read = Boolean(state.notificationsOpen);
  // A repeated message replaces its older copy, so retries do not pile up.
  const rest = list.filter((n) => n.text !== notice.text || n.level !== level);
  state.notifications = [{ id, level, text: notice.text, read }, ...rest].slice(0, MAX_MESSAGES);
  // With the sheet open the new row is already on screen.
  if (!read) startPreview(state, notice.text, level, now, id);
}

export function startPreview(
  state: AppState,
  text: string,
  level: AppNotification["level"],
  now: number = Date.now(),
  id: number = (state.notificationPreview?.id ?? 0) + 1
): void {
  state.notificationPreview = { id, text, level, startedAt: now, until: now + PREVIEW_MS };
}

export function markNotificationsRead(state: AppState): void {
  state.notifications = (state.notifications ?? []).map((n) => ({ ...n, read: true }));
  state.notificationPreview = null;
}

/** App-wide items that wait for an action, shown on every tab. */
export function systemNotices(state: AppState): NoticeOptions[] {
  const rows: NoticeOptions[] = [];
  if (state.waitingSwUpdate) {
    rows.push({
      level: "ok",
      title: "An app update is ready",
      actions: '<button class="btn small primary" data-action="apply-sw-update">Activate</button>'
    });
  }
  if (!state.persistence.persisted) {
    rows.push({
      level: "warn",
      key: "persistence",
      title: "Your data is not yet protected",
      detail: "Install to Home Screen and export regular backups so iOS does not evict your data.",
      actions: '<button class="btn small" data-action="request-persist">Protect My Data</button>'
    });
  }
  return rows;
}

export function notificationCounts(state: AppState): { rows: number; badge: number } {
  const messages = state.notifications ?? [];
  const pending = systemNotices(state).length + (state.tab === "home" ? (state.homeNoticeCount ?? 0) : 0);
  return { rows: pending + messages.length, badge: pending + messages.filter((n) => !n.read).length };
}

/** The sheet: messages first, newest on top, then everything waiting for an action. */
export function renderNotificationSheet(state: AppState, pageNotices: NoticeOptions[] = []): string {
  const messages = state.notifications ?? [];
  const pending = [...systemNotices(state), ...pageNotices];
  const total = messages.length + pending.length;
  if (total === 0) state.notificationsOpen = false;
  if (!state.notificationsOpen) return "";
  const rows = messages.map((n) =>
    noticeRow({
      level: n.level,
      title: n.text,
      actions: `<button type="button" class="icon-btn" data-action="dismiss-notification" data-id="${n.id}" aria-label="Dismiss">${icon("close")}</button>`
    })
  );
  return bottomSheet({
    id: "notifications",
    title: `Notifications (${total})`,
    closeAction: "close-notifications",
    body: `<div class="notification-list" data-notifications>${[...rows, ...pending.map(noticeRow)].join("")}</div>${
      messages.length > 1
        ? '<button type="button" class="btn small notification-clear" data-action="clear-notifications">Clear Messages</button>'
        : ""
    }`
  });
}

const bellLabel = (noticeCount: number) => `Notifications, ${noticeCount} pending`;

/** Header bell. Hidden when the sheet would be empty. */
export function renderNotificationBell(state: AppState, hasStatus: boolean): string {
  const { rows, badge: noticeCount } = notificationCounts(state);
  if (rows === 0) return "";
  const preview = state.notificationPreview;
  const label = (preview ? preview.text + ". " : "") + bellLabel(noticeCount);
  return `<button type="button" class="notif-bell glass ${hasStatus ? "has-status" : ""}" data-action="open-notifications" data-count="${noticeCount}"${
    preview ? ` data-level="${preview.level}"` : ""
  } aria-haspopup="dialog" aria-expanded="${state.notificationsOpen ? "true" : "false"}" aria-label="${escapeHtml(label)}">
    <span class="notif-preview" aria-hidden="true"><span class="notif-text">${escapeHtml(preview?.text ?? "")}</span></span>
    ${icon("bell")}${noticeCount > 0 ? `<span class="notif-badge" aria-hidden="true">${noticeCount}</span>` : ""}
  </button>`;
}

export interface PillLayout {
  width: number;
  /** How far the centered title slides so the pill never covers it. */
  titleShift: number;
}

/** All values are viewport x positions, except the widths. The pill grows left from `bellRight`. */
export function pillLayout(input: {
  brandLeft: number;
  titleLeft: number;
  titleWidth: number;
  bellRight: number;
  textWidth: number;
  /** Right edge of a control on the left of the header. The title hides instead of sliding then. */
  leftControlRight: number | null;
}): PillLayout {
  const want = Math.min(MAX_PILL_WIDTH, input.textWidth + PILL_CHROME);
  if (input.leftControlRight !== null) {
    return { width: Math.floor(Math.max(44, Math.min(want, input.bellRight - input.leftControlRight - 10))), titleShift: 0 };
  }
  const gap = 12;
  const beside = input.bellRight - (input.titleLeft + input.titleWidth) - gap;
  if (beside >= want) return { width: Math.ceil(want), titleShift: 0 };
  const room = input.bellRight - (input.brandLeft + input.titleWidth) - gap;
  return { width: Math.floor(Math.max(44, Math.min(want, room))), titleShift: Math.round(input.brandLeft - input.titleLeft) };
}

/** One slow pass over the hidden part of the text, or null when it all fits. */
export function marqueePlan(textWidth: number, viewWidth: number): { distance: number; durationMs: number } | null {
  const distance = Math.ceil(textWidth - viewWidth);
  if (distance <= 1) return null;
  // Slow enough to read, but quick enough to reach the end before the pill closes.
  const speed = Math.min(64, Math.max(26, distance / ((PREVIEW_MS - MARQUEE_DELAY_MS - 1200) / 1000)));
  return { distance, durationMs: Math.round((distance / speed) * 1000) };
}

let collapseTimer: number | undefined;
/** The preview already open on screen, so a re-render does not replay its animation. */
let openPreviewId: number | null = null;
let announcedId: number | null = null;

/** Kept outside #app: a live region has to outlast renders for screen readers to announce it. */
function announce(text: string, urgent: boolean): void {
  const id = urgent ? "notif-live-alert" : "notif-live";
  let el = document.getElementById(id);
  if (!el) {
    el = document.createElement("div");
    el.id = id;
    el.className = "sr-live";
    el.setAttribute("role", urgent ? "alert" : "status");
    document.body.append(el);
  }
  el.textContent = text;
}

/** Runs after each render: opens, resumes or closes the bell preview without another render. */
export function syncNotificationPreview(root: HTMLElement, state: AppState): void {
  window.clearTimeout(collapseTimer);
  const preview = state.notificationPreview;
  const bell = root.querySelector<HTMLElement>(".notif-bell");
  const brand = root.querySelector<HTMLElement>(".brand");
  if (preview && preview.id !== announcedId) {
    announcedId = preview.id;
    announce(preview.text, preview.level === "danger");
  }
  if (!preview || !bell || !brand || preview.until <= Date.now()) {
    state.notificationPreview = null;
    openPreviewId = null;
    return;
  }
  const title = brand.querySelector<HTMLElement>("h1")!;
  const text = bell.querySelector<HTMLElement>(".notif-text")!;
  const leftControl = brand.querySelector<HTMLElement>(".brand-home");
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const wasOpen = openPreviewId !== null;
  openPreviewId = preview.id;

  // A preview that was already open is drawn open, with no transition.
  brand.classList.add("is-instant");
  const place = () => {
    const layout = pillLayout({
      brandLeft: brand.getBoundingClientRect().left,
      titleLeft: brand.getBoundingClientRect().left + title.offsetLeft,
      titleWidth: title.offsetWidth,
      bellRight: bell.getBoundingClientRect().right,
      textWidth: Math.ceil(text.getBoundingClientRect().width),
      leftControlRight: leftControl?.getBoundingClientRect().right ?? null
    });
    brand.style.setProperty("--pill-w", layout.width + "px");
    brand.style.setProperty("--title-shift", layout.titleShift + "px");
    return layout;
  };
  const layout = place();
  brand.classList.toggle("hides-title", leftControl !== null);
  if (wasOpen) brand.classList.add("pill-open");
  void bell.offsetWidth;
  brand.classList.remove("is-instant");
  if (!wasOpen) brand.classList.add("pill-open");

  const plan = reduced ? null : marqueePlan(text.offsetWidth, layout.width - PILL_CHROME);
  bell.classList.toggle("is-clipped", !plan && text.offsetWidth > layout.width - PILL_CHROME + 1);
  if (plan) {
    bell.classList.add("is-scrolling");
    const run = text.animate([{ transform: "translateX(0)" }, { transform: `translateX(-${plan.distance + 12}px)` }], {
      duration: plan.durationMs,
      delay: MARQUEE_DELAY_MS,
      fill: "both",
      easing: "linear"
    });
    run.currentTime = Date.now() - preview.startedAt;
  }

  collapseTimer = window.setTimeout(() => {
    state.notificationPreview = null;
    openPreviewId = null;
    root.querySelector(".brand")?.classList.remove("pill-open");
    const current = root.querySelector<HTMLElement>(".notif-bell");
    current?.setAttribute("aria-label", bellLabel(Number(current.dataset.count)));
    current?.removeAttribute("data-level");
  }, preview.until - Date.now());
}

export function wireNotificationHandlers(
  root: HTMLDivElement,
  state: AppState,
  render: (root: HTMLDivElement, state: AppState) => Promise<void>
): void {
  root.querySelector<HTMLButtonElement>('[data-action="open-notifications"]')?.addEventListener("click", () => {
    state.notificationsOpen = true;
    state.fallbackMenuOpen = false;
    state.dayOverrideFormOpen = false;
    markNotificationsRead(state);
    void render(root, state);
  });
  root.querySelectorAll<HTMLElement>('[data-action="close-notifications"]').forEach((el) => {
    el.addEventListener("click", () => {
      state.notificationsOpen = false;
      void render(root, state);
    });
  });
  root.querySelectorAll<HTMLButtonElement>('[data-action="dismiss-notification"]').forEach((btn) => {
    btn.addEventListener("click", () => {
      state.notifications = (state.notifications ?? []).filter((n) => n.id !== Number(btn.dataset.id));
      void render(root, state);
    });
  });
  root.querySelector<HTMLButtonElement>('[data-action="clear-notifications"]')?.addEventListener("click", () => {
    state.notifications = [];
    void render(root, state);
  });
}
