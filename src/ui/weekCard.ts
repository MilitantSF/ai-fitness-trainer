/**
 * Opening and closing the one calendar card on Home. The state is switched on the spot and the slide
 * only follows it, so no tap or flick ever waits for an animation, a timer or a redraw.
 */
import { weekPillLabel } from "./weekView.ts";
import { readWeekCard, slideWeekCard } from "./widgetMotion.ts";

export const FLICK_PX = 24;

/** What a finished touch on the pill asks for: down opens, up closes, and staying put toggles. */
export function pillGesture(dx: number, dy: number): "open" | "close" | "toggle" | null {
  if (dy > FLICK_PX) return "open";
  if (dy < -FLICK_PX) return "close";
  return Math.abs(dx) > FLICK_PX ? null : "toggle";
}

/**
 * Compares where a touch began and ended. It never follows the finger or captures it, so there is
 * nothing to get stuck. Mouse and keyboard arrive as clicks.
 */
export function wireWeekPill(pill: HTMLElement, act: (gesture: "open" | "close" | "toggle") => void): void {
  let start: { x: number; y: number } | null = null;
  pill.addEventListener(
    "touchstart",
    (ev) => {
      const touch = ev.touches.length === 1 ? ev.touches[0]! : null;
      start = touch && { x: touch.clientX, y: touch.clientY };
    },
    { passive: true }
  );
  pill.addEventListener("touchend", (ev) => {
    const touch = ev.changedTouches[0];
    const from = start;
    start = null;
    if (!from || !touch) return;
    const gesture = pillGesture(touch.clientX - from.x, touch.clientY - from.y);
    // A browser that has let the touch go cannot be stopped from sending a tap's own click, so leave
    // the tap to that click. A flick never gets one.
    if (ev.cancelable) ev.preventDefault();
    else if (gesture === "toggle") return;
    if (gesture) act(gesture);
  });
  pill.addEventListener("click", () => act("toggle"));
}

export const weekCardOf = (root: HTMLElement): HTMLElement | null => root.querySelector<HTMLElement>("[data-week-card]");

/** Puts the card in a state, without motion. */
export function setWeekCard(card: HTMLElement, open: boolean): void {
  const pill = card.querySelector<HTMLElement>(".strip-grabber")!;
  const [closedView, openView] = [card.querySelector<HTMLElement>(".strip-closed")!, card.querySelector<HTMLElement>(".strip-open")!];
  const leaving = open ? closedView : openView;
  const hadFocus = leaving.contains(document.activeElement);
  card.dataset.open = String(open);
  closedView.toggleAttribute("inert", open);
  openView.toggleAttribute("inert", !open);
  pill.setAttribute("aria-expanded", String(open));
  pill.setAttribute("aria-label", weekPillLabel(open));
  if (hadFocus) pill.focus({ preventScroll: true });
}

export function toggleWeekCard(card: HTMLElement, open: boolean): void {
  const from = readWeekCard(card);
  setWeekCard(card, open);
  slideWeekCard(card, from);
}
