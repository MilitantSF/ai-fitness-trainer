/**
 * Lets a finger pull the open week down from the calendar strip and push it back up, 1:1.
 * The drawer only ever moves with transform and opacity. Saving state and redrawing are the
 * caller's job, once the drawer has come to rest.
 */
/** Travel before a press becomes a pull, so a still finger never nudges the drawer. */
export const SCRUB_START_PX = 4;
/** A press that never travels this far is a tap. */
export const TAP_PX = 8;
export const SNAP_PROGRESS = 0.3;
/** Pixels per millisecond. */
export const FLICK_VELOCITY = 0.45;
const RUBBER_LIMIT_PX = 28;
/** Velocity covers the last moves only, and a finger that rested before lifting has none. */
const VELOCITY_WINDOW_MS = 90;
const REST_MS = 60;
/** iOS can send the click for a short pull a little after the finger lifts. */
const CLICK_AFTER_PULL_MS = 400;

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

/** Drawer offset for a finger's position: -height is closed, 0 is open, and past open it resists. */
export function drawerOffset(raw: number, height: number): number {
  if (raw > 0) return RUBBER_LIMIT_PX * (1 - Math.exp(-raw / (RUBBER_LIMIT_PX * 2.5)));
  return Math.max(-height, raw);
}

/** 0 is closed and 1 is fully open. Also the opacity of the scrim. */
export function openProgress(offset: number, height: number): number {
  return height > 0 ? clamp(1 + offset / height, 0, 1) : 0;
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
  /** Openness at release, 0 to 1. */
  progress: number;
  velocity: number;
  /** Furthest the finger got from where it started, so dragging out and back is not a tap. */
  travel: number;
  staged: boolean;
}): Release {
  const opening = r.from === "closed";
  const moved = opening ? r.progress : 1 - r.progress;
  const speed = opening ? r.velocity : -r.velocity;
  const crosses = r.travel < TAP_PX || moved >= SNAP_PROGRESS || speed > FLICK_VELOCITY;
  if (!crosses) return r.from;
  if (opening) return "open";
  return r.staged ? "blocked" : "closed";
}

/** Longer the further the drawer still has to go. */
export function settleDuration(distance: number, height: number): number {
  return Math.round(180 + 160 * clamp(height > 0 ? Math.abs(distance) / height : 0, 0, 1));
}

interface Drawer {
  layer: HTMLElement;
  sheet: HTMLElement;
  scrim: HTMLElement;
}

const drawerIn = (layer: HTMLElement | null): Drawer | null => {
  const sheet = layer?.querySelector<HTMLElement>(".sheet");
  const scrim = layer?.querySelector<HTMLElement>(".sheet-scrim");
  return layer && sheet && scrim ? { layer, sheet, scrim } : null;
};

const place = ({ sheet, scrim }: Drawer, offset: number, height: number) => {
  sheet.style.transform = `translate3d(0, ${offset}px, 0)`;
  scrim.style.opacity = String(openProgress(offset, height));
};

const offsetOf = (sheet: HTMLElement): number => {
  const { transform } = getComputedStyle(sheet);
  return transform === "none" ? 0 : new DOMMatrixReadOnly(transform).m42;
};

async function settle(drawer: Drawer, offset: number, to: DrawerSide, height: number): Promise<void> {
  const { sheet, scrim } = drawer;
  const end = to === "open" ? 0 : -height;
  const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches || typeof sheet.animate !== "function";
  if (!still && offset !== end) {
    const timing = { duration: settleDuration(end - offset, height), easing: "cubic-bezier(0.22, 1, 0.36, 1)" };
    const runs = [
      sheet.animate([{ transform: `translate3d(0, ${offset}px, 0)` }, { transform: `translate3d(0, ${end}px, 0)` }], timing),
      scrim.animate([{ opacity: openProgress(offset, height) }, { opacity: openProgress(end, height) }], timing)
    ];
    // The resting place is already set underneath, so nothing jumps when the animations end.
    place(drawer, end, height);
    await Promise.all(runs.map((run) => run.finished)).catch(() => undefined);
  }
  place(drawer, end, height);
}

