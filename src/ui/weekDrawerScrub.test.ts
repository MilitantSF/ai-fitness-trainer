import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readStyles } from "../styles/readStyles.ts";
import {
  createWeekDrawer,
  drawerOffset,
  drawerTravel,
  handover,
  openProgress,
  releaseTarget,
  releaseVelocity,
  settleDuration,
  type WeekDrawer
} from "./weekDrawerScrub.ts";

const STRIP_BOTTOM = 233;
const SHEET_BOTTOM = 757;
const T = drawerTravel(STRIP_BOTTOM, SHEET_BOTTOM);
const pulled = (dy: number) => openProgress(drawerOffset(-T + dy, T), T);
const release = (patch: Partial<Parameters<typeof releaseTarget>[0]>) =>
  releaseTarget({ from: "closed", progress: 0.1, velocity: 0, staged: false, ...patch });

describe("drawer position", () => {
  it("starts with its bottom edge on the strip's bottom edge and keeps it under the finger", () => {
    expect(T).toBe(SHEET_BOTTOM - STRIP_BOTTOM);
    for (const dy of [0, 1, 100, 250, T]) {
      expect(SHEET_BOTTOM + drawerOffset(-T + dy, T)).toBe(STRIP_BOTTOM + dy);
      expect(pulled(dy)).toBeCloseTo(dy / T);
      expect(SHEET_BOTTOM + drawerOffset(-dy, T)).toBe(SHEET_BOTTOM - dy);
    }
  });

  it("clamps progress and never travels past closed", () => {
    expect(pulled(-50)).toBe(0);
    expect(pulled(T + 200)).toBe(1);
    expect(drawerOffset(-T - 90, T)).toBe(-T);
    expect(drawerTravel(300, 300)).toBe(1);
  });

  it("resists more and more past fully open", () => {
    const [a, b, c] = [20, 40, 4000].map((over) => drawerOffset(over, T)) as [number, number, number];
    expect(a).toBeGreaterThan(0);
    expect(a).toBeLessThan(20);
    expect(b - a).toBeLessThan(a);
    expect(c).toBeLessThanOrEqual(28);
  });

  it("takes over from the strip early in the pull", () => {
    expect(handover(-T, T)).toBe(0);
    expect(handover(-T + 20, T)).toBe(0.5);
    expect(handover(-T + 40, T)).toBe(1);
    expect(handover(0, 20)).toBe(1);
  });
});

describe("release", () => {
  it("snaps across from 30% of the way", () => {
    expect(release({ progress: 0.29 })).toBe("closed");
    expect(release({ progress: 0.3 })).toBe("open");
    expect(release({ from: "open", progress: 0.71 })).toBe("open");
    expect(release({ from: "open", progress: 0.69 })).toBe("closed");
  });

  it("snaps across on a flick in its own direction only", () => {
    expect(release({ velocity: 0.46 })).toBe("open");
    expect(release({ velocity: 0.45 })).toBe("closed");
    expect(release({ velocity: -2 })).toBe("closed");
    expect(release({ from: "open", progress: 0.95, velocity: -0.46 })).toBe("closed");
    expect(release({ from: "open", progress: 0.95, velocity: 2 })).toBe("open");
  });

  it("goes by speed, then by the nearer side, once caught in motion", () => {
    const caught = { from: "open", caught: true } as const;
    expect(release({ ...caught, progress: 0.2, velocity: 1 })).toBe("open");
    expect(release({ ...caught, progress: 0.9, velocity: -1 })).toBe("closed");
    expect(release({ ...caught, progress: 0.6 })).toBe("open");
    expect(release({ ...caught, progress: 0.4 })).toBe("closed");
  });

  it("stays open with unsaved moves however it is closed", () => {
    const from = "open" as const;
    expect(release({ from, staged: true, progress: 0.2 })).toBe("blocked");
    expect(release({ from, staged: true, progress: 0.95, velocity: -2 })).toBe("blocked");
    expect(release({ from, staged: true, progress: 0.2, caught: true })).toBe("blocked");
    expect(release({ from, staged: true, progress: 0.95 })).toBe("open");
  });

  it("measures the last moves only, and a finger that rested has no speed", () => {
    const samples = [{ y: 0, t: 0 }, { y: 10, t: 400 }, { y: 30, t: 420 }, { y: 50, t: 440 }];
    expect(releaseVelocity(samples, 445)).toBeCloseTo(1);
    expect(releaseVelocity(samples, 600)).toBe(0);
    expect(releaseVelocity([{ y: 5, t: 1 }], 2)).toBe(0);
    expect(releaseVelocity([], 0)).toBe(0);
  });

  it("settles in 180 to 340ms by the distance left", () => {
    expect(settleDuration(0, T)).toBe(180);
    expect(settleDuration(-T / 2, T)).toBe(260);
    expect(settleDuration(T, T)).toBe(340);
  });
});

