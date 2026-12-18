import { afterEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { FitnessDb } from "../db/client.ts";
import { formatIsoWithOffset } from "../db/dates.ts";
import { DB_NAME } from "../db/schema.ts";
import { setSecret } from "../secrets/store.ts";
import { appendDebugLog, listDebugLogs, pruneDebugLog } from "./logger.ts";

describe("30-day rolling debug log (§1.4, §5.2)", () => {
  let db: FitnessDb | null = null;

  async function openFresh(): Promise<FitnessDb> {
    const factory = new IDBFactory();
    db = await FitnessDb.open(DB_NAME, factory);
    return db;
  }

  afterEach(() => {
    db?.close();
    db = null;
  });

  it("redacts stored secrets and Authorization/Bearer/API-key patterns before storing", async () => {
    const conn = await openFresh();
    await setSecret(conn, "xai_api_key", "my-super-secret-xai-token-12345");
    await setSecret(conn, "oura_access_token", "oura-live-token-67890");

    const entry = await appendDebugLog(conn, {
      service: "xai",
      endpoint: "https://api.x.ai/v1/responses?access_token=oura-live-token-67890",
      http_status: 200,
      latency_ms: 412,
      zdr_header: "true",
      raw_response:
        '{"echo":"my-super-secret-xai-token-12345","hdr":"Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abcdef","other":"xai-abcdef123456789"}'
    });

    expect(entry.endpoint).not.toContain("oura-live-token-67890");
    expect(entry.raw_response).not.toContain("my-super-secret-xai-token-12345");
    expect(entry.raw_response).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(entry.raw_response).not.toContain("xai-abcdef123456789");
    expect(entry.raw_response).toContain("[REDACTED]");
    expect(entry.zdr_header).toBe("true");
  });

  it("prunes entries older than 30 days on write and on explicit launch prune", async () => {
    const conn = await openFresh();
    const now = new Date("2026-12-18T12:00:00.000Z");
    const day31Ago = new Date(now.getTime() - 31 * 24 * 60 * 60 * 1000);
    const day29Ago = new Date(now.getTime() - 29 * 24 * 60 * 60 * 1000);

    // Insert old and recent records directly
    await conn.add("debug_log", {
      timestamp: formatIsoWithOffset(day31Ago),
      service: "xai",
      endpoint: "/v1/responses",
      http_status: 200,
      latency_ms: 100,
      zdr_header: "true",
      raw_response: "old-entry"
    });
    await conn.add("debug_log", {
      timestamp: formatIsoWithOffset(day29Ago),
      service: "oura",
      endpoint: "/v2/usercollection/daily_readiness",
      http_status: 200,
      latency_ms: 85,
      zdr_header: null,
      raw_response: "recent-entry"
    });

    // Launch prune removes the 31-day-old entry, keeps the 29-day-old entry
    const prunedCount = await pruneDebugLog(conn, now);
    expect(prunedCount).toBe(1);

    const remaining = await listDebugLogs(conn);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.raw_response).toBe("recent-entry");

    // Advance clock 2 days so the 29-day-old entry is now 31 days old; writing a new entry auto-prunes it
    const twoDaysLater = new Date(now.getTime() + 2 * 24 * 60 * 60 * 1000);
    await appendDebugLog(
      conn,
      {
        service: "xai",
        endpoint: "/v1/responses",
        http_status: 200,
        latency_ms: 120,
        zdr_header: "true",
        raw_response: "newest-entry"
      },
      twoDaysLater
    );

    const afterWrite = await listDebugLogs(conn);
    expect(afterWrite).toHaveLength(1);
    expect(afterWrite[0]?.raw_response).toBe("newest-entry");
  });
});
