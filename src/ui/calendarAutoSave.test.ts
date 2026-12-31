import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { setAppSetting } from "../data/settingsStore.ts";
import { FitnessDb } from "../db/client.ts";
import { DB_NAME } from "../db/schema.ts";
import { loadEquipmentPreset } from "../equipment/homeGymPreset.ts";
import { getOrCreateDailyFixturePlan } from "../plans/fixtures.ts";
import { loadWeekSchedule } from "../plans/schedule.ts";
import { loadWeekBoard } from "../plans/weekMoves.ts";
import { seedParametersAndProfile } from "../parameters/engine.ts";
import { pinClock, unpinClock } from "../test/pinClock.ts";
import type { HandlerContext } from "./handlers/context.ts";
import { runLivePlan } from "./handlers/homeHandlers.ts";
import { wireWeekHandlers } from "./handlers/weekHandlers.ts";
import type { AppState } from "./state.ts";
import { renderWeekCard } from "./weekView.ts";

vi.mock("./handlers/homeHandlers.ts", () => ({ runLivePlan: vi.fn(async () => undefined) }));

const [MON, TUE, WED, THU, FRI, SAT, SUN] = [14, 15, 16, 17, 18, 19, 20].map((n) => "2026-12-" + n) as [
  string, string, string, string, string, string, string
];
type Listener = (ev: Record<string, unknown>) => void;

class El {
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  attrs = new Set<string>();
  parts: Record<string, El> = {};
  lists: Record<string, El[]> = {};
  listeners: Record<string, Listener[]> = {};
  textContent = "";
  hidden = false;
  scrollTop = 0;
  index = 0;
  parent: El | null = null;
  classList = { add() {}, remove() {}, toggle() {} };
  addEventListener(type: string, fn: Listener) { (this.listeners[type] ??= []).push(fn); }
  fire(type: string, ev: Record<string, unknown> = {}) { this.listeners[type]?.forEach((fn) => fn(ev)); }
  click() { this.fire("click"); }
  querySelector(s: string): El | null {
    const parts = s.split(", ");
    for (const p of parts) if (this.parts[p]) return this.parts[p]!;
    return null;
  }
  querySelectorAll(s: string): El[] {
    if (this.lists[s]) return this.lists[s]!;
    const one = this.querySelector(s);
    return one ? [one] : [];
  }
  closest() { return this.parent; }
  contains() { return false; }
  matches() { return false; }
  hasAttribute(n: string) { return this.attrs.has(n); }
  setAttribute() {}
  toggleAttribute() {}
  setPointerCapture() {}
  focus() {}
  cloneNode() { return new El(); }
  removeAttribute() {}
  remove() {}
  append() {}
  getBoundingClientRect() {
    const top = this.index * 60;
    return { top, bottom: top + 50, left: 0, right: 300, width: 300, height: 50 };
  }
}

let factory: IDBFactory;
let db: FitnessDb;

beforeEach(() => {
  vi.mocked(runLivePlan).mockClear();
  const body = new El();
  vi.stubGlobal("window", {
    matchMedia: () => ({ matches: true }),
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (id: number) => clearTimeout(id),
    scrollTo() {}
  });
  vi.stubGlobal("document", { body, activeElement: body, querySelectorAll: () => [] });
});

afterEach(() => {
  db?.close();
  unpinClock();
  vi.unstubAllGlobals();
});

