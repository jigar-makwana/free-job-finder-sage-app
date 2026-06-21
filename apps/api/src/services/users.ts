import bcrypt from "bcryptjs";
import { query } from "../db/pool.js";
import { generateId } from "../lib/ids.js";
import { safeLower } from "../lib/text.js";
import { conflict, unauthorized } from "../lib/httpError.js";
import type { AuthUser } from "../middleware/auth.js";

export async function createUser(displayNameRaw: string, passcode: string): Promise<AuthUser> {
  const displayName = displayNameRaw.trim();
  const displayNameLower = safeLower(displayName);

  const existing = await query("SELECT 1 FROM users WHERE display_name_lower = $1", [
    displayNameLower
  ]);
  if (existing.rows.length > 0) {
    throw conflict("Profile already exists");
  }

  const id = generateId("user");
  const passcodeHash = await bcrypt.hash(passcode, 10);
  // The first account to sign up becomes the admin. The check is evaluated in the
  // same statement (before this row is inserted), so it is atomic and
  // self-bootstrapping — no manual setup. Effective admin powers still require MFA
  // (see adminUsers.ts), so the first user must enable MFA to use the admin area.
  await query(
    `INSERT INTO users (
       id, display_name, display_name_lower, passcode_hash,
       is_admin, admin_granted_at, admin_granted_reason
     )
     SELECT $1, $2, $3, $4,
            NOT EXISTS (SELECT 1 FROM users),
            CASE WHEN NOT EXISTS (SELECT 1 FROM users) THEN NOW() END,
            CASE WHEN NOT EXISTS (SELECT 1 FROM users) THEN 'first user (auto-admin)' END
     RETURNING is_admin`,
    [id, displayName, displayNameLower, passcodeHash]
  );
  return { id, displayName };
}

// A real bcrypt hash (of a random value) used to spend the same CPU comparing
// against a non-existent account as a real one, so login timing does not reveal
// whether a profile exists. Computed once at startup.
const DUMMY_PASSCODE_HASH = bcrypt.hashSync("dummy-passcode-for-constant-time", 10);

export async function authenticateUser(displayName: string, passcode: string): Promise<AuthUser> {
  const result = await query<{
    id: string;
    display_name: string;
    passcode_hash: string;
    disabled_at: Date | null;
  }>(
    "SELECT id, display_name, passcode_hash, disabled_at FROM users WHERE display_name_lower = $1",
    [safeLower(displayName)]
  );
  const row = result.rows[0];
  // Always run a bcrypt comparison (against a dummy hash when the profile is
  // missing) so a non-existent profile is not distinguishable by response time.
  const ok = await bcrypt.compare(passcode, row?.passcode_hash ?? DUMMY_PASSCODE_HASH);
  if (!row || !ok) {
    throw unauthorized("Invalid credentials");
  }
  if (row.disabled_at) {
    throw unauthorized("Profile is disabled");
  }
  return { id: row.id, displayName: row.display_name };
}

export async function isUserDisabled(userId: string): Promise<boolean> {
  const result = await query<{ disabled_at: Date | null }>(
    "SELECT disabled_at FROM users WHERE id = $1 LIMIT 1",
    [userId]
  );
  return Boolean(result.rows[0]?.disabled_at);
}
