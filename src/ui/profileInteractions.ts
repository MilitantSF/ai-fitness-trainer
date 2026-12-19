/**
 * CL-10/CL-36 height wheels, CL-15/CL-16/CL-37 smooth priority brick drag-and-drop,
 * and CL-39 optional target muscle group chip picker (max 2).
 * Pointer events drive touch (iPhone Safari) and mouse dragging; keyboard arrows
 * provide an accessible fallback.
 */

const WHEEL_ITEM_HEIGHT = 28;
const wheelSettleTimers = new WeakMap<HTMLElement, number | null>();

export interface HeightWheelResolution {
  feet: string;
  inches: string;
  resetInches: boolean;
}

/**
 * CL-36: changing the feet wheel resets inches to 0 so jumping from e.g. 5'10" to 6'
 * lands cleanly on 6'0". Changing inches alone never alters feet, and re-selecting
 * the same feet value preserves inches.
 */
export function resolveHeightWheelSelection(
  kind: "ft" | "in",
  currentFt: string,
  currentIn: string,
  nextValue: string
): HeightWheelResolution {
  if (kind === "ft") {
    const changed = nextValue !== currentFt;
    return {
      feet: nextValue,
      inches: changed ? "0" : currentIn,
      resetInches: changed
    };
  }
  return {
    feet: currentFt,
    inches: nextValue,
    resetInches: false
  };
}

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

function markWheelSelection(wheel: HTMLElement, item: HTMLElement): void {
  for (const el of wheelItemsOf(wheel)) {
    const on = el === item;
    el.classList.toggle("selected", on);
    el.setAttribute("aria-selected", String(on));
  }
}

function selectWheelItem(wheel: HTMLElement, item: HTMLElement, smooth: boolean): void {
  const form = wheel.closest<HTMLFormElement>("form");
  const kind = wheel.dataset.wheel === "ft" ? "ft" : wheel.dataset.wheel === "in" ? "in" : null;
  markWheelSelection(wheel, item);

  if (form && kind) {
    const ftHidden = form.querySelector<HTMLInputElement>('input[name="height_ft"]');
    const inHidden = form.querySelector<HTMLInputElement>('input[name="height_inch"]');
    const nextValue = item.dataset.wheelValue ?? (kind === "ft" ? ftHidden?.value : inHidden?.value) ?? "";
    const resolved = resolveHeightWheelSelection(
      kind,
      ftHidden?.value ?? "",
      inHidden?.value ?? "0",
      nextValue
    );

    if (ftHidden) ftHidden.value = resolved.feet;
    if (inHidden) inHidden.value = resolved.inches;

    if (resolved.resetInches) {
      const inchWheel = form.querySelector<HTMLElement>('.wheel[data-wheel="in"]');
      if (inchWheel) {
        const pending = wheelSettleTimers.get(inchWheel);
        if (pending !== null && pending !== undefined) {
          window.clearTimeout(pending);
          wheelSettleTimers.set(inchWheel, null);
        }
        const zeroItem =
          inchWheel.querySelector<HTMLElement>('.wheel-item[data-wheel-value="0"]') ??
          wheelItemsOf(inchWheel)[0];
        if (zeroItem) {
          markWheelSelection(inchWheel, zeroItem);
          centerWheelOn(inchWheel, zeroItem, smooth);
        }
      }
    }

    syncHeight(form);
  }
  centerWheelOn(wheel, item, smooth);
}