/** Just enough page for the drawer: a strip, a main, and a week layer that mounts into it. */
class FakeEl extends EventTarget {
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  classes = new Set<string>();
  classList = { add: (c: string) => this.classes.add(c), remove: (c: string) => this.classes.delete(c) };
  isConnected = true;
  constructor(private readonly bottom = 0) {
    super();
  }
  getBoundingClientRect() {
    return { bottom: this.bottom + offsetIn(this) };
  }
  getAnimations() {
    return [];
  }
  animate() {
    return { finished: page.animation(), cancel: () => undefined };
  }
}
const offsetIn = (el: FakeEl) => Number(/, (-?[\d.]+)px, 0\)/.exec(el.style.transform ?? "")?.[1] ?? 0);

class Page {
  open = false;
  staged = false;
  blocked = 0;
  redraws = 0;
  animation: () => Promise<unknown> = () => Promise.resolve();
  strip!: FakeEl;
  stripPill!: FakeEl;
  stripGrabber!: FakeEl;
  layer: (FakeEl & { sheet: FakeEl; scrim: FakeEl; grabber: FakeEl }) | null = null;
  drawer!: WeekDrawer;
  time = 0;

  mountLayer() {
    const layer = Object.assign(new FakeEl(), { sheet: new FakeEl(SHEET_BOTTOM), scrim: new FakeEl(), grabber: new FakeEl() });
    const parts: Record<string, FakeEl> = { ".sheet": layer.sheet, ".sheet-scrim": layer.scrim, ".drawer-grabber": layer.grabber };
    layer.dataset.sheet = "week";
    this.layer = Object.assign(layer, {
      querySelector: (s: string) => parts[s] ?? null,
      remove: () => {
        layer.grabber.isConnected = false;
        if (this.layer === layer) this.layer = null;
      }
    });
    return layer;
  }

  /** What a redraw does: every element is new. */
  redraw() {
    this.redraws++;
    if (this.stripGrabber) this.stripGrabber.isConnected = false;
    if (this.layer) this.layer.grabber.isConnected = false;
    this.layer = null;
    this.strip = new FakeEl(STRIP_BOTTOM);
    this.stripPill = new FakeEl();
    this.stripGrabber = new FakeEl();
    Object.assign(this.strip, { querySelector: () => this.stripPill });
    if (this.open) this.mountLayer();
    this.drawer.attach();
  }

  start() {
    const page = this;
    const main = {
      insertAdjacentHTML: () => page.mountLayer(),
      get lastElementChild() {
        return page.layer;
      }
    };
    const root = {
      querySelector: (s: string) =>
        ({ ".strip-card": page.strip, ".strip-grabber": page.stripGrabber, main, "[data-sheet]": page.layer, ".drawer-grabber": page.layer?.grabber })[s] ?? null
    };
    this.drawer = createWeekDrawer(root as unknown as HTMLElement, {
      html: () => "drawer",
      ready: () => true,
      staged: () => page.staged,
      commit: (open) => (page.open = open),
      rested: async () => page.redraw(),
      blocked: () => page.blocked++
    });
    this.redraw();
  }

