import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

describe("Home branded headings trial", () => {
  const chrome = read("../styles/chrome.css");
  const home = read("../styles/home.css");

  it("bundles the reusable heading font locally with its license", () => {
    const font = readFileSync(new URL("../../public/fonts/inter-tight-headings.woff2", import.meta.url));
    expect(font.subarray(0, 4).toString("ascii")).toBe("wOF2");
    expect(read("../../public/fonts/inter-tight-OFL.txt")).toContain("SIL Open Font License");
    expect(chrome).toContain("inter-tight-headings.woff2");
    expect(chrome).not.toMatch(/https?:\/\/fonts\./);
  });

  it("matches the logo type treatment without a glow", () => {
    const rule = chrome.match(/\.brand-heading \{([^}]*)\}/)?.[1] ?? "";
    expect(rule).toContain("font-weight: 800;");
    expect(rule).toContain("text-transform: uppercase;");
    expect(rule).toContain("letter-spacing: 0.03em;");
    expect(rule).toContain("transform: skewX(-12deg);");
    expect(rule).toContain("text-shadow: none;");
  });

  it("centers the headings and applies the trial only on Home", () => {
    expect(home).toMatch(/\.home-dash \.widget-toggle \{[^}]*grid-template-columns: minmax\(0, 1fr\) auto minmax\(0, 1fr\);/);
    expect(home).toMatch(/\[data-home-pinned\] \.strip-head \{\s*justify-content: center;/);
    expect(read("./homeView.ts")).toContain('class="widget-title brand-heading"');
    expect(read("./weekView.ts").match(/class="brand-heading-detail"/g)).toHaveLength(2);
    const users = readdirSync(new URL(".", import.meta.url))
      .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
      .filter((name) => /brand-heading/.test(read("./" + name)))
      .sort();
    expect(users).toEqual(["homeView.ts", "weekView.ts"]);
  });
});
