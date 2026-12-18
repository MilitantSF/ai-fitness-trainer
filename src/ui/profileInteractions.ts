/**
 * CL-10 height wheels and CL-15/CL-16 priority brick drag-and-drop.
 * Pointer events drive touch (iPhone Safari) and mouse dragging; keyboard arrows
 * provide an accessible fallback.
 */

const WHEEL_ITEM_HEIGHT = 40;

function wheelItemsOf(wheel: HTMLElement): HTMLElement[] {
  return Array.from(wheel.querySelectorAll<HTMLElement>(".wheel-item"));
}

function centerWheelOn(wheel: HTMLElement, item: HTMLElement, smooth = false): void {
  const top = item.offsetTop - (wheel.clientHeight - item.offsetHeight) / 2;
  wheel.scrollTo({ top, behavior: smooth ? "smooth" : "auto" });
}

function nearestWheelItem(wheel: HTMLElement): HTMLElement | null {
  const center = wheel.scrollTop + wheel.clientHeight / 2;
  let best: HTMLElement | null = null;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const item of wheelItemsOf(wheel)) {
    const itemCenter = item.offsetTop + item.offsetHeight / 2;
    const dist = Math.abs(itemCenter - center);
    if (dist < bestDist) {
      bestDist = dist;
      best = item;
    }
  }
  return best;
}

function syncHeight(form: HTMLFormElement): void {
  const ft = form.querySelector<HTMLInputElement>('input[name="height_ft"]');
  const inch = form.querySelector<HTMLInputElement>('input[name="height_inch"]');
  const total = form.querySelector<HTMLInputElement>('input[name="height_in"]');
  const readout = form.querySelector<HTMLElement>("[data-height-readout]");
  if (!ft || !inch || !total) return;
  const value = Number(ft.value) * 12 + Number(inch.value);
  total.value = Number.isFinite(value) ? String(value) : "";
  if (readout) readout.textContent = ft.value + "'" + inch.value + '"';
}

function selectWheelItem(wheel: HTMLElement, item: HTMLElement, smooth: boolean): void {
  const form = wheel.closest<HTMLFormElement>("form");
  const kind = wheel.dataset.wheel;
  for (const el of wheelItemsOf(wheel)) {
    const on = el === item;
    el.classList.toggle("selected", on);
    el.setAttribute("aria-selected", String(on));
  }
  if (form && kind) {
    const hidden = form.querySelector<HTMLInputElement>(
      'input[name="' + (kind === "ft" ? "height_ft" : "height_inch") + '"]'
    );
    if (hidden) hidden.value = item.dataset.wheelValue ?? hidden.value;
    syncHeight(form);
  }
  centerWheelOn(wheel, item, smooth);
}

export function wireHeightWheels(root: HTMLElement): void {
  root.querySelectorAll<HTMLElement>(".wheel[data-wheel]").forEach((wheel) => {
    const selected = wheel.querySelector<HTMLElement>(".wheel-item.selected") ?? wheelItemsOf(wheel)[0];
    if (selected) {
      // Defer until layout so offsetTop is correct.
      requestAnimationFrame(() => centerWheelOn(wheel, selected, false));
    }

    let settleTimer: number | null = null;
    wheel.addEventListener("scroll", () => {
      if (settleTimer !== null) window.clearTimeout(settleTimer);
      settleTimer = window.setTimeout(() => {
        const item = nearestWheelItem(wheel);
        if (item) selectWheelItem(wheel, item, false);
      }, 120);
    });

    wheel.addEventListener("click", (ev) => {
      const item = (ev.target as HTMLElement).closest<HTMLElement>(".wheel-item");
      if (item) selectWheelItem(wheel, item, true);
    });

    wheel.addEventListener("keydown", (ev) => {
      if (ev.key !== "ArrowUp" && ev.key !== "ArrowDown") return;
      ev.preventDefault();
      const items = wheelItemsOf(wheel);
      const idx = items.findIndex((i) => i.classList.contains("selected"));
      const next = Math.min(items.length - 1, Math.max(0, idx + (ev.key === "ArrowDown" ? 1 : -1)));
      const item = items[next];
      if (item) selectWheelItem(wheel, item, true);
    });
  });
  void WHEEL_ITEM_HEIGHT;
}

