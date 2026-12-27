import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

describe("Kinetic F brand", () => {
  it("renders the baseline-aligned B1 Kinetic F as the F in FITNESS with an accessible Fitness AI name", () => {
    const main = read("../main.ts");
    expect(main).toContain('<h1 class="brand-lockup" aria-label="Fitness AI">');
    expect(main).toContain('class="brand-kinetic"');
    expect(main).toContain('viewBox="4.755 4.5 23.389 23"');
    expect(main).toContain('<span class="brand-fit" aria-hidden="true">ITNESS</span>');
    expect(main).toContain('<span class="brand-ai" aria-hidden="true">AI</span>');
    expect(main).not.toContain(">FITNESS</span>");
    const css = read("../styles/chrome.css");
    expect(css).toMatch(/\.brand-kinetic \{[^}]*height: 18\.48px;/);
    expect(css).toMatch(/\.brand-kinetic \{[^}]*margin-right: -5\.85px;/);
    expect(css).toMatch(/\.brand-fit \{[^}]*transform: skewX\(-12deg\);/);
    expect(css).toContain("inter-tight-itness.woff");
    // The old faint barbell watermark behind the plain title is gone.
    expect(main).not.toContain("brand-watermark");
    expect(main).not.toContain("<h1>Fitness AI</h1>");
    // Three strokes: two white, one ice-cyan middle bar.
    const svg = main.slice(main.indexOf('class="brand-kinetic"'), main.indexOf("</svg>", main.indexOf('class="brand-kinetic"')));
    expect(svg.match(/<path /g)).toHaveLength(3);
    expect(svg).toContain("skewX(-12)");
  });

  it("points the manifest, touch icon, favicon, and launch images at the Kinetic F icons", () => {
    const manifest = JSON.parse(read("../../public/manifest.webmanifest"));
    expect(manifest.icons.map((i: { src: string }) => i.src)).toEqual([
      "./icon-192.png?v=kinetic-f",
      "./icon-512.png?v=kinetic-f",
      "./icon-512-maskable.png?v=kinetic-f"
    ]);
    const html = read("../../index.html");
    expect(html).toContain('rel="apple-touch-icon" href="./apple-touch-icon.png?v=kinetic-f"');
    expect(html).toContain('rel="icon" type="image/png" sizes="192x192" href="./icon-192.png?v=kinetic-f"');
  });

  it("ships full-bleed opaque square icons at the required sizes", () => {
    const expected: Record<string, number> = {
      "apple-touch-icon.png": 180,
      "icon-192.png": 192,
      "icon-512.png": 512,
      "icon-512-maskable.png": 512
    };
    for (const [file, size] of Object.entries(expected)) {
      const png = readFileSync(new URL(`../../public/${file}`, import.meta.url));
      expect(png.subarray(1, 4).toString("ascii"), file).toBe("PNG");
      expect(png.readUInt32BE(16), `${file} width`).toBe(size);
      expect(png.readUInt32BE(20), `${file} height`).toBe(size);
      // Colour type 2 = truecolour without alpha, so iOS never sees transparent corners.
      expect(png[25], `${file} colour type`).toBe(2);
    }
  });
});