async function page(today = WED, six = false) {
  factory = new IDBFactory();
  db = await FitnessDb.open(DB_NAME, factory);
  pinClock(today);
  await seedParametersAndProfile(db);
  await loadEquipmentPreset(db, "home-gym-1");
  const p = (await db.getAll("profile"))[0]!;
  await db.put("profile", {
    ...p,
    available_days_per_week: six ? 6 : 3,
    preferred_split: six ? "ppl_2x_6" : "ppl_3",
    current_training_day: today
  });
  const state = { db, tab: "home", weekOpen: true, weekMessage: null, notice: null } as unknown as AppState;
  let dom!: ReturnType<typeof make>;
  let html = "";

  const { renderFullWeek } = await import("./weekView.ts");
  function make(board: Awaited<ReturnType<typeof loadWeekBoard>>) {
    const ctx = { today, summaries: new Map(), stretchDates: new Set<string>(), todayAction: { kind: "open" as const } };
    const full = renderFullWeek(board, ctx, { busy: Boolean(state.grokBusy), message: state.weekMessage });
    html = renderWeekCard(board.days.map((d) => d.day), ctx, { open: Boolean(state.weekOpen), full });
    const root = new El();
    const card = new El();
    const boardEl = new El();
    const pill = new El();
    const confirm = new El();
    const scroll = new El();
    card.dataset.open = String(Boolean(state.weekOpen));
    Object.assign(card.parts, {
      ".strip-grabber": pill, ".strip-panel": new El(), ".strip-closed": new El(), ".strip-open": new El()
    });
    const encoded = full.match(/data-week-moves="([^"]*)"/)![1]!;
    boardEl.dataset.weekMoves = encoded.replace(/&quot;/g, '"').replace(/&#39;/g, "'")
      .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
    boardEl.parent = card;
    const days: Record<string, El> = {};
    const cards = board.days.map(({ day }, i) => {
      const el = new El();
      el.index = i;
      el.dataset.weekDay = day.date;
      el.dataset.weekLabel = day.day_label;
      const tag = full.match(new RegExp('<button[^>]*data-week-day="' + day.date + '"[^>]*>'))![0];
      if (tag.includes(" data-draggable")) el.attrs.add("data-draggable");
      if (tag.includes(" data-droppable")) el.attrs.add("data-droppable");
      days[day.date] = el;
      root.parts['[data-week-day="' + day.date + '"]'] = el;
      return el;
    });
    const approve = new El();
    const cancel = new El();
    confirm.hidden = true;
    Object.assign(confirm.parts, { "[data-week-confirm-text]": new El(), "[data-week-cancel]": cancel });
    Object.assign(boardEl.parts, {
      "[data-week-hint]": new El(), "[data-week-confirm]": confirm,
      "[data-week-cancel]": cancel, "[data-week-approve]": approve
    });
    boardEl.lists["[data-week-day]"] = cards;
    Object.assign(root.parts, {
      "[data-week-card]": card, "[data-week-board]": boardEl, ".week-scroll": scroll,
      '[data-action="toggle-week"]': pill
    });
    return { root, card, boardEl, pill, confirm, days, approve, cancel };
  }

  async function draw() {
    dom = make(await loadWeekBoard(state.db, today));
    wireWeekHandlers(handler);
  }
  const render = vi.fn(async () => draw());
  const handler = { state, render, get root() { return dom.root; } } as unknown as HandlerContext;
  await draw();
  render.mockClear();

  const settled = async () => {
    await vi.waitFor(() => expect(render).toHaveBeenCalled());
    await render.mock.results.at(-1)?.value;
    await new Promise((r) => setTimeout(r, 10));
    render.mockClear();
  };
  return {
    state,
    get dom() { return dom; },
    get html() { return html; },
    render,
    settled,
    async tap(from: string, to: string) {
      dom.days[from]!.click();
      dom.days[to]!.click();
    },
    drag(from: string, to: string) {
      const src = dom.days[from]!;
      const dst = dom.days[to]!;
      const ev = { pointerId: 1, isPrimary: true, button: 0, preventDefault() {} };
      src.fire("pointerdown", { ...ev, clientX: 20, clientY: src.index * 60 + 10 });
      src.fire("pointermove", { ...ev, clientX: 20, clientY: dst.index * 60 + 10 });
      src.fire("pointerup", { ...ev, clientX: 20, clientY: dst.index * 60 + 10 });
    }
  };
}

const week = async (day = WED) =>
  Object.fromEntries((await loadWeekSchedule(db, day)).days.map((d) => [d.date, d.day_kind === "rest" ? "rest" : d.day_label]));

