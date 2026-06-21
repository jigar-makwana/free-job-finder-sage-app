import { query, withTransaction } from "../db/pool.js";
import { badRequest, forbidden, notFound } from "../lib/httpError.js";
import { recordAppEvent } from "./appEvents.js";
import type { PoolClient } from "pg";

export type AdminAccessStatus =
  {
    isAdmin: boolean;
    mfaEnabled: boolean;
    bootstrapCandidate: boolean;
    adminGrantedAt: Date | null;
    adminGrantedReason: string | null;
  };

type AdminAccessRow = {
  display_name_lower: string;
  is_admin: boolean;
  mfa_enabled: boolean;
  admin_granted_at: Date | null;
  admin_granted_reason: string | null;
  disabled_at: Date | null;
};

type AdminUserRow = {
  id: string;
  display_name: string;
  created_at: Date;
  updated_at: Date;
  mfa_enabled: boolean;
  is_admin: boolean;
  admin_granted_at: Date | null;
  disabled_at: Date | null;
  last_seen_at: Date | null;
};

export type AdminUser = {
  id: string;
  displayName: string;
  createdAt: Date;
  updatedAt: Date;
  mfaEnabled: boolean;
  isAdmin: boolean;
  adminGrantedAt: Date | null;
  disabledAt: Date | null;
  lastSeenAt: Date | null;
  active: boolean;
};

export type AdminUserSummary = {
  totalUsers: number;
  adminUsers: number;
  mfaEnabledUsers: number;
  activeUsers: number;
  disabledUsers: number;
};

export type AdminUsersPayload = {
  summary: AdminUserSummary;
  users: AdminUser[];
};

export type AdminDeleteUserResult = {
  deleted: true;
  targetUserId: string;
  displayName: string;
  deletedRows: Record<string, number>;
};

export type AdminBulkDeleteResult = {
  deletedCount: number;
  deleted: { id: string; displayName: string }[];
  skipped: { id: string; displayName: string; reason: string }[];
};

const ACTIVE_WINDOW_MS = 2 * 60 * 1000;
const HARD_DELETE_PREFIX = "DELETE ";
// Single fixed phrase for bulk delete so the admin types one confirmation for many
// users instead of "DELETE <name>" per user.
export const BULK_DELETE_CONFIRMATION = "DELETE SELECTED";
const BULK_DELETE_MAX = 200;
// Never bulk-delete these, regardless of selection (display_name compared lowercased).
// Belt-and-suspenders on top of the rule that bulk delete only operates on an
// explicit, reviewed ID list. Empty by default; set the PROTECTED_DISPLAY_NAMES env
// var (comma-separated display names) to shield specific accounts from bulk delete.
const PROTECTED_DISPLAY_NAMES = new Set(
  (process.env.PROTECTED_DISPLAY_NAMES ?? "")
    .split(",")
    .map((n) => n.trim().toLowerCase())
    .filter(Boolean)
);

const USER_OWNED_TABLES = [
  "profile_fact_sources",
  "profile_fact_events",
  "profile_snapshots",
  "profile_facts",
  "ai_memory",
  "resume_lab",
  "resume_bases",
  "role_profiles",
  "job_sources",
  "blacklisted_companies",
  "job_board_listings",
  "crawler_runs",
  "smart_search_runs",
  "web_search_api_usage",
  "web_search_results",
  "ai_connections",
  "crawl_batches",
  "opportunities",
  "companies",
  "user_activity",
  "app_events"
] as const;

/**
 * Guard against the orphan class fixed on 2026-06-07: a new per-user table is added but
 * forgotten in `USER_OWNED_TABLES`, so user deletions silently leave its rows behind. A
 * table is "covered" if it's in `USER_OWNED_TABLES` (explicitly deleted) OR it has an
 * `ON DELETE CASCADE` FK on `user_id -> users` (auto-deleted, detected dynamically so
 * this stays correct as the schema evolves). Run at API startup.
 */