  send(target: FakeEl, type: string, y: number, id = 1) {
    this.time += 16;
    const init = { pointerId: id, clientY: y, button: 0, detail: 1 };
    // Capture on the window first, then the pill, as in a browser. A removed pill never reaches the window.
    const make = () => Object.defineProperties(new Event(type, { cancelable: true }), {
      ...Object.fromEntries(Object.entries(init).map(([k, value]) => [k, { value }])),
      timeStamp: { value: this.time }
    });
    const first = make();
    if (target.isConnected) window.dispatchEvent(first);
    if (!first.defaultPrevented) target.dispatchEvent(make());
    return first;
  }

  /** Slow enough that only the distance decides. */
  drag(target: FakeEl, y: number, dy: number, last: "pointerup" | "pointercancel" | "none" = "pointerup") {
    this.send(target, "pointerdown", y);
    for (let i = 1; i <= 10; i++) this.send(target, "pointermove", y + (dy * i) / 10);
    this.time += 200;
    if (last !== "none") this.send(target, last, last === "pointerup" ? y + dy : 0);
  }
  pullDown(dy: number, last?: "pointerup" | "pointercancel" | "none") {
    this.drag(this.stripGrabber, STRIP_BOTTOM - 10, dy, last);
  }
  pullUp(dy: number, last?: "pointerup" | "pointercancel" | "none") {
    this.drag(this.layer!.grabber, SHEET_BOTTOM - 10, -dy, last);
  }
  get bottomEdge() {
    return this.layer!.sheet.getBoundingClientRect().bottom;
  }
}

let page: Page;
const settled = () => vi.advanceTimersByTimeAsync(700);

