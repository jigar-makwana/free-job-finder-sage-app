import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Minimal RFC 6238 TOTP (and RFC 4226 HOTP) implementation using node:crypto.
 * Defaults match what authenticator apps (Google Authenticator, Authy, 1Password)
 * expect: SHA-1, 6 digits, 30-second period. Kept dependency-free and covered by
 * the RFC test vectors in totp.test.ts.
 */

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const DIGITS = 6;
const PERIOD_SECONDS = 30;

/** Encode bytes as unpadded RFC 4648 base32 (the form authenticator apps use). */
export function base32Encode(buffer: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = "";
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

/** Decode an RFC 4648 base32 string (case-insensitive, ignores spaces/padding). */
export function base32Decode(input: string): Buffer {
  const clean = input.toUpperCase().replace(/=+$/g, "").replace(/\s+/g, "");
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of clean) {
    const idx = BASE32_ALPHABET.indexOf(char);
    if (idx === -1) throw new Error("Invalid base32 character");
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

/** Generate a new random base32 TOTP secret (default 20 bytes → 160 bits). */
export function generateTotpSecret(bytes = 20): string {
  return base32Encode(randomBytes(bytes));
}

/** RFC 4226 HOTP for a given counter. */
function hotp(secret: Buffer, counter: number, digits = DIGITS): string {
  const counterBuf = Buffer.alloc(8);
  // Write the 64-bit counter big-endian (high 32 bits are ~0 for our range).
  counterBuf.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  counterBuf.writeUInt32BE(counter >>> 0, 4);

  const hmac = createHmac("sha1", secret).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return (binary % 10 ** digits).toString().padStart(digits, "0");
}

/** Current TOTP code for a base32 secret. */
export function generateTotp(secretBase32: string, atSeconds = Date.now() / 1000): string {
  const counter = Math.floor(atSeconds / PERIOD_SECONDS);
  return hotp(base32Decode(secretBase32), counter);
}

/**
 * Verify a submitted TOTP token against a base32 secret, allowing a small
 * window (default ±1 step) to tolerate clock drift. Constant-time per-step
 * comparison. Returns true on the first matching step.
 */
export function verifyTotp(
  secretBase32: string,
  token: string,
  window = 1,
  atSeconds = Date.now() / 1000
): boolean {
  const normalized = token.replace(/\s+/g, "");
  if (!/^\d{6}$/.test(normalized)) return false;
  const secret = base32Decode(secretBase32);
  const baseCounter = Math.floor(atSeconds / PERIOD_SECONDS);
  const submitted = Buffer.from(normalized);
  for (let offset = -window; offset <= window; offset += 1) {
    const expected = Buffer.from(hotp(secret, baseCounter + offset));
    if (expected.length === submitted.length && timingSafeEqual(expected, submitted)) {
      return true;
    }
  }
  return false;
}

/** Build the otpauth:// provisioning URI for QR codes / manual entry. */
export function buildOtpAuthUri(secretBase32: string, account: string, issuer: string): string {
  const label = encodeURIComponent(`${issuer}:${account}`);
  const params = new URLSearchParams({
    secret: secretBase32,
    issuer,
    algorithm: "SHA1",
    digits: String(DIGITS),
    period: String(PERIOD_SECONDS)
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}
