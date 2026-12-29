import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";

function collectDistFiles(dir: string, root: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const fullPath = join(dir, entry);
    const stat = statSync(fullPath);
    if (stat.isDirectory()) {
      results.push(...collectDistFiles(fullPath, root));
    } else {
      const rel = relative(root, fullPath).split("\\").join("/");
      if (rel === "sw.js" || rel.endsWith(".map")) {
        continue;
      }
      results.push(`./${rel}`);
    }
  }
  return results.sort();
}

function pwaPrecachePlugin(): Plugin {
  let outDir = "dist";
  return {
    name: "pwa-precache-manifest",
    configResolved(config) {
      outDir = config.build.outDir;
    },
    closeBundle() {
      const swPath = join(outDir, "sw.js");
      let template: string;
      try {
        template = readFileSync(swPath, "utf-8");
      } catch {
        return;
      }

      const files = collectDistFiles(outDir, outDir);
      const urls = ["./", ...files];
      const hash = createHash("sha256");
      for (const file of files) {
        const content = readFileSync(join(outDir, file.slice(2)));
        hash.update(file);
        hash.update(content);
      }
      const version = hash.digest("hex").slice(0, 12);

      const builtSw = template
        .replace("__CACHE_VERSION__", version)
        .replace("__PRECACHE_MANIFEST__", JSON.stringify(urls, null, 2));

      writeFileSync(swPath, builtSw, "utf-8");
    }
  };
}

export default defineConfig({
  base: "./",
  plugins: [pwaPrecachePlugin()],
  build: {
    outDir: "dist",
    sourcemap: true
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "cloudflare-worker/**/*.test.ts"]
  }
});
