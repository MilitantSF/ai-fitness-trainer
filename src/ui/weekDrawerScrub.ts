/**
 * The week drawer: one card that grows down out of the calendar strip and folds back into it.
 *
 * The drawer hangs from the strip's top edge inside a clipping frame, so nothing shows above the
 * calendar. Closed, its bottom edge sits exactly on the strip's bottom edge; a pull moves that edge
 * 1:1 with the finger. Only transform and opacity ever change.
 *
 * One drawer object outlives every redraw. A press is followed on the window rather than captured by
 * a pill, and every settle has a deadline, so no missing browser event can leave the drawer locked.
 */
/** Travel before a press becomes a pull. Anything shorter is a tap and stays a plain click. */
export const PULL_START_PX = 8;
export const SNAP_PROGRESS = 0.3;
/** Pixels per millisecond. */
export const FLICK_VELOCITY = 0.45;
/** The strip hands over to the drawer within this much travel. */
export const HANDOVER_PX = 40;
const RUBBER_LIMIT_PX = 28;
/** Velocity covers the last moves only, and a finger that rested before lifting has none. */
const VELOCITY_WINDOW_MS = 90;
const REST_MS = 60;
/** iOS can send the click for a short pull a little after the finger lifts. */
const CLICK_AFTER_PULL_MS = 400;
/** How long past its duration a settle may run before it is ended by hand. */
const SETTLE_GRACE_MS = 120;
const OPEN_MS = 480;
const CLOSE_MS = 360;
const EASING = "cubic-bezier(0.22, 1, 0.36, 1)";

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

/** How far the drawer's bottom edge moves between the strip's bottom edge and fully open. */
export function drawerTravel(stripBottom: number, sheetBottom: number): number {
  return Math.max(1, sheetBottom - stripBottom);
}

/** Drawer offset for a finger's position: -travel is closed, 0 is open, and past open it resists. */
export function drawerOffset(raw: number, travel: number): number {
  if (raw > 0) return RUBBER_LIMIT_PX * (1 - Math.exp(-raw / (RUBBER_LIMIT_PX * 2.5)));
  return Math.max(-travel, raw);
}

/** 0 is closed and 1 is fully open. Also the opacity of the scrim. */
export function openProgress(offset: number, travel: number): number {
  return clamp(1 + offset / travel, 0, 1);
}

/** How much of the strip the drawer has replaced. */
export function handover(offset: number, travel: number): number {
  return clamp((offset + travel) / Math.min(HANDOVER_PX, travel), 0, 1);
}

export interface MoveSample {
  y: number;
  t: number;
}

/** Finger speed at release in px/ms, positive downward. */
export function releaseVelocity(samples: readonly MoveSample[], now: number): number {
  const last = samples.at(-1);
  if (!last || now - last.t > REST_MS) return 0;
  const first = samples.find((s) => last.t - s.t <= VELOCITY_WINDOW_MS)!;
  return last.t > first.t ? (last.y - first.y) / (last.t - first.t) : 0;
}

export type DrawerSide = "open" | "closed";
export type Release = DrawerSide | "blocked";

/** Where a released drawer goes. "blocked" stays open because staged moves are not saved yet. */
export function releaseTarget(r: {
  from: DrawerSide;
  progress: number;
  velocity: number;
  staged: boolean;
  /** The drawer was caught while it was still moving, so only its speed and place count. */
  caught?: boolean;
}): Release {
  let to: DrawerSide;
  if (r.caught) {
    to = Math.abs(r.velocity) > FLICK_VELOCITY ? (r.velocity > 0 ? "open" : "closed") : r.progress >= 0.5 ? "open" : "closed";
  } else {
    const opening = r.from === "closed";
    const moved = opening ? r.progress : 1 - r.progress;
    const speed = opening ? r.velocity : -r.velocity;
    const other = opening ? "open" : "closed";
    to = moved >= SNAP_PROGRESS || speed > FLICK_VELOCITY ? other : r.from;
  }
  return to === "closed" && r.from === "open" && r.staged ? "blocked" : to;
}

/** Longer the further the drawer still has to go. */
export function settleDuration(distance: number, travel: number): number {
  return Math.round(180 + 160 * clamp(Math.abs(distance) / travel, 0, 1));
}