function wireGrabber(
  grabber: HTMLElement,
  opts: {
    from: DrawerSide;
    /** The drawer to move, ready to measure. Null when it cannot be pulled right now. */
    grab: () => Drawer | null;
    staged: () => boolean;
    /** Runs when the press ends without a pull. */
    tapped: (drawer: Drawer) => void;
    /** Runs when the finger lifts, before the drawer moves to its resting place. */
    released: (to: Release) => void;
    settled: (to: Release, drawer: Drawer) => void;
  }
): void {
  let pull: {
    id: number;
    startY: number;
    base: number;
    height: number;
    drawer: Drawer;
    offset: number;
    travel: number;
    active: boolean;
    samples: MoveSample[];
  } | null = null;
  let pulledAt = -Infinity;

  grabber.addEventListener("pointerdown", (ev) => {
    if (pull || !ev.isPrimary || ev.button !== 0) return;
    const drawer = opts.grab();
    if (!drawer) return;
    const height = drawer.sheet.offsetHeight;
    // Caught while it is still sliding open, the drawer carries on from where it is.
    const base = opts.from === "closed" ? -height : Math.min(0, offsetOf(drawer.sheet));
    const samples = [{ y: ev.clientY, t: ev.timeStamp }];
    pull = { id: ev.pointerId, startY: ev.clientY, base, height, drawer, offset: base, travel: 0, active: false, samples };
    grabber.setPointerCapture(ev.pointerId);
  });

  const track = (p: NonNullable<typeof pull>, ev: PointerEvent) => {
    const dy = ev.clientY - p.startY;
    p.travel = Math.max(p.travel, Math.abs(dy));
    if (!p.active) {
      if (opts.from === "closed" ? dy <= SCRUB_START_PX : Math.abs(dy) <= SCRUB_START_PX) return;
      p.active = true;
      p.drawer.layer.classList.remove("is-entering", "is-primed");
      p.drawer.layer.classList.add("is-scrubbing");
    }
    p.offset = drawerOffset(p.base + dy, p.height);
    place(p.drawer, p.offset, p.height);
  };

  grabber.addEventListener("pointermove", (ev) => {
    if (!pull || pull.id !== ev.pointerId) return;
    pull.samples.push({ y: ev.clientY, t: ev.timeStamp });
    if (pull.samples.length > 12) pull.samples.shift();
    track(pull, ev);
  });

  const end = (ev: PointerEvent) => {
    if (!pull || pull.id !== ev.pointerId) return;
    const p = pull;
    pull = null;
    // Only a real lift has a position; a cancelled touch reports 0.
    if (ev.type === "pointerup") track(p, ev);
    if (!p.active) {
      opts.tapped(p.drawer);
      return;
    }
    pulledAt = ev.timeStamp;
    const to = releaseTarget({
      from: opts.from,
      progress: openProgress(p.offset, p.height),
      velocity: releaseVelocity(p.samples, ev.timeStamp),
      travel: p.travel,
      staged: opts.staged()
    });
    opts.released(to);
    void settle(p.drawer, p.offset, to === "closed" ? "closed" : "open", p.height).then(() => opts.settled(to, p.drawer));
  };
  for (const type of ["pointerup", "pointercancel", "lostpointercapture"] as const) grabber.addEventListener(type, end);

  // A pull has already decided what happens, so its click must not decide again.
  grabber.addEventListener(
    "click",
    (ev) => {
      if (ev.detail === 0 || ev.timeStamp - pulledAt > CLICK_AFTER_PULL_MS) return;
      ev.preventDefault();
      ev.stopImmediatePropagation();
    },
    { capture: true }
  );
}

/** Wires the pill under the strip and the pill under the open week. Taps stay plain clicks. */
export function wireWeekDrawerScrub(
  root: HTMLElement,
  opts: {
    /** Markup of the closed drawer, drawn along with Home so that the first move already has it. */
    drawerHtml: () => string | null;
    /** False while a close or save is running. */
    ready: () => boolean;
    staged: () => boolean;
    /** Marks a release as running, until `opened`, `closed` or `stayed`. */
    released: () => void;
    opened: () => void;
    closed: () => void;
    /** The drawer went back to where it was. */
    stayed: (blocked: boolean) => void;
  }
): void {
  const strip = root.querySelector<HTMLElement>(".strip-grabber");
  if (strip) {
    wireGrabber(strip, {
      from: "closed",
      grab: () => {
        const html = opts.drawerHtml();
        const main = root.querySelector("main");
        if (!html || !main || !opts.ready() || root.querySelector("[data-sheet]")) return null;
        main.insertAdjacentHTML("beforeend", html);
        const layer = main.lastElementChild as HTMLElement;
        // Laid out but not shown until the finger moves, so a tap never flashes it.
        layer.classList.add("is-primed");
        return drawerIn(layer);
      },
      staged: () => false,
      tapped: (drawer) => drawer.layer.remove(),
      released: opts.released,
      settled: (to, drawer) => {
        if (to === "open") return opts.opened();
        drawer.layer.remove();
        opts.stayed(false);
      }
    });
  }

  const bottom = root.querySelector<HTMLElement>(".drawer-grabber");
  if (bottom) {
    wireGrabber(bottom, {
      from: "open",
      grab: () => (opts.ready() ? drawerIn(root.querySelector<HTMLElement>('[data-sheet="week"]')) : null),
      staged: opts.staged,
      tapped: () => undefined,
      released: opts.released,
      settled: (to, { layer, sheet, scrim }) => {
        if (to === "closed") return opts.closed();
        layer.classList.remove("is-scrubbing");
        sheet.style.transform = "";
        scrim.style.opacity = "";
        opts.stayed(to === "blocked");
      }
    });
  }
}
