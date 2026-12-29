import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

const scope = "https://militantsf.github.io/ai-fitness-trainer/";

function setup() {
  const listeners = new Map<string, (event: unknown) => void>();
  const entries = new Map<string, Response>([
    [new URL("./index.html", scope).href, new Response("original app")]
  ]);
  const keyOf = (key: string | { url: string }) =>
    new URL(typeof key === "string" ? key : key.url, scope).href;
  const state = { offline: false };
  const cache = {
    put: async (key: string, response: Response) => {
      entries.set(keyOf(key), response.clone());
    },
    match: async (key: string) => entries.get(keyOf(key))?.clone()
  };
  const source = readFileSync(new URL("../../public/sw.js", import.meta.url), "utf8")
    .replace("__CACHE_VERSION__", "test")
    .replace("__PRECACHE_MANIFEST__", "[]");
  runInNewContext(source, {
    URL,
    self: {
      location: new URL("sw.js", scope),
      registration: { scope },
      addEventListener: (type: string, listener: (event: unknown) => void) =>
        listeners.set(type, listener)
    },
    caches: {
      open: async () => cache,
      match: async (key: string) => cache.match(key)
    },
    Request: class {
      url: string;
      constructor(url: string) {
        this.url = url;
      }
    },
    fetch: async (request: { url: string }) => {
      if (state.offline) throw new Error("offline");
      const pathname = new URL(request.url).pathname;
      const body = pathname.endsWith("privacy.html")
        ? "privacy page"
        : pathname.endsWith("terms.html")
          ? "terms page"
          : "updated app";
      const response = new Response(body, { status: 200 });
      Object.defineProperty(response, "type", { value: "basic" });
      return response;
    }
  });

  async function navigate(path: string): Promise<string> {
    let result: Promise<Response> | undefined;
    listeners.get("fetch")!({
      request: { method: "GET", mode: "navigate", url: new URL(path, scope).href },
      respondWith: (promise: Promise<Response>) => {
        result = promise;
      }
    });
    if (!result) throw new Error("Navigation was not handled");
    const response = await result;
    // Allow asynchronous app-shell cache writes to finish.
    await new Promise((resolve) => setTimeout(resolve, 0));
    return response.text();
  }

  return { navigate, state };
}

describe("Fitness AI legal pages", () => {
  it.each([
    ["privacy.html", "Privacy Policy — Fitness AI", "privacy page"],
    ["terms.html", "Terms of Service — Fitness AI", "terms page"]
  ])("keeps %s separate from the offline app shell", async (file, title, expected) => {
    const html = readFileSync(new URL(`../../public/${file}`, import.meta.url), "utf8");
    expect(html).toContain(`<title>${title}</title>`);
    expect(html).toContain('href="./"');
    expect(html).toContain("Dec 28, 2026");

    const sw = setup();
    expect(await sw.navigate(file)).toBe(expected);
    expect(await sw.navigate(`${file}?source=test`)).toBe(expected);
    sw.state.offline = true;
    expect(await sw.navigate(file)).toBe(expected);
    expect(await sw.navigate("./")).toBe("original app");
    sw.state.offline = false;
    expect(await sw.navigate("./")).toBe("updated app");
    sw.state.offline = true;
    expect(await sw.navigate("./")).toBe("updated app");
  });
});
