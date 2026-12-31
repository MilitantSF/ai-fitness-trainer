/**
 * Phase 3.5: behavior shared by every overflow menu, bottom sheet and collapsible section.
 * Document-level listeners are installed once, because each render replaces the DOM.
 */
const MENU_OPEN = "details[data-menu][open]";
const openSections = new Set<string>();
/** Most Home sheets are opened from the open week's menu, so focus returns there. */
const SHEET_RETURN_MENU = "today";
let visibleSheet: string | null = null;

function closeMenu(menu: HTMLDetailsElement, restoreFocus = false): void {
  menu.open = false;
  menu.classList.remove("opens-up");
  if (restoreFocus) menu.querySelector<HTMLElement>("summary")?.focus();
}

function menuItems(menu: HTMLElement): HTMLButtonElement[] {
  return Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'));
}

function moveFocus(items: HTMLElement[], key: string): void {
  if (items.length === 0) return;
  const at = items.indexOf(document.activeElement as HTMLElement);
  const next =
    key === "Home" ? 0
    : key === "End" ? items.length - 1
    : key === "ArrowDown" ? (at + 1) % items.length
    : at <= 0 ? items.length - 1 : at - 1;
  items[next]!.focus();
}

export function installOverlayHandlers(): void {
  // pointerdown, not click: iOS Safari sends no click for taps on plain, non-interactive content.
  document.addEventListener("pointerdown", (ev) => {
    document.querySelectorAll<HTMLDetailsElement>(MENU_OPEN).forEach((menu) => {
      if (!menu.contains(ev.target as Node)) closeMenu(menu);
    });
  });

  document.addEventListener("click", (ev) => {
    const item = (ev.target as HTMLElement).closest?.('[role="menuitem"]');
    const menu = item?.closest<HTMLDetailsElement>("details[data-menu]");
    if (menu) closeMenu(menu);
  });

  document.addEventListener(
    "toggle",
    (ev) => {
      const el = ev.target as HTMLDetailsElement;
      const key = el.dataset?.persistOpen;
      if (key) {
        if (el.open) openSections.add(key);
        else openSections.delete(key);
      }
      if (el.dataset?.menu === undefined || !el.open) return;
      document.querySelectorAll<HTMLDetailsElement>(MENU_OPEN).forEach((m) => {
        if (m !== el) closeMenu(m);
      });
      const panel = el.querySelector<HTMLElement>(".menu-panel");
      const navTop =
        document.querySelector<HTMLElement>(".bottom-nav")?.getBoundingClientRect().top ?? window.innerHeight;
      const box = panel?.getBoundingClientRect();
      const anchorTop = el.getBoundingClientRect().top;
      const headerBottom = (
        document.querySelector<HTMLElement>("[data-home-pinned]") ?? document.querySelector<HTMLElement>(".topbar")
      )?.getBoundingClientRect().bottom ?? 0;
      if (box && box.bottom > navTop - 6 && anchorTop - box.height > headerBottom) el.classList.add("opens-up");
      if (el.querySelector("summary")?.matches(":focus-visible")) menuItems(el)[0]?.focus();
    },
    true
  );

  document.addEventListener("keydown", (ev) => {
    const menu = document.querySelector<HTMLDetailsElement>(MENU_OPEN);
    if (menu) {
      if (ev.key === "Escape") {
        ev.preventDefault();
        closeMenu(menu, true);
      } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(ev.key)) {
        ev.preventDefault();
        moveFocus(menuItems(menu), ev.key);
      } else if (ev.key === "Tab") {
        closeMenu(menu);
      }
      return;
    }
    const sheet = document.querySelector<HTMLElement>("[data-sheet] .sheet");
    if (!sheet) {
      if (ev.key === "Escape") document.querySelector<HTMLElement>('[data-week-card][data-open="true"] [data-action=toggle-week]')?.click();
      return;
    }
    if (ev.key === "Escape") {
      ev.preventDefault();
      sheet.querySelector<HTMLButtonElement>("[data-sheet-close]")?.click();
    } else if (ev.key === "Tab") {
      const items = Array.from(
        sheet.querySelectorAll<HTMLElement>("button:not(:disabled), input, select, textarea, a[href]")
      );
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      if (ev.shiftKey && (active === first || active === sheet)) {
        ev.preventDefault();
        last?.focus();
      } else if (!ev.shiftKey && (active === last || !sheet.contains(active))) {
        ev.preventDefault();
        first?.focus();
      }
    }
  });
}

/** Runs after each render: restores expanded sections and moves focus into or out of a sheet. */
export function syncOverlaysAfterRender(root: HTMLElement): void {
  root.querySelectorAll<HTMLDetailsElement>("details[data-persist-open]").forEach((el) => {
    if (openSections.has(el.dataset.persistOpen!)) el.open = true;
  });

  const layer = root.querySelector<HTMLElement>("[data-sheet]");
  const id = layer?.dataset.sheet ?? null;
  document.documentElement.classList.toggle("sheet-open", layer !== null);
  if (layer && id !== visibleSheet) {
    layer.classList.add("is-entering");
    layer.querySelector<HTMLElement>(".sheet")?.focus({ preventScroll: true });
  } else if (!layer && visibleSheet !== null) {
    const returnTo =
      visibleSheet === "notifications"
        ? '[data-action="open-notifications"]'
        : visibleSheet === "latest-hume"
          ? '[data-action="open-latest-hume"]'
        : visibleSheet === "hume"
          ? '[data-action="open-hume-editor"]'
        : visibleSheet === "fallback"
          ? `details[data-menu="${SHEET_RETURN_MENU}"] > summary, [data-action="open-fallback-menu"]`
        : visibleSheet === "alerts"
          ? '[data-action="open-home-alerts"]'
        : `details[data-menu="${SHEET_RETURN_MENU}"] > summary`;
    // The calendar card holds both of its views, so skip any match in the one not showing.
    Array.from(root.querySelectorAll<HTMLElement>(returnTo))
      .find((el) => el.getClientRects().length > 0)
      ?.focus({ preventScroll: true });
  }
  visibleSheet = id;
}
