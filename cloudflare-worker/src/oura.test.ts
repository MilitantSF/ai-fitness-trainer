import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { type Env } from "./index.ts";

const ORIGIN = "https://militantsf.github.io";
const BASE = "https://relay.example.workers.dev";

describe("Oura proxy", () => {
  const store = new Map<string, string>();
  const kv = {
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    put: vi.fn(async (key: string, value: string) => {
      store.set(key, value);
    }),
    delete: vi.fn(async (key: string) => {
      store.delete(key);
    })
  };
  let env: Env = { HEALTH_SYNC_KV: kv, ALLOWED_ORIGIN: ORIGIN, SYNC_TOKENS: "relay-test-token" };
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
    store.clear();
    env = { HEALTH_SYNC_KV: kv, ALLOWED_ORIGIN: ORIGIN, SYNC_TOKENS: "relay-test-token" };
    upstream.mockReset();
    upstream.mockImplementation(async () => json({ ok: true }));
    vi.stubGlobal("fetch", upstream);
  });

  afterEach(() => {
    // Token requests may read the relay-held Oura secret, but never write or delete.
    for (const [key] of kv.get.mock.calls as unknown as [string][]) {
      expect(["config:oura_client_secret"]).toContain(key);
    }
    expect(kv.put).not.toHaveBeenCalled();
    expect(kv.delete).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([
    "grant_type=authorization_code&code=abc&client_id=client&redirect_uri=https%3A%2F%2Fexample.com%2F&code_verifier=verifier&client_secret=caller-secret",
    "grant_type=refresh_token&refresh_token=refresh&client_id=client&client_secret=caller-secret",
    ""
  ])("forwards token request %j unchanged when no relay secret is configured and returns Oura's response", async (body) => {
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
    store.set("config:oura_client_secret", "relay-held-secret");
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

async function sha256Hex(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

describe("Oura client secret injection and one-time setup", () => {
  const store = new Map<string, string>();
  const kv = {
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    put: vi.fn(async (key: string, value: string) => {
      store.set(key, value);
    }),
    delete: vi.fn(async (key: string) => {
      store.delete(key);
    })
  };
  let env: Env;
  const upstream = vi.fn<typeof fetch>();
  const SETUP_TOKEN = "a1".repeat(32);
  const OTHER_TOKEN = "b2".repeat(32);
  const SECRET = "oura-client-secret-value";

  function call(path: string, init: RequestInit = {}, useEnv: Env = env): Promise<Response> {
    return worker.fetch(new Request(BASE + path, init), useEnv);
  }

  function postToken(body: string): Promise<Response> {
    return call("/oura/token", {
      method: "POST",
      headers: { Origin: ORIGIN, "Content-Type": "application/x-www-form-urlencoded" },
      body
    });
  }

  function postSetup(fields: Record<string, string>, headers: Record<string, string> = {}): Promise<Response> {
    return call("/oura/setup", {
      method: "POST",
      // A browser form post from the relay's own page carries the relay origin.
      headers: { Origin: BASE, "Content-Type": "application/x-www-form-urlencoded", ...headers },
      body: new URLSearchParams(fields).toString()
    });
  }

  async function seedSetupToken(token = SETUP_TOKEN): Promise<void> {
    store.set("setup:oura_secret_hash", await sha256Hex(token));
  }

  function forwardedParams(): URLSearchParams {
    expect(upstream).toHaveBeenCalledTimes(1);
    const [target, init] = upstream.mock.calls[0]!;
    expect(String(target)).toBe("https://api.ouraring.com/oauth/token");
    return new URLSearchParams(String(init?.body));
  }

  function expectSetupHeaders(response: Response): void {
    expect(response.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(response.headers.get("X-Frame-Options")).toBe("DENY");
    expect(response.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
    expect(response.headers.get("Content-Security-Policy")).toContain("form-action 'self'");
  }

  beforeEach(() => {
    vi.clearAllMocks();
    store.clear();
    env = { HEALTH_SYNC_KV: kv, ALLOWED_ORIGIN: ORIGIN, SYNC_TOKENS: "relay-test-token" };
    upstream.mockReset();
    upstream.mockImplementation(async () => new Response(JSON.stringify({ access_token: "a" }), { status: 200 }));
    vi.stubGlobal("fetch", upstream);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe("POST /oura/token secret injection", () => {
    const grants = [
      ["authorization_code", "grant_type=authorization_code&code=abc&client_id=client&redirect_uri=https%3A%2F%2Fapp%2F&code_verifier=verifier"],
      ["refresh_token", "grant_type=refresh_token&refresh_token=refresh&client_id=client"]
    ] as const;

    it.each(grants)("injects env.OURA_CLIENT_SECRET on the %s grant", async (_grant, body) => {
      env = { ...env, OURA_CLIENT_SECRET: "  env-held-secret  " };
      store.set("config:oura_client_secret", "kv-held-secret");
      const response = await postToken(body);
      expect(response.status).toBe(200);
      const params = forwardedParams();
      expect(params.get("client_secret")).toBe("env-held-secret");
      for (const [key, value] of new URLSearchParams(body)) expect(params.get(key)).toBe(value);
      expect(kv.get).not.toHaveBeenCalled();
    });

    it.each(grants)("injects the KV secret on the %s grant and overrides a caller-supplied secret", async (_grant, body) => {
      store.set("config:oura_client_secret", "kv-held-secret");
      const response = await postToken(body + "&client_secret=caller-secret");
      expect(response.status).toBe(200);
      const params = forwardedParams();
      expect(params.getAll("client_secret")).toEqual(["kv-held-secret"]);
      expect(kv.get).toHaveBeenCalledWith("config:oura_client_secret");
      expect(await response.text()).not.toContain("kv-held-secret");
    });

    it.each(grants)("returns 503 on the %s grant when no secret is configured and none is sent", async (_grant, body) => {
      const response = await postToken(body);
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({
        ok: false,
        error: "Oura client secret is not configured on the relay yet."
      });
      expect(response.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
      expect(upstream).not.toHaveBeenCalled();
    });

    it("forwards an empty probe body unchanged even when no secret is configured", async () => {
      const response = await postToken("");
      expect(response.status).toBe(200);
      expect(upstream.mock.calls[0]![1]?.body).toBe("");
      expect(kv.get).not.toHaveBeenCalled();
    });

    it("never logs the secret or tokens", async () => {
      const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "error"), vi.spyOn(console, "warn")];
      store.set("config:oura_client_secret", "kv-held-secret");
      await postToken("grant_type=refresh_token&refresh_token=refresh&client_id=client");
      for (const log of logs) expect(log).not.toHaveBeenCalled();
    });
  });

  describe("GET /oura/setup", () => {
    it.each([
      ["/oura/setup", "missing"],
      ["/oura/setup?token=", "empty"],
      ["/oura/setup?token=invalid", "malformed"]
    ])("returns 410 for a %s token (%s)", async (path) => {
      await seedSetupToken();
      const response = await call(path);
      expect(response.status).toBe(410);
      expect(await response.text()).toContain("This setup link has expired or has already been used.");
      expectSetupHeaders(response);
    });

    it("returns 410 for a well-formed but wrong token", async () => {
      await seedSetupToken();
      const response = await call("/oura/setup?token=" + OTHER_TOKEN);
      expect(response.status).toBe(410);
    });

    it("returns 410 when the setup hash is absent (expired or used)", async () => {
      const response = await call("/oura/setup?token=" + SETUP_TOKEN);
      expect(response.status).toBe(410);
      expect(await response.text()).toContain("expired or has already been used");
    });

    it("returns 410 if the stored hash itself is presented as the token", async () => {
      await seedSetupToken();
      const response = await call("/oura/setup?token=" + (await sha256Hex(SETUP_TOKEN)));
      expect(response.status).toBe(410);
    });

    it("returns the password form for a valid token without burning it", async () => {
      await seedSetupToken();
      const response = await call("/oura/setup?token=" + SETUP_TOKEN, { headers: { Origin: BASE } });
      expect(response.status).toBe(200);
      expectSetupHeaders(response);
      const html = await response.text();
      expect(html).toContain("Fitness AI — Oura Client Secret Setup");
      expect(html).toContain('type="password" name="client_secret"');
      expect(html).toContain('autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false"');
      expect(html).toContain('placeholder="Paste your Oura Client Secret"');
      expect(html).toContain(`<input type="hidden" name="token" value="${SETUP_TOKEN}">`);
      expect(html).toContain("Save Secret");
      expect(html).toContain("never shown again");
      expect(html).not.toContain(await sha256Hex(SETUP_TOKEN));
      expect(kv.delete).not.toHaveBeenCalled();
      expect(store.has("setup:oura_secret_hash")).toBe(true);
    });

    it("rejects unsupported methods", async () => {
      await seedSetupToken();
      expect((await call("/oura/setup", { method: "DELETE" })).status).toBe(405);
      expect(store.has("setup:oura_secret_hash")).toBe(true);
    });
  });

  describe("POST /oura/setup", () => {
    it("saves the secret, burns the link, and never echoes the secret", async () => {
      await seedSetupToken();
      const response = await postSetup({ token: SETUP_TOKEN, client_secret: "  " + SECRET + "  " });
      expect(response.status).toBe(200);
      expectSetupHeaders(response);
      const html = await response.text();
      expect(html).toContain("Saved!");
      expect(html).toContain("Go back to Fitness AI and tap Connect Oura Ring.");
      expect(html).not.toContain(SECRET);
      expect(html).not.toContain(SECRET.slice(0, 6));
      expect(store.get("config:oura_client_secret")).toBe(SECRET);
      expect(store.has("setup:oura_secret_hash")).toBe(false);

      expect((await call("/oura/setup?token=" + SETUP_TOKEN)).status).toBe(410);
      expect((await postSetup({ token: SETUP_TOKEN, client_secret: "another-secret-value" })).status).toBe(410);
      expect(store.get("config:oura_client_secret")).toBe(SECRET);

      const tokenResponse = await postToken("grant_type=refresh_token&refresh_token=r&client_id=client");
      expect(tokenResponse.status).toBe(200);
      expect(forwardedParams().get("client_secret")).toBe(SECRET);
    });

    it.each([
      ["", "empty"],
      ["short", "too short"],
      ["has space inside", "whitespace"],
      ["tab\tinside-secret", "control"],
      ["x".repeat(513), "too long"]
    ])("rejects an invalid secret (%s: %s) with 400 without burning the token", async (secret) => {
      await seedSetupToken();
      const response = await postSetup({ token: SETUP_TOKEN, client_secret: secret });
      expect(response.status).toBe(400);
      expect(await response.text()).toContain("paste the exact Oura Client Secret");
      expect(store.has("config:oura_client_secret")).toBe(false);
      expect(store.has("setup:oura_secret_hash")).toBe(true);
      expect((await call("/oura/setup?token=" + SETUP_TOKEN)).status).toBe(200);
    });

    it.each([
      [{ client_secret: SECRET }, "missing token"],
      [{ token: OTHER_TOKEN, client_secret: SECRET }, "wrong token"],
      [{ token: "invalid", client_secret: SECRET }, "malformed token"]
    ] as [Record<string, string>, string][])("returns 410 for %j (%s)", async (fields) => {
      await seedSetupToken();
      const response = await postSetup(fields);
      expect(response.status).toBe(410);
      expect(store.has("config:oura_client_secret")).toBe(false);
      expect(store.has("setup:oura_secret_hash")).toBe(true);
    });

    it("returns 410 when no setup hash is stored", async () => {
      const response = await postSetup({ token: SETUP_TOKEN, client_secret: SECRET });
      expect(response.status).toBe(410);
      expect(store.has("config:oura_client_secret")).toBe(false);
    });

    it("returns 410 for a non-form content type", async () => {
      await seedSetupToken();
      const response = await call("/oura/setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: SETUP_TOKEN, client_secret: SECRET })
      });
      expect(response.status).toBe(410);
      expect(store.has("config:oura_client_secret")).toBe(false);
    });
  });

  it("never exposes the stored secret or setup hash through any relay endpoint", async () => {
    store.set("config:oura_client_secret", SECRET);
    await seedSetupToken();
    const hash = store.get("setup:oura_secret_hash")!;
    const probes: [string, RequestInit][] = [
      ["/health", {}],
      ["/", { headers: { Authorization: "Bearer relay-test-token" } }],
      ["/sync", { headers: { Authorization: "Bearer relay-test-token" } }],
      ["/sync?key=config:oura_client_secret", { headers: { Authorization: "Bearer relay-test-token" } }],
      ["/config:oura_client_secret", { headers: { Authorization: "Bearer relay-test-token" } }],
      ["/setup:oura_secret_hash", {}],
      ["/oura/setup?token=" + SETUP_TOKEN, {}],
      ["/oura/config:oura_client_secret", {}],
      ["/oura/token", { method: "GET" }]
    ];
    for (const [path, init] of probes) {
      const text = await (await call(path, init)).text();
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain(hash);
    }
  });
});
