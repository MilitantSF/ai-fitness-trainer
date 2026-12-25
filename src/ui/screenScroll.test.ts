import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createScrollReset, type ScrollEnv } from "./screenScroll.ts";
import { readStyles } from "../styles/readStyles.ts";

/** A page with a window offset and three elements that can each hold one. */
function page() {
  const els = [{ scrollTop: 0 }, { scrollTop: 0 }, { scrollTop: 0 }];
  const win = { y: 0 };
  const later: Array<() => void> = [];
  const env: ScrollEnv = { scrollTo: (_x, y) => (win.y = y), scrollers: () => els, afterLayout: (run) => void later.push(run) };
  return {
    env,
    scrollDown: () => {
      win.y = 640;
      els.forEach((e) => (e.scrollTop = 640));
    },
    offsets: () => [win.y, ...els.map((e) => e.scrollTop)],
    flush: () => later.splice(0).forEach((run) => run())
  };
}
const onboarding = (step: number) => ({ tab: "onboarding", onboardingStep: step, settingsSubmenu: "menu" }) as const;
const TOP = [0, 0, 0, 0];

describe("scroll position between screens", () => {
  it("opens every onboarding step at the top: first render, continue, skip and back", () => {
    const p = page();
    const afterRender = createScrollReset(p.env);
    // The browser may restore an old offset before the first render.
    p.scrollDown();
    for (const step of [2, 3, 4, 3, 2, 9]) {
      afterRender(onboarding(step));
      expect(p.offsets(), "step " + step).toEqual(TOP);
      // iOS can put the old offset back while the keyboard closes.
      p.scrollDown();
      p.flush();
      expect(p.offsets(), "step " + step + " after layout").toEqual(TOP);
      p.scrollDown();
    }
  });

  it("keeps the offset when the same step is drawn again, e.g. to show an error or a saved key", () => {
    const p = page();
    const afterRender = createScrollReset(p.env);
    afterRender(onboarding(2));
    p.flush();
    p.scrollDown();
    afterRender(onboarding(2));
    p.flush();
    expect(p.offsets()[0]).toBe(640);
  });

  it("starts each tab and Settings submenu at the top", () => {
    const p = page();
    const afterRender = createScrollReset(p.env);
    for (const [tab, settingsSubmenu] of [["home", "menu"], ["history", "menu"], ["settings", "menu"], ["settings", "data"], ["home", "menu"]] as const) {
      p.scrollDown();
      afterRender({ tab, onboardingStep: 9, settingsSubmenu });
      expect(p.offsets()).toEqual(TOP);
    }
  });

  it("runs after every render", () => {
    const main = readFileSync(new URL("../main.ts", import.meta.url), "utf8");
    expect(main).toMatch(/root\.innerHTML = [\s\S]*?scrollReset\(state\);/);
    expect(main).toContain('history.scrollRestoration = "manual"');
  });
});

describe("bottom bar position", () => {
  const css = readStyles();
  it("is set once, from the viewport bottom, with every page taller than a short iOS viewport", () => {
    const rules = css.match(/^[^{}\n]*\.bottom-nav\b[^{}]*\{[^}]*\}/gm)!;
    expect(rules).toHaveLength(1);
    expect(rules[0]).toMatch(/position: fixed;/);
    expect(rules[0]).toContain("bottom: calc(env(safe-area-inset-bottom) * 0.6 + 10px);");
    expect(css).toContain("min-height: calc(100% + env(safe-area-inset-top));");
  });
});