export function wireHeightWheels(root: HTMLElement): void {
  root.querySelectorAll<HTMLElement>(".wheel[data-wheel]").forEach((wheel) => {
    const selected = wheel.querySelector<HTMLElement>(".wheel-item.selected") ?? wheelItemsOf(wheel)[0];
    if (selected) {
      // Defer until layout so offsetTop is correct. Does not reset inches on initial render.
      requestAnimationFrame(() => centerWheelOn(wheel, selected, false));
    }

    wheel.addEventListener("scroll", () => {
      const prevTimer = wheelSettleTimers.get(wheel);
      if (prevTimer !== null && prevTimer !== undefined) {
        window.clearTimeout(prevTimer);
      }
      const nextTimer = window.setTimeout(() => {
        wheelSettleTimers.set(wheel, null);
        const item = nearestWheelItem(wheel);
        if (item) selectWheelItem(wheel, item, false);
      }, 120);
      wheelSettleTimers.set(wheel, nextTimer);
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

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function refreshRanks(list: HTMLElement): void {
  const bricks = Array.from(list.querySelectorAll<HTMLElement>(".priority-brick"));
  bricks.forEach((brick, i) => {
    const badge = brick.querySelector<HTMLElement>(".rank-badge");
    if (badge) badge.textContent = String(i + 1);
    const name = brick.querySelector<HTMLElement>(".brick-name")?.textContent ?? "";
    brick.setAttribute("aria-label", name + ", rank " + (i + 1) + " of " + bricks.length);
  });
  const form = list.closest("form");
  const hidden = form?.querySelector<HTMLInputElement>('input[name="priority_order"]');
  if (hidden) {
    hidden.value = bricks.map((b) => b.dataset.goal ?? "").join(",");
  }
}

export function movePriorityBrick(brick: HTMLElement, delta: -1 | 1): void {
  const list = brick.parentElement;
  if (!list) return;
  const bricks = Array.from(list.querySelectorAll<HTMLElement>(".priority-brick"));
  const beforeTops = new Map<HTMLElement, number>();
  bricks.forEach((b) => beforeTops.set(b, b.getBoundingClientRect().top));

  if (delta < 0 && brick.previousElementSibling) {
    list.insertBefore(brick, brick.previousElementSibling);
  } else if (delta > 0 && brick.nextElementSibling) {
    list.insertBefore(brick.nextElementSibling, brick);
  } else {
    return;
  }
  refreshRanks(list);
  animateFlip(bricks, beforeTops);
}

function animateFlip(elements: HTMLElement[], beforeTops: Map<HTMLElement, number>): void {
  if (prefersReducedMotion()) return;
  for (const el of elements) {
    const prevTop = beforeTops.get(el);
    if (prevTop === undefined) continue;
    const nextTop = el.getBoundingClientRect().top;
    const deltaY = prevTop - nextTop;
    if (Math.abs(deltaY) < 0.5) continue;
    el.style.transition = "none";
    el.style.transform = `translate3d(0, ${deltaY}px, 0)`;
    // Force reflow so the browser registers the starting offset.
    void el.getBoundingClientRect();
    el.style.transition = "transform 220ms cubic-bezier(0.2, 0.8, 0.2, 1)";
    el.style.transform = "translate3d(0, 0, 0)";
    const cleanup = () => {
      el.style.transition = "";
      el.style.transform = "";
      el.removeEventListener("transitionend", cleanup);
    };
    el.addEventListener("transitionend", cleanup, { once: true });
  }
}

export function wirePriorityBricks(root: HTMLElement): void {
  const list = root.querySelector<HTMLElement>("[data-priority-list]");
  if (!list) return;

  let dragging: HTMLElement | null = null;
  let pointerId: number | null = null;
  let anchorY = 0;

  const setDraggedTransform = (el: HTMLElement, dy: number) => {
    el.style.transform = `translate3d(0, ${dy}px, 0) scale(1.02)`;
  };

  list.querySelectorAll<HTMLElement>(".priority-brick").forEach((brick) => {
    brick.addEventListener("pointerdown", (ev) => {
      if (ev.pointerType === "mouse" && ev.button !== 0) return;
      dragging = brick;
      pointerId = ev.pointerId;
      anchorY = ev.clientY;
      brick.classList.add("dragging");
      brick.style.zIndex = "10";
      brick.style.transition = "none";
      setDraggedTransform(brick, 0);
      try {
        brick.setPointerCapture(ev.pointerId);
      } catch {
        // ignore unsupported capture
      }
    });

    brick.addEventListener("pointermove", (ev) => {
      if (!dragging || ev.pointerId !== pointerId) return;
      ev.preventDefault();
      let dy = ev.clientY - anchorY;
      setDraggedTransform(dragging, dy);

      const siblings = Array.from(list.querySelectorAll<HTMLElement>(".priority-brick")).filter(
        (b) => b !== dragging
      );
      for (const other of siblings) {
        const rect = other.getBoundingClientRect();
        const mid = rect.top + rect.height / 2;
        const moveUp =
          ev.clientY < mid && other.previousElementSibling !== dragging && isAfter(dragging, other);
        const moveDown =
          ev.clientY > mid && other.nextElementSibling !== dragging && isAfter(other, dragging);

        if (moveUp || moveDown) {
          const beforeTops = new Map<HTMLElement, number>();
          siblings.forEach((s) => beforeTops.set(s, s.getBoundingClientRect().top));
          const dragBeforeTop = dragging.getBoundingClientRect().top;

          if (moveUp) {
            list.insertBefore(dragging, other);
          } else {
            list.insertBefore(dragging, other.nextElementSibling);
          }
          refreshRanks(list);

          const dragAfterTop = dragging.getBoundingClientRect().top;
          const layoutShift = dragAfterTop - dragBeforeTop;
          anchorY += layoutShift;
          dy = ev.clientY - anchorY;
          setDraggedTransform(dragging, dy);

          animateFlip(siblings, beforeTops);
          break;
        }
      }
    });

    const end = (ev: PointerEvent) => {
      if (!dragging || ev.pointerId !== pointerId) return;
      const el = dragging;
      dragging = null;
      pointerId = null;

      try {
        if (el.hasPointerCapture(ev.pointerId)) {
          el.releasePointerCapture(ev.pointerId);
        }
      } catch {
        // ignore
      }

      const finish = () => {
        el.classList.remove("dragging");
        el.style.transition = "";
        el.style.transform = "";
        el.style.zIndex = "";
      };

      if (prefersReducedMotion()) {
        finish();
      } else {
        el.style.transition = "transform 180ms cubic-bezier(0.2, 0.8, 0.2, 1)";
        el.style.transform = "translate3d(0, 0, 0) scale(1)";
        let settled = false;
        const onDone = () => {
          if (settled) return;
          settled = true;
          finish();
        };
        el.addEventListener("transitionend", onDone, { once: true });
        window.setTimeout(onDone, 220);
      }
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

/**
 * CL-39: enforces the max-2 cap on the optional target muscle group chip selector,
 * disabling unselected chips once 2 are chosen while keeping selected chips tappable.
 */
export function wireMusclePicker(root: HTMLElement): void {
  root.querySelectorAll<HTMLElement>("[data-muscle-picker]").forEach((picker) => {
    const max = Number(picker.dataset.max ?? "2");
    const counter = picker.querySelector<HTMLElement>("[data-muscle-counter]");
    const inputs = Array.from(
      picker.querySelectorAll<HTMLInputElement>('input[name="target_muscle_groups"]')
    );

    const sync = (changed?: HTMLInputElement) => {
      const checked = inputs.filter((i) => i.checked);
      if (changed && changed.checked && checked.length > max) {
        changed.checked = false;
      }
      const activeCount = inputs.filter((i) => i.checked).length;
      const atMax = activeCount >= max;
      for (const input of inputs) {
        const shouldDisable = atMax && !input.checked;
        input.disabled = shouldDisable;
        const chip = input.closest<HTMLElement>(".muscle-chip");
        if (chip) {
          chip.classList.toggle("is-selected", input.checked);
          chip.classList.toggle("is-disabled", shouldDisable);
        }
      }
      if (counter) {
        counter.textContent = atMax
          ? `${activeCount}/${max} max`
          : `${activeCount}/${max} selected`;
      }
    };

    inputs.forEach((input) => {
      input.addEventListener("change", () => sync(input));
    });
    sync();
  });
}

function isAfter(a: HTMLElement, b: HTMLElement): boolean {
  return Boolean(b.compareDocumentPosition(a) & Node.DOCUMENT_POSITION_FOLLOWING);
}