interface Parts {
  layer: HTMLElement;
  sheet: HTMLElement;
  scrim: HTMLElement;
  /** The compact card, which fades out as the drawer takes its place. */
  strip: HTMLElement;
  /** The strip's pill rides along under the drawer's pill, so only one is ever seen. */
  pill: HTMLElement;
  travel: number;
}

const look = (offset: number, travel: number) => ({
  sheet: { transform: `translate3d(0, ${offset}px, 0)`, opacity: String(handover(offset, travel)) },
  scrim: { opacity: String(openProgress(offset, travel)) },
  strip: { opacity: String(1 - handover(offset, travel)) },
  pill: { transform: `translate3d(0, ${offset + travel}px, 0)` }
});
const MOVING = ["sheet", "scrim", "strip", "pill"] as const;

const place = (parts: Parts, offset: number) => {
  const styles = look(offset, parts.travel);
  for (const key of MOVING) Object.assign(parts[key].style, styles[key]);
};

const offsetOf = (sheet: HTMLElement): number => {
  const { transform } = getComputedStyle(sheet);
  return transform === "none" ? 0 : new DOMMatrixReadOnly(transform).m42;
};

export interface WeekDrawerHooks {
  /** Markup of the closed drawer, drawn along with Home so that the first move already has it. */
  html: () => string | null;
  /** False while a save is running. */
  ready: () => boolean;
  staged: () => boolean;
  /** The week is now open or closed. Runs before the drawer moves there, so any redraw agrees with it. */
  commit: (open: boolean) => void;
  /** The drawer came to rest on a new side and Home needs a redraw. */
  rested: (open: boolean) => Promise<void>;
  /** A pull tried to close the week over unsaved moves. */
  blocked: () => void;
}

export interface WeekDrawer {
  /** Call after every redraw. Wires the new pills and carries on a pull that is still under way. */
  attach: () => void;
  /** Opens or closes without a finger. Ends when Home has been redrawn. */
  slide: (to: DrawerSide) => Promise<void>;
}

