import { beforeEach, describe, expect, it, vi } from "vitest";
import { query, withTransaction } from "../db/pool.js";
import {
  bulkDeleteAdminUsers,
  deleteAdminUser,
  disableAdminUser,
  getAdminAccessStatus
} from "./adminUsers.js";

vi.mock("../db/pool.js", () => ({
  query: vi.fn(),
  withTransaction: vi.fn()
}));

vi.mock("../lib/ids.js", () => ({
  generateId: () => "evt_test"
}));

const queryMock = vi.mocked(query);
const withTransactionMock = vi.mocked(withTransaction);
const transactionQueryMock = vi.fn();

function adminRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "user_target",
    display_name: "Target",
    display_name_lower: "target",
    created_at: new Date("2026-06-05T00:00:00.000Z"),
    updated_at: new Date("2026-06-05T00:00:00.000Z"),
    mfa_enabled: true,
    is_admin: false,
    admin_granted_at: null,
    admin_granted_reason: null,
    disabled_at: null,
    last_seen_at: null,
    ...overrides
  };
}

describe("getAdminAccessStatus", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    withTransactionMock.mockImplementation(async (run) =>
      run({ query: transactionQueryMock } as never)
    );
  });

  it("requires admin flag, MFA, and enabled profile", async () => {
    queryMock.mockResolvedValue({
      rows: [adminRow({ display_name_lower: "owner", is_admin: true, mfa_enabled: true })],
      rowCount: 1
    } as never);

    // Admin + MFA enabled = an active admin, not a "finish setup" bootstrap candidate.
    await expect(getAdminAccessStatus("user_admin")).resolves.toMatchObject({
      isAdmin: true,
      mfaEnabled: true,
      bootstrapCandidate: false
    });
  });

  it("does not grant admin access without MFA, but flags the bootstrap candidate", async () => {
    queryMock.mockResolvedValue({
      rows: [adminRow({ display_name_lower: "owner", is_admin: true, mfa_enabled: false })],
      rowCount: 1
    } as never);

    // Granted admin but no MFA yet -> not admin, but a bootstrap candidate that
    // should be nudged to enable MFA.
    await expect(getAdminAccessStatus("user_admin")).resolves.toMatchObject({
      isAdmin: false,
      mfaEnabled: false,
      bootstrapCandidate: true
    });
  });
});

describe("deleteAdminUser", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    transactionQueryMock.mockResolvedValue({ rows: [], rowCount: 0 });
    withTransactionMock.mockImplementation(async (run) =>
      run({ query: transactionQueryMock } as never)
    );
  });

  it("prevents admins from deleting themselves", async () => {
    await expect(deleteAdminUser("user_admin", "user_admin", "DELETE Admin")).rejects.toMatchObject({
      status: 403
    });
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("requires the stronger hard-delete confirmation", async () => {
    queryMock.mockResolvedValue({ rows: [adminRow()], rowCount: 1 } as never);

    await expect(deleteAdminUser("user_admin", "user_target", "Target")).rejects.toMatchObject({
      status: 400
    });
  });

  it("prevents deleting the last enabled admin", async () => {
    queryMock
      .mockResolvedValueOnce({
        rows: [adminRow({ is_admin: true, mfa_enabled: true })],
        rowCount: 1
      } as never)
      .mockResolvedValueOnce({ rows: [{ count: "1" }], rowCount: 1 } as never);

    await expect(deleteAdminUser("user_admin", "user_target", "DELETE Target")).rejects.toMatchObject({
      status: 403
    });
  });

  it("hard-deletes a confirmed non-admin and records before/after events", async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [adminRow()], rowCount: 1 } as never)
      .mockResolvedValueOnce({ rows: [], rowCount: 1 } as never)
      .mockResolvedValueOnce({ rows: [], rowCount: 1 } as never);
    transactionQueryMock.mockImplementation(async (sql: string) => {
      if (sql.includes("to_regclass")) return { rows: [{ table_name: "memory_items" }], rowCount: 1 };
      if (sql.includes("DELETE FROM users")) return { rows: [], rowCount: 1 };
      return { rows: [], rowCount: 2 };
    });

    const result = await deleteAdminUser("user_admin", "user_target", "DELETE Target");

    expect(result).toMatchObject({
      deleted: true,
      targetUserId: "user_target",
      displayName: "Target"
    });
    expect(result.deletedRows.users).toBe(1);
    expect(result.deletedRows.memory_items).toBe(2);
    expect(withTransactionMock).toHaveBeenCalledOnce();
    expect(queryMock).toHaveBeenCalledWith(expect.stringContaining("INSERT INTO app_events"), [
      "evt_test",
      "user_admin",
      "api",
      "warn",
      "admin.user.delete_requested",
      "Admin requested hard delete for user Target",
      JSON.stringify({ targetUserId: "user_target" })
    ]);
    expect(queryMock).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO app_events"),
      expect.arrayContaining(["evt_test", "user_admin", "api", "warn", "admin.user.deleted"])
    );
  });
});

