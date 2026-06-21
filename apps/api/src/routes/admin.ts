import { Router } from "express";
import { z } from "zod";
import { asyncHandler } from "../middleware/asyncHandler.js";
import { authMiddleware, getUser, type AuthRequest } from "../middleware/auth.js";
import { requireAdmin } from "../middleware/admin.js";
import {
  bulkDeleteAdminUsers,
  deleteAdminUser,
  disableAdminUser,
  getAdminAccessStatus,
  listAdminUsers,
  restoreAdminUser
} from "../services/adminUsers.js";
import {
  getAdminHealth,
  getAdminMetrics,
  getEventStats,
  getJobSourceStatus,
  getWebSearchDiscovery,
  getObservability,
  getThroughput,
  listAdminLogs
} from "../services/adminDashboard.js";

export const adminRouter = Router();

adminRouter.use(authMiddleware);

adminRouter.get(
  "/me",
  asyncHandler(async (req: AuthRequest, res) => {
    const user = getUser(req);
    const status = await getAdminAccessStatus(user.id);
    res.json({
      user,
      ...status,
      needsMfaForBootstrap: status.bootstrapCandidate && !status.mfaEnabled && !status.isAdmin
    });
  })
);

async function callerIsAdmin(req: AuthRequest): Promise<boolean> {
  return (await getAdminAccessStatus(getUser(req).id)).isAdmin;
}

// --- Read-only observability: any authenticated user may view. Per-user identity
// and activity data is stripped SERVER-SIDE for non-admins, so it never leaves the
// server — the browser cannot reveal what it never received. ---

adminRouter.get(
  "/health",
  asyncHandler(async (_req: AuthRequest, res) => {
    res.json(await getAdminHealth());
  })
);

adminRouter.get(
  "/event-stats",
  asyncHandler(async (req: AuthRequest, res) => {
    const fromMs = Number(req.query.from);
    const toMs = Number(req.query.to);
    res.json(
      await getEventStats({
        fromMs: Number.isFinite(fromMs) ? fromMs : undefined,
        toMs: Number.isFinite(toMs) ? toMs : undefined
      })
    );
  })
);

adminRouter.get(
  "/throughput",
  asyncHandler(async (req: AuthRequest, res) => {
    const days = Number(req.query.days);
    const throughput = await getThroughput(Number.isFinite(days) ? days : 14);
    if (await callerIsAdmin(req)) {
      res.json(throughput);
      return;
    }
    // Read-only: aggregate only, no per-user breakdown.
    res.json({ days: throughput.days, users: [], byUser: {}, all: throughput.all });
  })
);

adminRouter.get(
  "/observability",
  asyncHandler(async (req: AuthRequest, res) => {
    const observability = await getObservability();
    if (await callerIsAdmin(req)) {
      res.json(observability);
      return;
    }
    // Read-only: drop per-user freshness and per-user tick identities.
    res.json({ ...observability, ticks: [], users: [] });
  })
);

adminRouter.get(
  "/job-sources",
  asyncHandler(async (_req: AuthRequest, res) => {
    // Aggregate per-provider status + quotas (no per-user identity) — read-only safe.
    res.json(await getJobSourceStatus());
  })
);

adminRouter.get(
  "/web-search-results",
  asyncHandler(async (req: AuthRequest, res) => {
    const limit = Number(req.query.limit);
    res.json(await getWebSearchDiscovery(Number.isFinite(limit) ? limit : 50));
  })
);

// --- Everything below is full-admin only (admin flag + MFA). ---
adminRouter.use(requireAdmin);

adminRouter.get(
  "/metrics",
  asyncHandler(async (_req: AuthRequest, res) => {
    res.json(await getAdminMetrics());
  })
);

adminRouter.get(
  "/users",
  asyncHandler(async (_req: AuthRequest, res) => {
    res.json(await listAdminUsers());
  })
);

const disableSchema = z.object({
  confirmation: z.string().min(1).max(200)
});

const deleteSchema = z.object({
  confirmation: z.string().min(1).max(220)
});

adminRouter.post(
  "/users/:id/disable",
  asyncHandler(async (req: AuthRequest, res) => {
    const input = disableSchema.parse(req.body);
    res.json(await disableAdminUser(getUser(req).id, req.params.id, input.confirmation));
  })
);

adminRouter.post(
  "/users/:id/restore",
  asyncHandler(async (req: AuthRequest, res) => {
    res.json(await restoreAdminUser(getUser(req).id, req.params.id));
  })
);

adminRouter.delete(
  "/users/:id",
  asyncHandler(async (req: AuthRequest, res) => {
    const input = deleteSchema.parse(req.body);
    res.json(await deleteAdminUser(getUser(req).id, req.params.id, input.confirmation));
  })
);

const bulkDeleteSchema = z.object({
  userIds: z.array(z.string().min(1)).min(1).max(200),
  confirmation: z.string().min(1).max(60)
});

adminRouter.post(
  "/users/bulk-delete",
  asyncHandler(async (req: AuthRequest, res) => {
    const input = bulkDeleteSchema.parse(req.body);
    res.json(await bulkDeleteAdminUsers(getUser(req).id, input.userIds, input.confirmation));
  })
);

const logsQuerySchema = z.object({
  service: z.string().min(1).max(80).optional(),
  level: z.enum(["info", "warn", "error"]).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional()
});

adminRouter.get(
  "/logs",
  asyncHandler(async (req: AuthRequest, res) => {
    const query = logsQuerySchema.parse(req.query);
    res.json(await listAdminLogs(query));
  })
);
