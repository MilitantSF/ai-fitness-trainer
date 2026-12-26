import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HandlerContext } from "./handlers/context.ts";
import { wireWeekHandlers } from "./handlers/weekHandlers.ts";
import type { AppState } from "./state.ts";
import { pillGesture } from "./weekCard.ts";

const CLOSED = 170;
const OPEN = 600;

type Listener = (ev: Record<string, unknown>) => void;

/** Just enough of an element. Its animations never report that they finished. */
class FakeEl {
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  attrs = new Map<string, string>();
  classes = new Set<string>();
  parts: Record<string, FakeEl> = {};
  listeners: Record<string, Listener[]> = {};
  running = 0;
  textContent = "";
  size: () => number = () => 100;
  classList = {
    add: (c: string) => void this.classes.add(c),
    remove: (c: string) => void this.classes.delete(c)
  };
  get offsetHeight(): number {
    return this.size();
  }
  addEventListener(type: string, fn: Listener): void {
    (this.listeners[type] ??= []).push(fn);
  }
  fire(type: string, ev: Record<string, unknown> = {}): void {
    this.listeners[type]?.forEach((fn) => fn(ev));
  }
  querySelector(selector: string): FakeEl | null {
    return this.parts[selector] ?? null;
  }
  contains(): boolean {
    return false;
  }
  matches(): boolean {
    return false;
  }
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }
  toggleAttribute(name: string, on: boolean): void {
    if (on) this.attrs.set(name, "");
    else this.attrs.delete(name);
  }
  getBoundingClientRect(): { top: number; bottom: number } {
    return { top: 0, bottom: this.size() };
  }
  focus(): void {}
  animate(): { finished: Promise<never>; cancel: () => void } {
    this.running += 1;
    return { finished: new Promise<never>(() => undefined), cancel: () => void (this.running -= 1) };
  }
}

