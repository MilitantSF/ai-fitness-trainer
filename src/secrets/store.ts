import { FitnessDb } from "../db/client.ts";
import { formatIsoWithOffset } from "../db/dates.ts";
import { assertEnumValue, SECRET_NAMES, type SecretName } from "../db/enums.ts";
import {
  INTERNAL_CRYPTO_KEY_RECORD_NAME,
  type SecretCiphertextRecord,
  type SecretKeyRecord
} from "../db/schema.ts";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function getWebCrypto(): Crypto {
  if (typeof globalThis.crypto === "undefined" || !globalThis.crypto.subtle) {
    throw new Error("WebCrypto SubtleCrypto is unavailable in this context (HTTPS required).");
  }
  return globalThis.crypto;
}

/**
 * Retrieves or generates the non-extractable AES-GCM 256-bit CryptoKey stored
 * in the reserved record in IndexedDB's secrets store (§1.1, §5.1, §5.2).
 */
export async function getOrCreateEncryptionKey(db: FitnessDb): Promise<CryptoKey> {
  const existing = await db.get("secrets", INTERNAL_CRYPTO_KEY_RECORD_NAME);
  if (existing && "key" in existing) {
    return existing.key;
  }

  const webCrypto = getWebCrypto();
  const key = await webCrypto.subtle.generateKey(
    { name: "AES-GCM", length: 256 },
    false, // non-extractable (§1.1)
    ["encrypt", "decrypt"]
  );

  const keyRecord: SecretKeyRecord = {
    name: INTERNAL_CRYPTO_KEY_RECORD_NAME,
    key,
    created_at: formatIsoWithOffset()
  };
  await db.put("secrets", keyRecord);
  return key;
}

export async function setSecret(
  db: FitnessDb,
  name: SecretName,
  plaintext: string,
  expiresAt: string | null = null
): Promise<void> {
  assertEnumValue("secrets.name", SECRET_NAMES, name);
  if (plaintext.length === 0) {
    throw new Error("Secret value cannot be empty; use deleteSecret to remove a secret.");
  }

  const webCrypto = getWebCrypto();
  const key = await getOrCreateEncryptionKey(db);
  const iv = webCrypto.getRandomValues(new Uint8Array(12));
  const encoded = textEncoder.encode(plaintext);

  const ciphertext = await webCrypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    encoded
  );

  const record: SecretCiphertextRecord = {
    name,
    ciphertext,
    iv,
    expires_at: expiresAt
  };
  await db.put("secrets", record);
}

export async function getSecret(
  db: FitnessDb,
  name: SecretName
): Promise<{ value: string; expires_at: string | null } | null> {
  assertEnumValue("secrets.name", SECRET_NAMES, name);
  const record = await db.get("secrets", name);
  if (!record || !("ciphertext" in record)) {
    return null;
  }

  const webCrypto = getWebCrypto();
  const key = await getOrCreateEncryptionKey(db);
  const iv = record.iv instanceof Uint8Array ? record.iv : new Uint8Array(record.iv);
  const decrypted = await webCrypto.subtle.decrypt(
    { name: "AES-GCM", iv: iv as BufferSource },
    key,
    record.ciphertext
  );

  return {
    value: textDecoder.decode(decrypted),
    expires_at: record.expires_at
  };
}

export async function hasSecret(db: FitnessDb, name: SecretName): Promise<boolean> {
  assertEnumValue("secrets.name", SECRET_NAMES, name);
  const record = await db.get("secrets", name);
  return Boolean(record && "ciphertext" in record);
}

export async function deleteSecret(db: FitnessDb, name: SecretName): Promise<void> {
  assertEnumValue("secrets.name", SECRET_NAMES, name);
  await db.delete("secrets", name);
}

export async function listSecretNames(db: FitnessDb): Promise<SecretName[]> {
  const records = await db.getAll("secrets");
  const names: SecretName[] = [];
  for (const record of records) {
    if (record.name !== INTERNAL_CRYPTO_KEY_RECORD_NAME) {
      names.push(record.name);
    }
  }
  return names.sort();
}

/**
 * Internal helper used by the debug log redactor so stored secret values can never
 * leak into raw_response logs (§1.2, §1.4). Never expose this in UI or exports.
 */
export async function getStoredSecretValuesForRedaction(db: FitnessDb): Promise<string[]> {
  const names = await listSecretNames(db);
  const values: string[] = [];
  for (const name of names) {
    const entry = await getSecret(db, name);
    if (entry && entry.value.length > 0) {
      values.push(entry.value);
    }
  }
  return values;
}