export function createWeekDrawer(root: HTMLElement, hooks: WeekDrawerHooks): WeekDrawer {
  let pull: {
    id: number;
    grabber: HTMLElement;
    from: DrawerSide;
    startY: number;
    /** Offset when the finger landed. Null until the drawer is on screen and measured. */
    base: number | null;
    parts: Parts | null;
    offset: number;
    y: number;
    active: boolean;
    caught: boolean;
    samples: MoveSample[];
  } | null = null;
  /** `end` cuts a settle short. `taken` means a finger or a new slide now holds the drawer. */
  let settling: { parts: Parts; to: DrawerSide; taken: boolean; end: (taken: boolean) => void } | null = null;
  let pulledAt = -Infinity;

  /** Finds the open drawer, or puts the closed one on screen, and measures it against the strip. */
  const mount = (): Parts | null => {
    const strip = root.querySelector<HTMLElement>(".strip-card");
    const pill = strip?.querySelector<HTMLElement>(".strip-grabber span");
    if (!strip || !pill) return null;
    let layer = root.querySelector<HTMLElement>("[data-sheet]");
    if (!layer) {
      const main = root.querySelector("main");
      const html = hooks.html();
      if (!main || !html) return null;
      main.insertAdjacentHTML("beforeend", html);
      layer = main.lastElementChild as HTMLElement;
      wire(layer.querySelector<HTMLElement>(".drawer-grabber"), "open");
    }
    const sheet = layer.querySelector<HTMLElement>(".sheet");
    const scrim = layer.querySelector<HTMLElement>(".sheet-scrim");
    if (layer.dataset.sheet !== "week" || !sheet || !scrim) return null;
    layer.classList.remove("is-entering");
    layer.classList.add("is-scrubbing");
    const sheetBottom = sheet.getBoundingClientRect().bottom - offsetOf(sheet);
    return { layer, sheet, scrim, strip, pill, travel: drawerTravel(strip.getBoundingClientRect().bottom, sheetBottom) };
  };

  /** Leaves no trace of the motion. A closed drawer goes away, which uncovers Home again. */
  const rest = (parts: Parts, to: DrawerSide) => {
    if (to === "closed") parts.layer.remove();
    parts.layer.classList.remove("is-scrubbing");
    for (const key of MOVING) {
      parts[key].style.transform = "";
      parts[key].style.opacity = "";
    }
  };

  /** Moves to a side. False when a finger took over before it got there. */
  const settle = async (parts: Parts, offset: number, to: DrawerSide, duration: number): Promise<boolean> => {
    settling?.end(true);
    const { travel } = parts;
    const end = to === "open" ? 0 : -travel;
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches || typeof parts.sheet.animate !== "function";
    if (still || offset === end) {
      place(parts, end);
      rest(parts, to);
      return true;
    }
    // The handover ends part of the way along, so it gets its own keyframe.
    const knot = Math.min(HANDOVER_PX, travel) - travel;
    const at = (knot - offset) / (end - offset);
    const stops = at > 0 && at < 1 ? [offset, knot, end] : [offset, end];
    const runs = MOVING.map((key) =>
      parts[key].animate(
        stops.map((o) => ({ ...look(o, travel)[key], offset: (o - offset) / (end - offset) })),
        { duration, easing: EASING }
      )
    );
    // The resting place is already set underneath, so nothing jumps when the animations end.
    place(parts, end);
    const mine = { parts, to, taken: false, end: (_taken: boolean) => {} };
    settling = mine;
    await new Promise<void>((resolve) => {
      mine.end = (taken) => {
        if (settling === mine) settling = null;
        mine.taken ||= taken;
        resolve();
      };
      const finish = () => resolve();
      Promise.all(runs.map((run) => run.finished)).then(finish, finish);
      // An animation that never reports back must not hold the drawer.
      window.setTimeout(finish, duration + SETTLE_GRACE_MS);
    });
    if (mine.taken) return false;
    if (settling === mine) settling = null;
    for (const run of runs) run.cancel();
    rest(parts, to);
    return true;
  };

  /** Stops a moving drawer where it is now. */
  const freeze = (parts: Parts): number => {
    const offset = offsetOf(parts.sheet);
    settling?.end(true);
    for (const key of MOVING) for (const run of parts[key].getAnimations?.() ?? []) run.cancel();
    place(parts, offset);
    return offset;
  };

  const swallow = (ev: Event) => {
    // Keyboard and screen reader clicks have no detail and are never the tail of a pull.
    if ((ev as MouseEvent).detail === 0 || performance.now() - pulledAt > CLICK_AFTER_PULL_MS) return;
    ev.preventDefault();
    ev.stopImmediatePropagation();
  };

  const press = (grabber: HTMLElement, side: DrawerSide, ev: PointerEvent) => {
    if (ev.button !== 0 || !hooks.ready()) return;
    const start = { id: ev.pointerId, grabber, startY: ev.clientY, y: ev.clientY, samples: [{ y: ev.clientY, t: ev.timeStamp }] };
    const moving = settling ? { parts: settling.parts, from: settling.to } : pull?.active && pull.parts ? { parts: pull.parts, from: pull.from } : null;
    if (moving) {
      // Caught on its way, or left behind by a finger whose lift never arrived.
      const offset = freeze(moving.parts);
      pull = { ...start, ...moving, base: offset, offset, active: true, caught: true };
      return;
    }
    // A press still waiting here lost its lift, so the new one replaces it.
    pull = { ...start, from: side, base: null, parts: null, offset: 0, active: false, caught: false };
  };

  const follow = (p: NonNullable<typeof pull>) => {
    const dy = p.y - p.startY;
    if (!p.active) {
      if (p.from === "closed" ? dy < PULL_START_PX : Math.abs(dy) < PULL_START_PX) return;
      p.active = true;
    }
    // Home may be between two redraws. The next move tries again.
    p.parts ??= mount();
    if (!p.parts) return;
    p.base ??= p.from === "closed" ? -p.parts.travel : 0;
    p.offset = drawerOffset(p.base + dy, p.parts.travel);
    place(p.parts, p.offset);
  };

  const move = (ev: PointerEvent) => {
    if (!pull || pull.id !== ev.pointerId) return;
    pull.y = ev.clientY;
    pull.samples.push({ y: ev.clientY, t: ev.timeStamp });
    if (pull.samples.length > 12) pull.samples.shift();
    follow(pull);
  };

  const release = (p: NonNullable<typeof pull>, now: number) => {
    pull = null;
    if (!p.active) return;
    pulledAt = performance.now();
    if (!p.parts) return;
    const { parts, from, caught } = p;
    const still = caught && Math.abs(p.y - p.startY) < PULL_START_PX;
    const target = still
      ? from
      : releaseTarget({
          from,
          progress: openProgress(p.offset, parts.travel),
          velocity: releaseVelocity(p.samples, now),
          staged: hooks.staged(),
          caught
        });
    const to: DrawerSide = target === "closed" ? "closed" : "open";
    if (to !== from) hooks.commit(to === "open");
    const end = to === "open" ? 0 : -parts.travel;
    void settle(parts, p.offset, to, settleDuration(end - p.offset, parts.travel)).then((done) => {
      if (target === "blocked") hooks.blocked();
      if (done && (to !== from || caught)) void hooks.rested(to === "open");
    });
  };

  const lift = (ev: PointerEvent) => {
    if (!pull || pull.id !== ev.pointerId) return;
    const p = pull;
    // Only a real lift has a position; a cancelled touch reports 0.
    if (ev.type === "pointerup") {
      p.y = ev.clientY;
      follow(p);
      // A redraw replaced the pill under the finger, so its click will never come.
      if (!p.active && !p.grabber.isConnected) {
        pull = null;
        if (!(p.from === "open" && hooks.staged())) void slide(p.from === "open" ? "closed" : "open");
        return;
      }
    }
    release(p, ev.timeStamp);
  };

  const wired = new WeakSet<HTMLElement>();
  const wire = (grabber: HTMLElement | null, side: DrawerSide) => {
    if (!grabber || wired.has(grabber)) return;
    wired.add(grabber);
    grabber.addEventListener("pointerdown", (ev) => press(grabber, side, ev));
    // iOS can start its own pan in spite of touch-action, and would then cancel the pull.
    grabber.addEventListener(
      "touchmove",
      (ev) => {
        if (pull && ev.cancelable) ev.preventDefault();
      },
      { passive: false }
    );
    // Safari keeps sending a touch to the pill it began on, even after a redraw took that pill away.
    const orphaned = (handler: (ev: PointerEvent) => void) => (ev: PointerEvent) => {
      if (!grabber.isConnected) handler(ev);
    };
    grabber.addEventListener("pointermove", orphaned(move));
    grabber.addEventListener("pointerup", orphaned(lift));
    grabber.addEventListener("pointercancel", orphaned(lift));
  };

  // On the window and in the capture phase, so a lift is seen wherever it happens.
  window.addEventListener("pointermove", move, true);
  window.addEventListener("pointerup", lift, true);
  window.addEventListener("pointercancel", lift, true);
  window.addEventListener("pointerdown", () => (pulledAt = -Infinity), true);
  // A pull has already decided what happens, so its click must not decide again, wherever it lands.
  window.addEventListener("click", swallow, true);
  // Leaving the app mid-pull can lose the lift altogether.
  document.addEventListener("visibilitychange", () => {
    if (document.hidden && pull) release(pull, Infinity);
  });

  const slide = async (to: DrawerSide): Promise<void> => {
    if (settling?.to === to || pull?.active) return;
    const caught = settling?.parts;
    hooks.commit(to === "open");
    const parts = caught ?? mount();
    if (parts) {
      const from = caught ? freeze(caught) : to === "open" ? -parts.travel : 0;
      if (!(await settle(parts, from, to, to === "open" ? OPEN_MS : CLOSE_MS))) return;
    }
    await hooks.rested(to === "open");
  };

  return {
    slide,
    attach: () => {
      wire(root.querySelector<HTMLElement>(".strip-grabber"), "closed");
      wire(root.querySelector<HTMLElement>(".drawer-grabber"), "open");
      // The drawer that was settling is gone, so it counts as arrived.
      settling?.end(false);
      if (pull?.active) {
        pull.parts = null;
        follow(pull);
      }
    }
  };
}
