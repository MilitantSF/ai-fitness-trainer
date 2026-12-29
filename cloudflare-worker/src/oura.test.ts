import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { type Env } from "./index.ts";

const ORIGIN = "https://militantsf.github.io";
const BASE = "https://relay.example.workers.dev";

describe("Oura proxy", () => {
  const kv = {
    get: vi.fn(async () => null),
    put: vi.fn(async () => {}),
    delete: vi.fn(async () => {})
  };
  const env: Env = { HEALTH_SYNC_KV: kv, ALLOWED_ORIGIN: ORIGIN, SYNC_TOKENS: "relay-test-token" };
  const upstream = vi.fn<typeof fetch>();

  function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", ...headers }
    });
  }

  function call(path: string, init: RequestInit = {}): Promise<Response> {
    return worker.fetch(new Request(BASE + path, init), env);
  }

  function post(body: string, headers: Record<string, string> = {}): Promise<Response> {
    return call("/oura/token", {
      method: "POST",
      headers: { Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded", ...headers },
      body
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    upstream.mockReset();
    upstream.mockImplementation(async () => json({ ok: true }));
    vi.stubGlobal("fetch", upstream);
  });

  afterEach(() => {
    expect(kv.get).not.toHaveBeenCalled();
    expect(kv.put).not.toHaveBeenCalled();
    expect(kv.delete).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([
    "grant_type=authorization_code&code=abc&client_id=client&redirect_uri=https%3A%2F%2Fexample.com%2F&code_verifier=verifier",
    "grant_type=refresh_token&refresh_token=refresh&client_id=client",
    ""
  ])("forwards token request %j and returns Oura's response", async (body) => {
    const payload = '{ "access_token": "new-access", "refresh_token": "new-refresh", "expires_in": 3600 }';
    upstream.mockResolvedValueOnce(new Response(payload, { status: 200 }));
    const response = await post(body, { Authorization: "Bearer not-forwarded", Cookie: "private=1" });

    expect(upstream).toHaveBeenCalledTimes(1);
    const [target, init] = upstream.mock.calls[0]!;
    expect(String(target)).toBe("https://api.ouraring.com/oauth/token");
    expect(init?.method).toBe("POST");
    expect(init?.body).toBe(body);
    expect(Object.fromEntries(new Headers(init?.headers))).toEqual({
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded"
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(payload);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Content-Type")).toContain("application/json");
  });

  it("passes through Oura token errors with their original status and body", async () => {
    upstream.mockResolvedValueOnce(json({ status: 400, title: "Bad Request" }, 400));
    const response = await post("");
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ status: 400, title: "Bad Request" });
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });

  it("enforces the 64 KB form body limit", async () => {
    const prefix = "grant_type=refresh_token&refresh_token=";
    const exact = prefix + "a".repeat(64 * 1024 - prefix.length);
    expect((await post(exact)).status).toBe(200);
    expect(upstream).toHaveBeenCalledTimes(1);

    const tooBig = await post(exact + "a");
    expect(tooBig.status).toBe(413);
    expect(tooBig.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);

    const declared = await post(prefix, { "Content-Length": String(64 * 1024 + 1) });
    expect(declared.status).toBe(413);
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("rejects unsupported content types, grants, and methods", async () => {
    expect((await post("{}", { "Content-Type": "application/json" })).status).toBe(415);
    expect((await post("grant_type=client_credentials")).status).toBe(400);
    expect((await post("grant_type=refresh_token&grant_type=client_credentials")).status).toBe(400);
    expect((await call("/oura/token", { method: "GET" })).status).toBe(405);
    expect((await call("/oura/v2/usercollection/sleep", { method: "POST" })).status).toBe(405);
    expect(upstream).not.toHaveBeenCalled();
  });

  it.each(["daily_readiness", "daily_sleep", "sleep", "daily_activity", "daily_stress", "heartrate", "personal_info"])(
    "forwards allowed collection %s with its query and Oura bearer token",
    async (endpoint) => {
      const logs = [
        vi.spyOn(console, "log"),
        vi.spyOn(console, "error"),
        vi.spyOn(console, "warn"),
        vi.spyOn(console, "info"),
        vi.spyOn(console, "debug")
      ];
      upstream.mockResolvedValueOnce(json({ data: [{ day: "2026-12-28" }], next_token: "next" }));
      const query = new URLSearchParams([
        ["start_date", "2026-12-01"],
        ["end_date", "2026-12-28"],
        ["next_token", "a+b/c=&?"]
      ]);
      const response = await call("/oura/v2/usercollection/" + endpoint + "?" + query.toString(), {
        headers: { Origin: ORIGIN, Authorization: "Bearer oura-test-token", Cookie: "private=1" }
      });

      expect(upstream).toHaveBeenCalledTimes(1);
      const [target, init] = upstream.mock.calls[0]!;
      const url = new URL(String(target));
      expect(url.origin + url.pathname).toBe("https://api.ouraring.com/v2/usercollection/" + endpoint);
      expect(Array.from(url.searchParams)).toEqual(Array.from(query));
      expect(init?.method).toBe("GET");
      expect(Object.fromEntries(new Headers(init?.headers))).toEqual({
        accept: "application/json",
        authorization: "Bearer oura-test-token"
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ data: [{ day: "2026-12-28" }], next_token: "next" });
      expect(response.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      for (const log of logs) expect(log).not.toHaveBeenCalled();
    }
  );

  it.each([
    "/oura/v2/usercollection/invalid_path",
    "/oura/v2/usercollection/workout",
    "/oura/v2/usercollection/",
    "/oura/v2/usercollection/sleep/",
    "/oura/v2/usercollection/sleep/extra",
    "/oura/v2/usercollection/SLEEP",
    "/oura/v2/usercollection/%73leep",
    "/oura/v2/usercollection/sleep%2F..%2Fworkout",
    "/oura/v2/usercollection/https:%2F%2Fexample.com",
    "/oura/v2/usercollection/constructor",
    "/oura/v2/usercollection/__proto__",
    "/oura/oauth/revoke",
    "/oura"
  ])("rejects non-allowlisted path %s with 404", async (path) => {
    const response = await call(path, { headers: { Origin: ORIGIN, Authorization: "Bearer oura-test-token" } });
    expect(response.status).toBe(404);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(upstream).not.toHaveBeenCalled();
  });

  it("cannot redirect the proxy to another host through query parameters", async () => {
    await call("/oura/v2/usercollection/personal_info?url=https%3A%2F%2Fexample.com", {
      headers: { Authorization: "Bearer oura-test-token" }
    });
    const target = new URL(String(upstream.mock.calls[0]![0]));
    expect(target.origin).toBe("https://api.ouraring.com");
    expect(target.pathname).toBe("/v2/usercollection/personal_info");
  });

  it.each([null, "", "Bearer", "Bearer ", "Basic abc", "oura-test-token", "Bearer a b"])(
    "requires a bearer token for collection requests (%j)",
    async (authorization) => {
      const headers: Record<string, string> = { Origin: ORIGIN };
      if (authorization !== null) headers.Authorization = authorization;
      const response = await call("/oura/v2/usercollection/sleep", { headers });
      expect(response.status).toBe(401);
      expect(response.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
      expect(upstream).not.toHaveBeenCalled();
    }
  );

  it("preserves collection error status, JSON, and retry information", async () => {
    upstream.mockResolvedValueOnce(json({ detail: "Too many requests" }, 429, { "Retry-After": "12" }));
    const limited = await call("/oura/v2/usercollection/sleep", {
      headers: { Origin: ORIGIN, Authorization: "Bearer oura-test-token" }
    });
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ detail: "Too many requests" });
    expect(limited.headers.get("Retry-After")).toBe("12");
    expect(limited.headers.get("Access-Control-Expose-Headers")).toBe("Retry-After");

    upstream.mockResolvedValueOnce(json({ detail: "Unauthorized" }, 401));
    const denied = await call("/oura/v2/usercollection/sleep", {
      headers: { Origin: ORIGIN, Authorization: "Bearer oura-test-token" }
    });
    expect(denied.status).toBe(401);
    expect(await denied.json()).toEqual({ detail: "Unauthorized" });
  });

  it("does not follow upstream redirects or expose network error details", async () => {
    upstream.mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: "https://example.com" } }));
    const redirected = await post("");
    expect(redirected.status).toBe(502);
    expect(redirected.headers.get("Location")).toBeNull();
    expect(upstream.mock.calls[0]![1]?.redirect).toBe("manual");

    upstream.mockRejectedValueOnce(new TypeError("failure involving oura-test-token"));
    const failed = await call("/oura/v2/usercollection/sleep", {
      headers: { Origin: ORIGIN, Authorization: "Bearer oura-test-token" }
    });
    expect(failed.status).toBe(502);
    expect(await failed.text()).not.toContain("oura-test-token");
    expect(failed.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
    expect(failed.headers.get("Cache-Control")).toBe("no-store");
  });

  it.each([ORIGIN, "http://localhost:5173", "http://127.0.0.1:4173"])(
    "answers preflight for allowed origin %s",
    async (origin) => {
      const sync = await call("/sync", { method: "OPTIONS", headers: { Origin: origin } });
      for (const path of ["/oura/token", "/oura/v2/usercollection/daily_readiness"]) {
        const response = await call(path, {
          method: "OPTIONS",
          headers: {
            Origin: origin,
            "Access-Control-Request-Method": path === "/oura/token" ? "POST" : "GET",
            "Access-Control-Request-Headers": "Authorization, Content-Type"
          }
        });
        expect(response.status).toBe(204);
        expect(response.headers.get("Access-Control-Allow-Origin")).toBe(origin);
        expect(response.headers.get("Access-Control-Allow-Headers")).toBe("Authorization, Content-Type");
        expect(Object.fromEntries(response.headers)).toEqual(Object.fromEntries(sync.headers));
      }
      expect(upstream).not.toHaveBeenCalled();
    }
  );

  it("rejects disallowed origins", async () => {
    const origin = "https://evil.example";
    for (const path of ["/oura/token", "/oura/v2/usercollection/sleep"]) {
      const preflight = await call(path, { method: "OPTIONS", headers: { Origin: origin } });
      expect(preflight.status).toBe(403);
      expect(preflight.headers.get("Access-Control-Allow-Origin")).toBeNull();
    }
    expect((await post("", { Origin: origin })).status).toBe(403);
    const response = await call("/oura/v2/usercollection/sleep", {
      headers: { Origin: origin, Authorization: "Bearer oura-test-token" }
    });
    expect(response.status).toBe(403);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(upstream).not.toHaveBeenCalled();
  });
});