function page(patch: Partial<AppState> = {}) {
  const state = { weekOpen: false, weekDraft: [], weekMessage: null, ...patch } as unknown as AppState;
  const els: Record<string, FakeEl> = {};
  const root = {
    querySelector: (s: string) => els[s] ?? null,
    querySelectorAll: (s: string) =>
      s.split(", ").flatMap((one) => (els[one] ? [els[one]] : []))
  };
  const draw = () => {
    const card = new FakeEl();
    card.dataset.open = String(Boolean(state.weekOpen));
    const height = () => (card.dataset.open === "true" ? OPEN : CLOSED);
    card.size = height;
    for (const s of [".strip-panel", ".strip-clip", ".strip-views", ".strip-closed", ".strip-open", ".strip-grabber"]) {
      card.parts[s] = new FakeEl();
    }
    card.parts[".strip-panel"]!.size = height;
    Object.assign(els, {
      "[data-week-card]": card,
      '[data-action="toggle-week"]': card.parts[".strip-grabber"],
      '[data-action="open-week"]': new FakeEl(),
      '[data-action="close-week"]': new FakeEl(),
      "[data-week-hint]": new FakeEl()
    });
    if (state.weekDraft?.length) els['[data-action="discard-week"]'] = new FakeEl();
    else delete els['[data-action="discard-week"]'];
  };
  const render = vi.fn(async () => {
    draw();
    wireWeekHandlers(ctx);
  });
  const ctx = { root, state, render } as unknown as HandlerContext;
  draw();
  wireWeekHandlers(ctx);
  const card = () => els["[data-week-card]"]!;
  const pill = () => card().parts[".strip-grabber"]!;
  const touch = (dy: number, dx = 0, el = pill(), cancelable = true) => {
    const preventDefault = vi.fn();
    el.fire("touchstart", { touches: [{ clientX: 195, clientY: 300 }] });
    el.fire("touchend", { changedTouches: [{ clientX: 195 + dx, clientY: 300 + dy }], cancelable, preventDefault });
    return preventDefault;
  };
  const isOpen = () => {
    // What the app believes and what is on screen can never differ.
    expect(card().dataset.open).toBe(String(state.weekOpen));
    expect(pill().attrs.get("aria-expanded") ?? String(state.weekOpen)).toBe(String(state.weekOpen));
    return state.weekOpen;
  };
  return { state, els, render, card, pill, touch, isOpen, tap: (action: string) => els[`[data-action="${action}"]`]!.fire("click") };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", {
    matchMedia: () => ({ matches: false }),
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (id: number) => clearTimeout(id)
  });
  const body = new FakeEl();
  vi.stubGlobal("document", { activeElement: body, body, querySelectorAll: () => [] });
  vi.stubGlobal("getComputedStyle", () => ({ opacity: "1" }));
});
afterEach(() => {
  vi.runAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("pill gesture", () => {
  it("opens on a flick down, closes on a flick up and toggles on a tap", () => {
    expect([25, 300].map((dy) => pillGesture(0, dy))).toEqual(["open", "open"]);
    expect([-25, -300].map((dy) => pillGesture(0, dy))).toEqual(["close", "close"]);
    expect([0, 24, -24].map((dy) => pillGesture(3, dy))).toEqual(["toggle", "toggle", "toggle"]);
    expect(pillGesture(60, 4)).toBeNull();
  });
});

describe("calendar card", () => {
  it("opens and closes in place from the pill, a day tile and the X, without a redraw", () => {
    const p = page();
    p.touch(0);
    expect(p.isOpen()).toBe(true);
    p.touch(0);
    expect(p.isOpen()).toBe(false);
    p.touch(120);
    expect(p.isOpen()).toBe(true);
    p.touch(120);
    expect(p.isOpen()).toBe(true);
    p.touch(-120);
    expect(p.isOpen()).toBe(false);
    p.touch(-120);
    expect(p.isOpen()).toBe(false);
    p.pill().fire("click");
    expect(p.isOpen()).toBe(true);
    p.tap("close-week");
    expect(p.isOpen()).toBe(false);
    p.tap("open-week");
    expect(p.isOpen()).toBe(true);
    expect(p.render).not.toHaveBeenCalled();
  });

  it("claims the touch, so no click follows and toggles it back", () => {
    const p = page();
    expect(p.touch(0)).toHaveBeenCalledOnce();
    expect(p.touch(-90)).toHaveBeenCalledOnce();
  });

  it("still obeys a flick the browser no longer lets it claim, and leaves a tap to its click", () => {
    const p = page();
    p.touch(90, 0, p.pill(), false);
    expect(p.isOpen()).toBe(true);
    p.touch(0, 0, p.pill(), false);
    expect(p.isOpen()).toBe(true);
    p.pill().fire("click");
    expect(p.isOpen()).toBe(false);
  });

  it("answers every one of 200 rapid taps and flicks though no animation ever finishes", () => {
    const p = page();
    for (let i = 0; i < 200; i++) {
      const want = !p.state.weekOpen;
      p.touch(i % 3 === 0 ? 0 : want ? 80 : -80);
      expect(p.isOpen()).toBe(want);
      vi.advanceTimersByTime((i * 37) % 450);
    }
    vi.advanceTimersByTime(1000);
    expect(p.card().classes.has("is-sliding")).toBe(false);
    expect(p.card().style.height).toBe("");
    expect(Object.values(p.card().parts).every((el) => el.running === 0)).toBe(true);
  });

  it("is not stuck by a cancelled, lost or two-finger touch", () => {
    const p = page();
    p.pill().fire("touchstart", { touches: [{ clientX: 1, clientY: 1 }] });
    p.pill().fire("touchcancel");
    p.pill().fire("touchstart", { touches: [{ clientX: 1, clientY: 1 }, { clientX: 9, clientY: 9 }] });
    p.pill().fire("touchend", { changedTouches: [{ clientX: 1, clientY: 200 }], cancelable: true, preventDefault: () => undefined });
    expect(p.isOpen()).toBe(false);
    p.touch(0);
    expect(p.isOpen()).toBe(true);
  });

  it("still answers a touch that began before a redraw", async () => {
    const p = page();
    const old = p.pill();
    await p.render();
    p.touch(90, 0, old);
    expect(p.isOpen()).toBe(true);
  });

  it("keeps staged moves on a tap or flick of the pill and asks to save, while the X discards them", async () => {
    const p = page({ weekOpen: true, weekDraft: [{ from: "2026-12-14", to: "2026-12-15", approved: false }] });
    for (const dy of [0, -90]) {
      p.els["[data-week-hint]"]!.textContent = "";
      p.touch(dy);
      expect(p.isOpen()).toBe(true);
      expect(p.state.weekDraft).toHaveLength(1);
      expect(p.els["[data-week-hint]"]!.textContent).toContain("Save your moves");
    }
    p.tap("discard-week");
    expect(p.state.weekDraft).toEqual([]);
    await vi.advanceTimersByTimeAsync(0);
    expect(p.render).toHaveBeenCalledOnce();
    expect(p.isOpen()).toBe(false);
    p.touch(0);
    expect(p.isOpen()).toBe(true);
  });

  it("switches at once with reduced motion", () => {
    vi.stubGlobal("window", { ...window, matchMedia: () => ({ matches: true }) });
    const p = page();
    p.touch(0);
    expect(p.isOpen()).toBe(true);
    expect(p.card().classes.has("is-sliding")).toBe(false);
  });
});