describe("calendar moves save immediately", () => {
  it("saves a drag without confirmation and shows the moved day after closing and reopening the database", async () => {
    const p = await page();
    const initial = await week();
    expect(initial[WED]).not.toBe("rest");
    await getOrCreateDailyFixturePlan(db, WED);
    const oldPlan = (await db.getByIndex("workout_plans", "date", WED))[0]!;

    p.drag(WED, THU);
    await p.settled();

    expect((await week())[THU]).toBe(initial[WED]);
    expect((await week())[WED]).toBe(initial[THU]);
    const overrides = await db.getAll("user_day_overrides");
    expect(overrides.filter((o) => o.status === "active").map((o) => [o.kind, o.date]).sort())
      .toEqual([["moved_day", WED], ["moved_day", THU]]);
    expect((await db.get("workout_plans", oldPlan.id!))!.state).toBe("skipped");
    expect(p.state.notice?.text).toContain("Week saved.");
    expect(p.state.weekOpen).toBe(true);
    expect(p.html).not.toMatch(/save-week|discard-week|close-week|week-actions|is-staged/);

    // The bottom anchor pill is the way to close the expanded calendar.
    p.dom.pill.click();
    expect(p.state.weekOpen).toBe(false);
    expect(p.dom.card.dataset.open).toBe("false");

    db.close();
    db = await FitnessDb.open(DB_NAME, factory);
    const reloaded = await loadWeekBoard(db, WED);
    expect(reloaded.days.find((d) => d.day.date === THU)!.day.day_label).toBe(initial[WED]);
    expect(await db.getAll("user_day_overrides")).toHaveLength(2);
    expect(runLivePlan).not.toHaveBeenCalled();
  });

  it("saves each tap-to-move separately, including a missed workout moved forward", async () => {
    const p = await page();
    await p.tap(MON, THU);
    await p.settled();
    expect((await week())[MON]).toBe("rest");
    expect((await week())[THU]).toContain("Push");
    const missedMoved = (await week())[THU];

    await p.tap(THU, SUN); if (!p.dom.confirm.hidden) p.dom.approve.click();
    await p.settled();
    expect((await week())[THU]).toBe("rest");
    expect((await week())[SUN]).toBe(missedMoved);

    p.dom.pill.fire("touchstart", { touches: [{ clientX: 100, clientY: 300 }] });
    p.dom.pill.fire("touchend", {
      changedTouches: [{ clientX: 100, clientY: 200 }], cancelable: true, preventDefault() {}
    });
    expect(p.state.weekOpen).toBe(false);
    expect((await week())[SUN]).toBe(missedMoved);
  });

  it("blocks a move when the days became locked, shows why and leaves the week unchanged", async () => {
    const p = await page();
    const initial = await week();
    pinClock(FRI);
    p.drag(WED, THU);
    await p.settled();

    expect(p.state.weekMessage).toBe("That day is locked, so this workout can't move there.");
    expect(p.html).toContain("That day is locked, so this workout can&#39;t move there.");
    expect(await week()).toEqual(initial);
    expect(await db.getAll("user_day_overrides")).toEqual([]);

    // The calendar itself offers no drop onto a past day for a missed workout.
    pinClock(WED);
    db.close();
    const q = await page();
    q.drag(MON, TUE);
    await new Promise((r) => setTimeout(r, 10));
    expect(q.render).not.toHaveBeenCalled();
    expect(await db.getAll("user_day_overrides")).toEqual([]);
  });

  it("does not save a move while a workout plan is being built", async () => {
    const p = await page();
    const initial = await week();
    p.state.grokBusy = true;
    await p.tap(WED, THU);
    await p.settled();
    expect(p.state.weekMessage).toBe("Your workout is being built. You can move days in a moment.");
    expect(await week()).toEqual(initial);
    expect(await db.getAll("user_day_overrides")).toEqual([]);
  });

  it("keeps the spacing warning and saves immediately once that warning is approved", async () => {
    const p = await page(MON, true);
    const initial = await week(MON);
    p.drag(MON, TUE);
    expect(p.dom.confirm.hidden).toBe(false);
    expect(p.dom.confirm.parts["[data-week-confirm-text]"]!.textContent).toContain("Not recommended");
    expect(await db.getAll("user_day_overrides")).toEqual([]);
    p.dom.cancel.click();
    expect(await week(MON)).toEqual(initial);

    p.drag(MON, TUE);
    p.dom.approve.click();
    await p.settled();
    expect((await week(MON))[TUE]).toBe(initial[MON]);
    expect((await loadWeekSchedule(db, MON)).approvedGaps.length).toBeGreaterThan(0);
  });

  it("rebuilds today's live plan only when the saved move leaves a workout on today", async () => {
    const p = await page(THU);
    await setAppSetting(db, "app_mode", "live");
    p.drag(FRI, SAT);
    await p.settled();
    expect(runLivePlan).not.toHaveBeenCalled();

    p.drag(MON, THU);
    await p.settled();
    expect(runLivePlan).toHaveBeenCalledTimes(1);
    expect(p.state.weekOpen).toBe(true);
  });
});
