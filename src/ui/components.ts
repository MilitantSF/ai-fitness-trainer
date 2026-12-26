import { icon, type IconName } from "./icons.ts";
import { escapeHtml } from "./state.ts";

/** Decorative Fitness AI logo. The adjacent heading always carries the meaning. */
export function brandMark(size: "sm" | "lg" = "lg"): string {
  return `<img class="brand-mark brand-mark-${size}" src="${import.meta.env.BASE_URL}icon-192.png" alt="" aria-hidden="true" data-brand-mark />`;
}

/** <option> elements for a fixed value list. */
export function optionList<T extends string>(values: readonly T[], label: (value: T) => string = (v) => v): string {
  return values.map((v) => `<option value="${v}">${escapeHtml(label(v))}</option>`).join("");
}

export function emptyState(title: string, text: string, attrs = ""): string {
  return `
    <div class="empty-state" ${attrs}>
      ${brandMark()}
      <strong>${escapeHtml(title)}</strong>
      <p>${escapeHtml(text)}</p>
    </div>
  `;
}

export interface OverflowMenuItem {
  label: string;
  action: string;
  /** Extra data attributes, e.g. { "mov-id": 4 }. */
  data?: Record<string, string | number | undefined>;
  tag?: string;
  disabled?: boolean;
  danger?: boolean;
}

/**
 * Three-dot glass overflow menu. Built on <details> so opening works natively on touch and
 * keyboard; ui/overlays.ts adds outside-tap, Escape, arrow-key and item-selection dismissal.
 * Items are ordinary [data-action] buttons, wired by main.ts like any other control.
 */
export function overflowMenu(id: string, label: string, items: OverflowMenuItem[]): string {
  return `
    <details class="overflow-menu" data-menu="${escapeHtml(id)}">
      <summary class="icon-btn" aria-haspopup="menu" aria-label="${escapeHtml(label)}"><span class="menu-dots" aria-hidden="true">⋯</span></summary>
      <div class="menu-panel glass" role="menu" aria-label="${escapeHtml(label)}">
        ${items
          .map((item) => {
            const data = Object.entries(item.data ?? {})
              .filter(([, v]) => v !== undefined)
              .map(([k, v]) => ` data-${k}="${escapeHtml(String(v))}"`)
              .join("");
            return `<button type="button" role="menuitem" class="menu-item${item.danger ? " danger" : ""}" data-action="${item.action}"${data}${
              item.disabled ? " disabled" : ""
            }><span>${escapeHtml(item.label)}</span>${item.tag ? `<span class="menu-tag">${escapeHtml(item.tag)}</span>` : ""}</button>`;
          })
          .join("")}
      </div>
    </details>
  `;
}

export interface NoticeOptions {
  level: "warn" | "danger" | "ok" | "info";
  title: string;
  /** Shown when the row is tapped. */
  detail?: string;
  /** Trusted HTML for the right-aligned buttons. */
  actions?: string;
  /** Stable key so an opened row stays open across re-renders. */
  key?: string;
  role?: "status" | "alert";
}

/** Slim one-line notice: icon, title, right-aligned action, detail on tap. */
export function noticeRow(n: NoticeOptions): string {
  const title = escapeHtml(n.title);
  return `
    <div class="notice-row ${n.level}" role="${n.role ?? "status"}">
      ${icon(n.level === "ok" ? "checkCircle" : n.level === "info" ? "info" : "alert", "notice-icon")}
      ${
        n.detail
          ? `<details class="notice-text" data-persist-open="notice-${escapeHtml(n.key ?? n.title)}"><summary>${title}</summary><p>${escapeHtml(n.detail)}</p></details>`
          : `<span class="notice-text">${title}</span>`
      }
      ${n.actions ? `<div class="notice-actions">${n.actions}</div>` : ""}
    </div>
  `;
}

/**
 * Floating Liquid Glass bottom sheet with a tap-to-dismiss scrim. `headActions` replaces the close
 * button and `heading` replaces the plain title.
 */
export function bottomSheet(opts: {
  id: string;
  title: string;
  closeAction: string;
  body: string;
  className?: string;
  headActions?: string;
  heading?: string;
  /** Wraps the sheet in a frame that hides whatever has slid above the sheet's top edge. */
  framed?: boolean;
}): string {
  return `
    <div class="sheet-layer${opts.className ? " " + opts.className : ""}" data-sheet="${opts.id}">
      <div class="sheet-scrim" data-action="${opts.closeAction}" aria-hidden="true"></div>
      ${opts.framed ? '<div class="sheet-frame">' : ""}
      <section class="sheet glass" role="dialog" aria-modal="true" aria-label="${escapeHtml(opts.title)}" tabindex="-1">
        <div class="sheet-head">
          ${opts.heading ?? `<h3>${escapeHtml(opts.title)}</h3>`}
          ${
            opts.headActions ??
            `<button type="button" class="icon-btn" data-action="${opts.closeAction}" data-sheet-close aria-label="Close">${icon("close")}</button>`
          }
        </div>
        ${opts.body}
      </section>
      ${opts.framed ? "</div>" : ""}
    </div>
  `;
}

function scoreClass(score: number): string {
  return score >= 9 ? "clear-score" : score >= 7 ? "mod-score" : "";
}

/** 1-10 strip whose buttons save an injury rating straight away. */
export function injuryRatingStrip(injuryId: number | undefined, areaLabel: string): string {
  return `<div class="rating-strip" role="group" aria-label="Rate ${escapeHtml(areaLabel)}">${Array.from({ length: 10 }, (_, i) => {
    const score = i + 1;
    return `<button type="button" class="rate-btn ${scoreClass(score)}" data-action="rate-injury" data-id="${injuryId}" data-score="${score}" data-ctx="pre_workout">${score}</button>`;
  }).join("")}</div>`;
}

/** Same 1-10 strip as a radio group, for forms and logged sets. */
export function ratingRadioStrip(name: string, selected: number | null, label: string, inputAttrs = ""): string {
  return `<div class="rating-strip" role="radiogroup" aria-label="${escapeHtml(label)}">${Array.from({ length: 10 }, (_, i) => {
    const score = i + 1;
    return `<label class="rate-btn ${scoreClass(score)}"><input type="radio" name="${escapeHtml(name)}" value="${score}" ${
      selected === score ? "checked" : ""
    } ${inputAttrs} />${score}</label>`;
  }).join("")}</div>`;
}

/** Round check button used for sets, warm-up and cardio rows. */
export function checkButton(done: boolean, label: string, attrs: string): string {
  return `<button type="button" class="check-btn ${done ? "is-done" : ""}" aria-label="${escapeHtml(label)}" ${attrs}>${icon("check")}</button>`;
}

export function statusChip(text: string, tone: "ok" | "muted" | "warn", attrs = ""): string {
  return `<span class="chip ${tone}" ${attrs}>${escapeHtml(text)}</span>`;
}

export type { IconName };
