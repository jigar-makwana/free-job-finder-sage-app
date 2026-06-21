import bcrypt from "bcryptjs";
import { randomBytes } from "node:crypto";
import { query } from "../db/pool.js";
import { decryptString, encryptString } from "../lib/crypto.js";
import { badRequest, conflict, notFound } from "../lib/httpError.js";
import { buildOtpAuthUri, generateTotpSecret, verifyTotp } from "../lib/totp.js";

const ISSUER = "Free Job Finder Sage";
const RECOVERY_CODE_COUNT = 10;

type MfaRow = {
  mfa_secret: string | null;
  mfa_enabled: boolean;
  mfa_recovery_codes: string | null;
};

type RecoveryEntry = { h: string; u: boolean };

async function loadMfa(userId: string): Promise<MfaRow> {
  const result = await query<MfaRow>(
    "SELECT mfa_secret, mfa_enabled, mfa_recovery_codes FROM users WHERE id = $1",
    [userId]
  );
  const row = result.rows[0];
  if (!row) throw notFound("User not found");
  return row;
}

function normalizeRecovery(code: string): string {
  return code.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function generateRecoveryCodes(count = RECOVERY_CODE_COUNT): string[] {
  const codes: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const hex = randomBytes(5).toString("hex"); // 10 hex chars
    codes.push(`${hex.slice(0, 5)}-${hex.slice(5)}`);
  }
  return codes;
}

export async function getMfaStatus(userId: string): Promise<{ enabled: boolean }> {
  const row = await loadMfa(userId);
  return { enabled: row.mfa_enabled };
}

/**
 * Begin enrollment: store a fresh (encrypted) secret but leave MFA disabled
 * until the user confirms a code via {@link enableMfa}. Re-running before
 * confirmation simply rotates the pending secret.
 */
export async function startMfaSetup(
  userId: string,
  account: string
): Promise<{ secret: string; otpauthUri: string }> {
  const row = await loadMfa(userId);
  if (row.mfa_enabled) {
    throw conflict("Two-factor auth is already enabled. Disable it first to re-enroll.");
  }
  const secret = generateTotpSecret();
  await query("UPDATE users SET mfa_secret = $1, updated_at = NOW() WHERE id = $2", [
    encryptString(secret),
    userId
  ]);
  return { secret, otpauthUri: buildOtpAuthUri(secret, account, ISSUER) };
}

/**
 * Confirm enrollment by verifying a code against the pending secret, then flip
 * MFA on and issue one-time recovery codes (returned in plaintext exactly once).
 */
export async function enableMfa(userId: string, code: string): Promise<{ recoveryCodes: string[] }> {
  const row = await loadMfa(userId);
  if (row.mfa_enabled) throw conflict("Two-factor auth is already enabled.");
  if (!row.mfa_secret) throw badRequest("Start two-factor setup first.");

  const secret = decryptString(row.mfa_secret);
  if (!secret || !verifyTotp(secret, code)) {
    throw badRequest("That code is incorrect or expired. Try again.");
  }

  const recoveryCodes = generateRecoveryCodes();
  const stored: RecoveryEntry[] = recoveryCodes.map((c) => ({
    h: bcrypt.hashSync(normalizeRecovery(c), 10),
    u: false
  }));
  await query(
    "UPDATE users SET mfa_enabled = TRUE, mfa_recovery_codes = $1, updated_at = NOW() WHERE id = $2",
    [JSON.stringify(stored), userId]
  );
  return { recoveryCodes };
}

/** Disable MFA after verifying a current TOTP or recovery code. */
export async function disableMfa(userId: string, code: string): Promise<void> {
  const row = await loadMfa(userId);
  if (!row.mfa_enabled) return;
  const ok = await verifyMfaCode(userId, code, row);
  if (!ok) throw badRequest("That code is incorrect or expired.");
  await query(
    "UPDATE users SET mfa_enabled = FALSE, mfa_secret = NULL, mfa_recovery_codes = NULL, updated_at = NOW() WHERE id = $1",
    [userId]
  );
}

/**
 * Verify a TOTP code or consume a one-time recovery code. Used by the login
 * second step and by {@link disableMfa}. Recovery codes are single-use.
 */
async function verifyMfaCode(userId: string, code: string, row: MfaRow): Promise<boolean> {
  if (!row.mfa_enabled || !row.mfa_secret) return false;
  const secret = decryptString(row.mfa_secret);
  if (secret && verifyTotp(secret, code)) return true;

  // Fall back to a recovery code (single use).
  if (!row.mfa_recovery_codes) return false;
  let list: RecoveryEntry[];
  try {
    list = JSON.parse(row.mfa_recovery_codes) as RecoveryEntry[];
  } catch {
    return false;
  }
  const candidate = normalizeRecovery(code);
  if (!candidate) return false;
  for (const entry of list) {
    if (!entry.u && (await bcrypt.compare(candidate, entry.h))) {
      entry.u = true;
      await query("UPDATE users SET mfa_recovery_codes = $1, updated_at = NOW() WHERE id = $2", [
        JSON.stringify(list),
        userId
      ]);
      return true;
    }
  }
  return false;
}

/** Login-time check: true if the code is a valid TOTP or unused recovery code. */
export async function verifyMfaForLogin(userId: string, code: string): Promise<boolean> {
  const row = await loadMfa(userId);
  return verifyMfaCode(userId, code, row);
}
