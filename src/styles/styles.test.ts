import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("stylesheet split", () => {
  const barrel = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
  const imports = [...barrel.matchAll(/@import "\.\/styles\/(.+?)";/g)].map((m) => m[1]!);

  it("imports every file in src/styles exactly once and holds no rules itself", () => {
    const files = readdirSync(new URL(".", import.meta.url)).filter((f) => f.endsWith(".css"));
    expect([...imports].sort()).toEqual(files.sort());
    expect(barrel).not.toContain("{");
  });

  it("keeps the order the cascade depends on", () => {
    expect(imports.slice(0, 6)).toEqual(["tokens.css", "base.css", "components.css", "controls.css", "overlays.css", "notices.css"]);
    expect(imports.indexOf("history.css")).toBeGreaterThan(imports.indexOf("workout.css"));
    expect(imports.at(-1)).toBe("motion.css");
  });
});
