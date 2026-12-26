import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { resizePlan } from "./widgetMotion.ts";

const styles = (name: string) => readFileSync(new URL(`../styles/${name}.css`, import.meta.url), "utf8");

describe("Home widget resize", () => {
  it("opens from the old height and place, and lands with no offset", () => {
    expect(resizePlan({ top: 400, height: 180 }, { top: 300, height: 320 }, 180)).toEqual({
      shrinks: false,
      glide: 100,
      edge: [-140, 0]
    });
  });

  it("closes inside a copy of the old widget, down to the new height", () => {
    expect(resizePlan({ top: 200, height: 400 }, { top: 200, height: 46 }, 400)).toEqual({
      shrinks: true,
      glide: 0,
      edge: [0, -354]
    });
  });

  it("carries on from what is on screen when tapped again mid-resize", () => {
    // Opening had reached 260 of 400 when the second tap came.
    const back = resizePlan({ top: 200, height: 260 }, { top: 200, height: 180 }, 400);
    expect(400 + back.edge[0]).toBe(260);
    expect(400 + back.edge[1]).toBe(180);
    // Closing had reached 120 when it was opened again, so it grows from there.
    const again = resizePlan({ top: 230, height: 120 }, { top: 200, height: 400 }, 400);
    expect(again).toEqual({ shrinks: false, glide: 30, edge: [-280, 0] });
  });

  it("moves the opening widget's bottom edge exactly as far as the widget below it", () => {
    const health = resizePlan({ top: 200, height: 180 }, { top: 200, height: 400 }, 180);
    const strength = resizePlan({ top: 392, height: 170 }, { top: 612, height: 46 }, 170);
    expect(health.edge[0]).toBe(strength.glide);
  });
});

describe("Calendar card slide", () => {
  it("carries the pill from the compact edge to the full one, and back from wherever it was", () => {
    const at = (from: number, to: number, full: number) => resizePlan({ top: 0, height: from }, { top: 0, height: to }, full).edge;
    expect(at(170, 600, 170)).toEqual([-430, 0]);
    expect(at(600, 170, 600)).toEqual([0, -430]);
    // Tapped again at 400 on the way up or down.
    expect(at(400, 170, 600)).toEqual([-200, -430]);
    expect(at(400, 600, 600)).toEqual([-200, 0]);
  });

  it("never waits for an animation, holds a pointer or follows a finger", () => {
    const source = ["widgetMotion.ts", "weekCard.ts", "handlers/weekHandlers.ts"]
      .map((f) => readFileSync(new URL(f, import.meta.url), "utf8"));
    expect(source[0]!.slice(source[0]!.indexOf("export function slideWeekCard"))).not.toMatch(/finished|onfinish|Promise/);
    expect(source.slice(1).join("")).not.toMatch(/setPointerCapture|touchmove|pointermove|\.finished/);
  });
});

describe("Animation cost", () => {
  it("moves only transform and opacity in Home, calendar, workout and sheet keyframes", () => {
    let checked = 0;
    for (const file of ["home", "calendar", "workout", "overlays"]) {
      for (const [, name, body] of styles(file).matchAll(/@keyframes ([\w-]+) \{([\s\S]*?)\n\}/g)) {
        for (const [, prop] of body!.matchAll(/^\s{4}([a-z-]+):/gm)) {
          expect(["transform", "opacity"], `${file} ${name}`).toContain(prop);
          checked += 1;
        }
      }
    }
    expect(checked).toBeGreaterThan(20);
  });

  it("never transitions a size, spacing or shadow on Home", () => {
    const transitions = Array.from(styles("home").matchAll(/transition:([^;]+);/g)).map((m) => m[1]!.trim());
    expect(transitions).toHaveLength(1);
    expect(transitions[0]).toMatch(/^transform /);
    expect(styles("home")).not.toMatch(/grid-template-rows: [01]fr/);
  });
});
