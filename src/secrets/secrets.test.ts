import { afterEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { FitnessDb } from "../db/client.ts";
import { DB_NAME, INTERNAL_CRYPTO_KEY_RECORD_NAME } from "../db/schema.ts";
import {
  deleteSecret,
  getOrCreateEncryptionKey,
  getSecret,
  getStoredSecretValuesForRedaction,
  hasSecret,
  listSecretNames,
  setSecret
} from "./store.ts";

describe("On-device WebCrypto secret storage (§1.1, §1.2, §5.1, §5.2)", () => {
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

  it("generates and persists a non-extractable AES-GCM 256-bit CryptoKey", async () => {
    const conn = await openFresh();
    const key = await getOrCreateEncryptionKey(conn);

    expect(key.extractable).toBe(false);
    expect(key.algorithm.name).toBe("AES-GCM");
    await expect(globalThis.crypto.subtle.exportKey("raw", key)).rejects.toThrow();

    // Subsequent call returns the persisted key
    const key2 = await getOrCreateEncryptionKey(conn);
    expect(key2.extractable).toBe(false);

    // Reserved key record is not listed as a user secret
    expect(await listSecretNames(conn)).toEqual([]);
  });

  it("encrypts and decrypts secrets with random IV and ciphertext !== plaintext", async () => {
    const conn = await openFresh();
    const sampleKey = "xai-test-secret-value-99887766";

    await setSecret(conn, "xai_api_key", sampleKey);
    expect(await hasSecret(conn, "xai_api_key")).toBe(true);
    expect(await listSecretNames(conn)).toEqual(["xai_api_key"]);

    // Verify stored raw record is encrypted
    const rawRecord = await conn.get("secrets", "xai_api_key");
    expect(rawRecord).toBeDefined();
    expect(rawRecord && "ciphertext" in rawRecord).toBe(true);
    if (rawRecord && "ciphertext" in rawRecord) {
      expect(rawRecord.iv.byteLength).toBe(12);
      const decodedRaw = new TextDecoder().decode(rawRecord.ciphertext);
      expect(decodedRaw).not.toContain(sampleKey);
    }

    // Round-trip decrypt
    const decrypted = await getSecret(conn, "xai_api_key");
    expect(decrypted?.value).toBe(sampleKey);
    expect(decrypted?.expires_at).toBeNull();

    // Re-writing uses a fresh random IV
    const iv1 = rawRecord && "iv" in rawRecord ? Array.from(rawRecord.iv) : [];
    await setSecret(conn, "xai_api_key", sampleKey);
    const rawRecord2 = await conn.get("secrets", "xai_api_key");
    const iv2 = rawRecord2 && "iv" in rawRecord2 ? Array.from(rawRecord2.iv) : [];
    expect(iv2).not.toEqual(iv1);
  });

  it("supports Oura tokens with expires_at, replacement, redaction lookup, and deletion", async () => {
    const conn = await openFresh();
    await setSecret(conn, "oura_access_token", "oura-access-abc", "2027-01-01T00:00:00.000Z");
    await setSecret(conn, "oura_refresh_token", "oura-refresh-xyz");

    expect(await listSecretNames(conn)).toEqual(["oura_access_token", "oura_refresh_token"]);
    const access = await getSecret(conn, "oura_access_token");
    expect(access).toEqual({
      value: "oura-access-abc",
      expires_at: "2027-01-01T00:00:00.000Z"
    });

    const redactValues = await getStoredSecretValuesForRedaction(conn);
    expect(redactValues).toEqual(["oura-access-abc", "oura-refresh-xyz"]);

    // Replace
    await setSecret(conn, "oura_access_token", "oura-access-rotated");
    expect((await getSecret(conn, "oura_access_token"))?.value).toBe("oura-access-rotated");

    // Delete
    await deleteSecret(conn, "oura_access_token");
    expect(await hasSecret(conn, "oura_access_token")).toBe(false);
    expect(await getSecret(conn, "oura_access_token")).toBeNull();

    // Reserved key record remains intact
    expect(await conn.get("secrets", INTERNAL_CRYPTO_KEY_RECORD_NAME)).toBeDefined();
  });
});