describe("bulkDeleteAdminUsers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    transactionQueryMock.mockResolvedValue({ rows: [], rowCount: 1 });
    withTransactionMock.mockImplementation(async (run) =>
      run({ query: transactionQueryMock } as never)
    );
  });

  it("requires the fixed bulk confirmation phrase", async () => {
    await expect(bulkDeleteAdminUsers("user_admin", ["user_target"], "nope")).rejects.toMatchObject({
      status: 400
    });
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("requires at least one selected id", async () => {
    await expect(bulkDeleteAdminUsers("user_admin", [], "DELETE SELECTED")).rejects.toMatchObject({
      status: 400
    });
  });

  it("skips self and admins; deletes the rest", async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [adminRow({ id: "user_admin", display_name: "Admin" })], rowCount: 1 } as never)
      .mockResolvedValueOnce({
        rows: [adminRow({ id: "user_admin2", display_name: "Other Admin", is_admin: true })],
        rowCount: 1
      } as never)
      .mockResolvedValueOnce({ rows: [adminRow({ id: "user_regular", display_name: "Regular" })], rowCount: 1 } as never)
      .mockResolvedValue({ rows: [], rowCount: 1 } as never);

    const result = await bulkDeleteAdminUsers(
      "user_admin",
      ["user_admin", "user_admin2", "user_regular"],
      "DELETE SELECTED"
    );

    expect(result.deletedCount).toBe(1);
    expect(result.deleted).toEqual([{ id: "user_regular", displayName: "Regular" }]);
    expect(result.skipped.map((entry) => entry.reason).sort()).toEqual(
      ["admin user", "cannot delete yourself"].sort()
    );
    expect(withTransactionMock).toHaveBeenCalledOnce();
  });
});

describe("disableAdminUser", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("prevents admins from disabling themselves", async () => {
    await expect(disableAdminUser("user_admin", "user_admin", "Admin")).rejects.toMatchObject({
      status: 403
    });
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("requires exact display-name confirmation", async () => {
    queryMock.mockResolvedValue({ rows: [adminRow()], rowCount: 1 } as never);

    await expect(disableAdminUser("user_admin", "user_target", "Wrong")).rejects.toMatchObject({
      status: 400
    });
  });

  it("prevents disabling the last enabled admin", async () => {
    queryMock
      .mockResolvedValueOnce({
        rows: [adminRow({ is_admin: true, mfa_enabled: true })],
        rowCount: 1
      } as never)
      .mockResolvedValueOnce({ rows: [{ count: "1" }], rowCount: 1 } as never);

    await expect(disableAdminUser("user_admin", "user_target", "Target")).rejects.toMatchObject({
      status: 403
    });
  });

  it("soft-disables a confirmed non-admin and records an event", async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [adminRow()], rowCount: 1 } as never)
      .mockResolvedValueOnce({ rows: [], rowCount: 1 } as never)
      .mockResolvedValueOnce({
        rows: [adminRow({ disabled_at: new Date("2026-06-05T01:00:00.000Z") })],
        rowCount: 1
      } as never);

    const user = await disableAdminUser("user_admin", "user_target", "Target");

    expect(user.disabledAt).toEqual(new Date("2026-06-05T01:00:00.000Z"));
    expect(queryMock).toHaveBeenCalledWith(expect.stringContaining("INSERT INTO app_events"), [
      "evt_test",
      "user_admin",
      "api",
      "warn",
      "admin.user.disable",
      "Admin disabled user Target",
      JSON.stringify({ targetUserId: "user_target" })
    ]);
  });
});