function refreshRanks(list: HTMLElement): void {
  const bricks = Array.from(list.querySelectorAll<HTMLElement>(".priority-brick"));
  bricks.forEach((brick, i) => {
    const badge = brick.querySelector<HTMLElement>(".rank-badge");
    if (badge) badge.textContent = String(i + 1);
    const name = brick.querySelector<HTMLElement>(".brick-name")?.textContent ?? "";
    brick.setAttribute("aria-label", name + ", rank " + (i + 1) + " of 3");
  });
  const hidden = list.parentElement?.querySelector<HTMLInputElement>('input[name="priority_order"]');
  if (hidden) hidden.value = bricks.map((b) => b.dataset.goal ?? "").join(",");
}

export function movePriorityBrick(brick: HTMLElement, direction: -1 | 1): void {
  const list = brick.parentElement;
  if (!list) return;
  if (direction === -1 && brick.previousElementSibling) {
    list.insertBefore(brick, brick.previousElementSibling);
  } else if (direction === 1 && brick.nextElementSibling) {
    list.insertBefore(brick.nextElementSibling, brick);
  }
  refreshRanks(list);
}

export function wirePriorityBricks(root: HTMLElement): void {
  const list = root.querySelector<HTMLElement>("[data-priority-list]");
  if (!list) return;

  let dragging: HTMLElement | null = null;
  let pointerId: number | null = null;

  list.querySelectorAll<HTMLElement>(".priority-brick").forEach((brick) => {
    brick.addEventListener("pointerdown", (ev) => {
      if (ev.pointerType === "mouse" && ev.button !== 0) return;
      dragging = brick;
      pointerId = ev.pointerId;
      brick.classList.add("dragging");
      try {
        brick.setPointerCapture(ev.pointerId);
      } catch {
        // ignore unsupported capture
      }
    });

    brick.addEventListener("pointermove", (ev) => {
      if (!dragging || ev.pointerId !== pointerId) return;
      ev.preventDefault();
      const siblings = Array.from(list.querySelectorAll<HTMLElement>(".priority-brick")).filter(
        (b) => b !== dragging
      );
      for (const other of siblings) {
        const rect = other.getBoundingClientRect();
        const mid = rect.top + rect.height / 2;
        if (ev.clientY < mid && other.previousElementSibling !== dragging && isAfter(dragging, other)) {
          list.insertBefore(dragging, other);
          refreshRanks(list);
          break;
        }
        if (ev.clientY > mid && other.nextElementSibling !== dragging && isAfter(other, dragging)) {
          list.insertBefore(dragging, other.nextElementSibling);
          refreshRanks(list);
          break;
        }
      }
    });

    const end = (ev: PointerEvent) => {
      if (!dragging || ev.pointerId !== pointerId) return;
      dragging.classList.remove("dragging");
      dragging = null;
      pointerId = null;
      refreshRanks(list);
    };
    brick.addEventListener("pointerup", end);
    brick.addEventListener("pointercancel", end);

    brick.addEventListener("keydown", (ev) => {
      if (ev.key === "ArrowUp") {
        ev.preventDefault();
        movePriorityBrick(brick, -1);
        brick.focus();
      } else if (ev.key === "ArrowDown") {
        ev.preventDefault();
        movePriorityBrick(brick, 1);
        brick.focus();
      }
    });
  });
}

function isAfter(a: HTMLElement, b: HTMLElement): boolean {
  return Boolean(b.compareDocumentPosition(a) & Node.DOCUMENT_POSITION_FOLLOWING);
}