export async function checkUserDeletionCoverage(): Promise<{
  ok: boolean;
  total: number;
  uncovered: string[];
}> {
  const withUserId = (
    await query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.columns
        WHERE column_name = 'user_id' AND table_schema = 'public'`
    )
  ).rows.map((r) => r.table_name);

  const cascade = (
    await query<{ table_name: string }>(
      `SELECT c.relname AS table_name
         FROM pg_constraint con
         JOIN pg_class c   ON c.oid = con.conrelid
         JOIN pg_class ref ON ref.oid = con.confrelid
         JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = ANY(con.conkey)
        WHERE con.contype = 'f' AND con.confdeltype = 'c'
          AND ref.relname = 'users' AND a.attname = 'user_id'`
    )
  ).rows.map((r) => r.table_name);

  const covered = new Set<string>([...USER_OWNED_TABLES, ...cascade]);
  const uncovered = withUserId.filter((t) => !covered.has(t)).sort();
  return { ok: uncovered.length === 0, total: withUserId.length, uncovered };
}

export async function getAdminAccessStatus(userId: string): Promise<AdminAccessStatus> {
  const result = await query<AdminAccessRow>(
    `SELECT display_name_lower, is_admin, mfa_enabled, admin_granted_at, admin_granted_reason, disabled_at
     FROM users
     WHERE id = $1
     LIMIT 1`,
    [userId]
  );
  const row = result.rows[0];
  if (!row) {
    return {
      isAdmin: false,
      mfaEnabled: false,
      bootstrapCandidate: false,
      adminGrantedAt: null,
      adminGrantedReason: null
    };
  }

  const isAdmin = Boolean(row.is_admin && row.mfa_enabled && !row.disabled_at);
  return {
    isAdmin,
    mfaEnabled: Boolean(row.mfa_enabled),
    // Granted admin (e.g. the first signup) but hasn't enabled MFA yet, which is
    // required to actually use admin powers — surface a "finish setup" hint.
    bootstrapCandidate: Boolean(row.is_admin && !row.mfa_enabled && !row.disabled_at),
    adminGrantedAt: row.admin_granted_at,
    adminGrantedReason: row.admin_granted_reason
  };
}

function rowToAdminUser(row: AdminUserRow, activeThreshold: number): AdminUser {
  const lastSeen = row.last_seen_at ? new Date(row.last_seen_at).getTime() : 0;
  return {
    id: row.id,
    displayName: row.display_name,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    mfaEnabled: Boolean(row.mfa_enabled),
    isAdmin: Boolean(row.is_admin && row.mfa_enabled && !row.disabled_at),
    adminGrantedAt: row.admin_granted_at,
    disabledAt: row.disabled_at,
    lastSeenAt: row.last_seen_at,
    active: !row.disabled_at && lastSeen >= activeThreshold
  };
}

export async function listAdminUsers(): Promise<AdminUsersPayload> {
  const result = await query<AdminUserRow>(
    `SELECT u.id, u.display_name, u.created_at, u.updated_at, u.mfa_enabled, u.is_admin,
            u.admin_granted_at, u.disabled_at, a.last_seen_at
       FROM users u
       LEFT JOIN user_activity a ON a.user_id = u.id
      ORDER BY u.created_at DESC
      LIMIT 500`
  );
  const activeThreshold = Date.now() - ACTIVE_WINDOW_MS;
  const users = result.rows.map((row) => rowToAdminUser(row, activeThreshold));
  return {
    summary: {
      totalUsers: users.length,
      adminUsers: users.filter((user) => user.isAdmin).length,
      mfaEnabledUsers: users.filter((user) => user.mfaEnabled).length,
      activeUsers: users.filter((user) => user.active).length,
      disabledUsers: users.filter((user) => user.disabledAt).length
    },
    users
  };
}

async function fetchAdminTarget(userId: string): Promise<AdminUserRow> {
  const result = await query<AdminUserRow>(
    `SELECT u.id, u.display_name, u.created_at, u.updated_at, u.mfa_enabled, u.is_admin,
            u.admin_granted_at, u.disabled_at, a.last_seen_at
       FROM users u
       LEFT JOIN user_activity a ON a.user_id = u.id
      WHERE u.id = $1
      LIMIT 1`,
    [userId]
  );
  const row = result.rows[0];
  if (!row) throw notFound("User not found");
  return row;
}

async function countEnabledAdmins(): Promise<number> {
  const result = await query<{ count: string }>(
    "SELECT COUNT(*)::int AS count FROM users WHERE is_admin = TRUE AND mfa_enabled = TRUE AND disabled_at IS NULL"
  );
  return Number(result.rows[0]?.count ?? 0);
}

export async function disableAdminUser(
  adminUserId: string,
  targetUserId: string,
  confirmation: string
): Promise<AdminUser> {
  if (adminUserId === targetUserId) {
    throw forbidden("Admins cannot disable their own profile");
  }

  const target = await fetchAdminTarget(targetUserId);
  if (target.disabled_at) {
    return rowToAdminUser(target, Date.now() - ACTIVE_WINDOW_MS);
  }
  if (confirmation.trim() !== target.display_name) {
    throw badRequest("Confirmation must match the user's display name");
  }
  if (target.is_admin && target.mfa_enabled && (await countEnabledAdmins()) <= 1) {
    throw forbidden("Cannot disable the last enabled admin");
  }

  await recordAppEvent({
    userId: adminUserId,
    service: "api",
    level: "warn",
    event: "admin.user.disable",
    message: `Admin disabled user ${target.display_name}`,
    metadata: { targetUserId }
  });

  const result = await query<AdminUserRow>(
    `UPDATE users
        SET disabled_at = NOW(), updated_at = NOW()
      WHERE id = $1
      RETURNING id, display_name, created_at, updated_at, mfa_enabled, is_admin,
                admin_granted_at, disabled_at, NULL::timestamptz AS last_seen_at`,
    [targetUserId]
  );
  return rowToAdminUser(result.rows[0], Date.now() - ACTIVE_WINDOW_MS);
}

export async function restoreAdminUser(adminUserId: string, targetUserId: string): Promise<AdminUser> {
  const target = await fetchAdminTarget(targetUserId);
  if (!target.disabled_at) {
    return rowToAdminUser(target, Date.now() - ACTIVE_WINDOW_MS);
  }

  await recordAppEvent({
    userId: adminUserId,
    service: "api",
    level: "info",
    event: "admin.user.restore",
    message: `Admin restored user ${target.display_name}`,
    metadata: { targetUserId }
  });

  const result = await query<AdminUserRow>(
    `UPDATE users
        SET disabled_at = NULL, updated_at = NOW()
      WHERE id = $1
      RETURNING id, display_name, created_at, updated_at, mfa_enabled, is_admin,
                admin_granted_at, disabled_at, NULL::timestamptz AS last_seen_at`,
    [targetUserId]
  );
  return rowToAdminUser(result.rows[0], Date.now() - ACTIVE_WINDOW_MS);
}

async function deleteRowsForUser(
  client: PoolClient,
  userId: string
): Promise<Record<string, number>> {
  const deletedRows: Record<string, number> = {};
  const memoryTable = await client.query<{ table_name: string | null }>(
    "SELECT to_regclass('memory_items')::text AS table_name"
  );
  if (memoryTable.rows[0]?.table_name) {
    const result = await client.query("DELETE FROM memory_items WHERE user_id = $1", [userId]);
    deletedRows.memory_items = result.rowCount ?? 0;
  }

  for (const table of USER_OWNED_TABLES) {
    const result = await client.query(`DELETE FROM ${table} WHERE user_id = $1`, [userId]);
    deletedRows[table] = result.rowCount ?? 0;
  }

  const result = await client.query("DELETE FROM users WHERE id = $1", [userId]);
  deletedRows.users = result.rowCount ?? 0;
  return deletedRows;
}

export async function deleteAdminUser(
  adminUserId: string,
  targetUserId: string,
  confirmation: string
): Promise<AdminDeleteUserResult> {
  if (adminUserId === targetUserId) {
    throw forbidden("Admins cannot delete their own profile");
  }

  const target = await fetchAdminTarget(targetUserId);
  const expected = `${HARD_DELETE_PREFIX}${target.display_name}`;
  if (confirmation.trim() !== expected) {
    throw badRequest(`Confirmation must match "${expected}"`);
  }
  if (target.is_admin && target.mfa_enabled && !target.disabled_at && (await countEnabledAdmins()) <= 1) {
    throw forbidden("Cannot delete the last enabled admin");
  }

  await recordAppEvent({
    userId: adminUserId,
    service: "api",
    level: "warn",
    event: "admin.user.delete_requested",
    message: `Admin requested hard delete for user ${target.display_name}`,
    metadata: { targetUserId }
  });

  const deletedRows = await withTransaction((client) => deleteRowsForUser(client, targetUserId));

  await recordAppEvent({
    userId: adminUserId,
    service: "api",
    level: "warn",
    event: "admin.user.deleted",
    message: `Admin hard-deleted user ${target.display_name}`,
    metadata: { targetUserId, deletedRows }
  });

  return {
    deleted: true,
    targetUserId,
    displayName: target.display_name,
    deletedRows
  };
}

/**
 * Hard-delete many users with ONE confirmation phrase. Self, any admin-flagged
 * user, and any PROTECTED_DISPLAY_NAMES accounts are skipped — never deleted —
 * and reported back so the admin can see what was kept. Built for clearing out
 * throwaway test users without typing "DELETE <name>" per user.
 */
export async function bulkDeleteAdminUsers(
  adminUserId: string,
  targetUserIds: string[],
  confirmation: string
): Promise<AdminBulkDeleteResult> {
  if (confirmation.trim() !== BULK_DELETE_CONFIRMATION) {
    throw badRequest(`Confirmation must be "${BULK_DELETE_CONFIRMATION}"`);
  }
  const uniqueIds = [...new Set(targetUserIds.filter((id) => typeof id === "string" && id.trim()))];
  if (uniqueIds.length === 0) {
    throw badRequest("Select at least one user to delete");
  }
  if (uniqueIds.length > BULK_DELETE_MAX) {
    throw badRequest(`Cannot delete more than ${BULK_DELETE_MAX} users at once`);
  }

  const deleted: { id: string; displayName: string }[] = [];
  const skipped: { id: string; displayName: string; reason: string }[] = [];

  for (const targetUserId of uniqueIds) {
    let target: AdminUserRow;
    try {
      target = await fetchAdminTarget(targetUserId);
    } catch {
      skipped.push({ id: targetUserId, displayName: targetUserId, reason: "not found" });
      continue;
    }
    if (target.id === adminUserId) {
      skipped.push({ id: target.id, displayName: target.display_name, reason: "cannot delete yourself" });
      continue;
    }
    if (PROTECTED_DISPLAY_NAMES.has(target.display_name.trim().toLowerCase())) {
      skipped.push({ id: target.id, displayName: target.display_name, reason: "protected account" });
      continue;
    }
    if (target.is_admin) {
      skipped.push({ id: target.id, displayName: target.display_name, reason: "admin user" });
      continue;
    }
    const deletedRows = await withTransaction((client) => deleteRowsForUser(client, target.id));
    deleted.push({ id: target.id, displayName: target.display_name });
    void deletedRows;
  }

  await recordAppEvent({
    userId: adminUserId,
    service: "api",
    level: "warn",
    event: "admin.user.bulk_deleted",
    message: `Admin bulk-deleted ${deleted.length} user(s); skipped ${skipped.length}`,
    metadata: { deleted, skipped }
  });

  return { deletedCount: deleted.length, deleted, skipped };
}