describe("drawer under repeated pulls", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    const win = Object.assign(new EventTarget(), {
      matchMedia: () => ({ matches: false }),
      setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms)
    });
    vi.stubGlobal("window", win);
    vi.stubGlobal("document", Object.assign(new EventTarget(), { hidden: false }));
    vi.stubGlobal("getComputedStyle", (el: FakeEl) => ({ transform: el.style.transform || "none" }));
    vi.stubGlobal("DOMMatrixReadOnly", class {
      m42: number;
      constructor(transform: string) {
        this.m42 = offsetIn({ style: { transform } } as unknown as FakeEl);
      }
    });
    page = new Page();
    page.start();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("keeps the bottom edge under the finger both ways, with the strip handed over", async () => {
    page.pullDown(240, "none");
    expect(page.bottomEdge).toBe(STRIP_BOTTOM + 240);
    expect(offsetIn(page.stripPill)).toBe(240);
    expect(page.strip.style.opacity).toBe("0");
    page.send(page.stripGrabber, "pointerup", STRIP_BOTTOM - 10 + 240);
    await settled();
    expect(page.open).toBe(true);
    page.pullUp(100, "none");
    expect(page.bottomEdge).toBe(SHEET_BOTTOM - 100);
  });

  it("never locks up over 20 rounds of spring back, open, cancel and close", async () => {
    for (let round = 0; round < 20; round++) {
      page.pullDown(80);
      await settled();
      expect([round, page.open, page.layer]).toEqual([round, false, null]);
      expect(page.strip.style.opacity).toBe("");
      page.pullDown(60, "pointercancel");
      await settled();
      expect([round, page.open, page.layer]).toEqual([round, false, null]);
      page.pullDown(300);
      await settled();
      expect([round, page.open]).toEqual([round, true]);
      page.pullUp(60, "pointercancel");
      await settled();
      expect([round, page.open]).toEqual([round, true]);
      expect(page.layer!.classes.has("is-scrubbing")).toBe(false);
      page.pullUp(300);
      await settled();
      expect([round, page.open, page.layer]).toEqual([round, false, null]);
    }
  });

  it("does not wait forever for an animation that never reports back", async () => {
    page.animation = () => new Promise(() => undefined);
    for (let round = 0; round < 5; round++) {
      page.pullDown(80);
      await settled();
      expect(page.layer).toBeNull();
      page.pullDown(300);
      await settled();
      expect(page.open).toBe(true);
      page.pullUp(300);
      await settled();
      expect(page.open).toBe(false);
    }
  });

  it("survives a cancelled animation", async () => {
    page.animation = () => Promise.reject(new Error("AbortError"));
    page.pullDown(300);
    await settled();
    page.pullUp(300);
    await settled();
    expect([page.open, page.layer]).toEqual([false, null]);
  });

  it("starts over when a lift never arrived", async () => {
    page.pullDown(200, "none");
    page.drag(page.layer!.grabber, STRIP_BOTTOM + 190, 200);
    await settled();
    expect(page.open).toBe(true);
    page.pullUp(300);
    await settled();
    expect(page.open).toBe(false);
  });

  it("carries a pull on through a redraw", async () => {
    page.pullDown(200, "none");
    const old = page.stripGrabber;
    page.redraw();
    expect(page.bottomEdge).toBe(STRIP_BOTTOM + 200);
    page.send(old, "pointermove", STRIP_BOTTOM - 10 + 300);
    expect(page.bottomEdge).toBe(STRIP_BOTTOM + 300);
    page.time += 200;
    page.send(old, "pointerup", STRIP_BOTTOM - 10 + 300);
    await settled();
    expect(page.open).toBe(true);
  });

  it("can be caught while it is still moving", async () => {
    page.animation = () => new Promise(() => undefined);
    page.pullDown(300);
    // The fake drawer is already at rest, so a push up must close it again.
    page.pullUp(400);
    await settled();
    expect([page.open, page.layer]).toEqual([false, null]);
  });

  it("leaves taps to the click and swallows only the click that ends a pull", async () => {
    page.drag(page.stripGrabber, 220, 7);
    expect(page.layer).toBeNull();
    expect(page.send(page.stripGrabber, "click", 227).defaultPrevented).toBe(false);
    page.pullDown(80);
    expect(page.send(page.layer!.scrim, "click", 300).defaultPrevented).toBe(true);
    await settled();
    page.send(page.stripGrabber, "pointerdown", 220);
    page.send(page.stripGrabber, "pointerup", 220);
    expect(page.send(page.stripGrabber, "click", 220).defaultPrevented).toBe(false);
  });

  it("springs back over unsaved moves and says why", async () => {
    page.pullDown(300);
    await settled();
    page.staged = true;
    page.pullUp(300);
    await settled();
    expect([page.open, page.blocked]).toEqual([true, 1]);
  });

  it("opens and closes without a finger along the same path", async () => {
    void page.drawer.slide("open");
    expect(page.bottomEdge).toBe(SHEET_BOTTOM);
    await settled();
    expect(page.open).toBe(true);
    void page.drawer.slide("closed");
    void page.drawer.slide("closed");
    await settled();
    expect([page.open, page.layer, page.redraws]).toEqual([false, null, 3]);
  });
});

describe("styles", () => {
  const css = readStyles();
  it("keeps the browser from claiming a drag on either pill", () => {
    const rule = css.match(/\.strip-grabber,\s*\.drawer-grabber \{\s*position[^}]*\}/)?.[0];
    expect(rule).toContain("touch-action: none");
  });

  it("clips the moving drawer at the strip card's own edges", () => {
    const frame = css.match(/\.week-layer \.sheet-frame \{[^}]*\}/)?.[0];
    expect(frame).toContain("inset: calc(var(--topbar-h) + 2px) max(14px, calc(50% - 346px)) 0");
    expect(css).toMatch(/\.home-pinned \{[^}]*top: var\(--topbar-h\);[^}]*padding: 2px max\(14px, calc\(50% - 346px\)\) 2px/);
    expect(css).toMatch(/\.week-layer\.is-scrubbing \.sheet-frame \{\s*overflow: hidden/);
  });
});
