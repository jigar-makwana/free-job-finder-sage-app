import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual
} from "node:crypto";
import { config } from "../config.js";

function encryptionKey(): Buffer {
  return createHash("sha256").update(config.credentialsEncryptionKey).digest();
}

/**
 * Constant-time string equality for comparing secrets (shared tokens, etc.).
 * Both inputs are SHA-256'd first so the comparison is fixed-length and does not
 * leak the secret's length through timing.
 */
export function timingSafeEqualStr(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a, "utf8").digest();
  const hb = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(ha, hb);
}

/**
 * Encrypt a string with AES-256-GCM. Output format: `v1:iv:tag:ciphertext`
 * (all base64). Empty input returns an empty string.
 */
export function encryptString(value?: string): string {
  if (!value) return "";
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString("base64")}:${tag.toString("base64")}:${encrypted.toString("base64")}`;
}

/**
 * Encrypt a possibly-null/empty value for storage, preserving NULL: empty or
 * nullish input stays NULL (so optional columns don't become encrypted "").
 */
export function encryptNullable(value?: string | null): string | null {
  return value ? encryptString(value) : null;
}

/** Decrypt a possibly-null value, preserving NULL (vs. decryptString's ""). */
export function decryptNullable(value?: string | null): string | null {
  return value == null ? null : decryptString(value);
}

/** Reverse {@link encryptString}. Returns "" on any tampering or format error. */
export function decryptString(value?: string): string {
  if (!value) return "";
  if (!value.startsWith("v1:")) return value;
  const parts = value.split(":");
  if (parts.length !== 4) return "";
  try {
    const iv = Buffer.from(parts[1], "base64");
    const tag = Buffer.from(parts[2], "base64");
    const encrypted = Buffer.from(parts[3], "base64");
    const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
  } catch {
    return "";
  }
}
