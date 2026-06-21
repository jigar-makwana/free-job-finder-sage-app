import { Router } from "express";
import { asyncHandler } from "../middleware/asyncHandler.js";
import { authMiddleware, getUser, type AuthRequest } from "../middleware/auth.js";
import { notFound } from "../lib/httpError.js";
import { aiConnectionCreateSchema, aiConnectionUpdateSchema } from "../schemas.js";
import { providerCatalog } from "../lib/aiProviders.js";
import { pingCloudConnection } from "../lib/ai.js";
import {
  createConnection,
  deleteConnection,
  listConnections,
  resolveCloudConnection,
  setDefaultConnection,
  updateConnection
} from "../services/aiConnections.js";

export const aiConnectionsRouter = Router();

aiConnectionsRouter.use(authMiddleware);

aiConnectionsRouter.get(
  "/providers",
  asyncHandler(async (_req: AuthRequest, res) => {
    res.json(providerCatalog());
  })
);

aiConnectionsRouter.get(
  "/",
  asyncHandler(async (req: AuthRequest, res) => {
    res.json(await listConnections(getUser(req).id));
  })
);

aiConnectionsRouter.post(
  "/",
  asyncHandler(async (req: AuthRequest, res) => {
    const input = aiConnectionCreateSchema.parse(req.body);
    const created = await createConnection(getUser(req).id, input);
    res.status(201).json(created);
  })
);

aiConnectionsRouter.patch(
  "/:id",
  asyncHandler(async (req: AuthRequest, res) => {
    const input = aiConnectionUpdateSchema.parse(req.body);
    const updated = await updateConnection(getUser(req).id, req.params.id, input);
    if (!updated) throw notFound("Connection not found");
    res.json(updated);
  })
);

aiConnectionsRouter.post(
  "/:id/default",
  asyncHandler(async (req: AuthRequest, res) => {
    const updated = await setDefaultConnection(getUser(req).id, req.params.id);
    if (!updated) throw notFound("Connection not found");
    res.json(updated);
  })
);

aiConnectionsRouter.post(
  "/:id/test",
  asyncHandler(async (req: AuthRequest, res) => {
    const connection = await resolveCloudConnection(getUser(req).id, req.params.id);
    if (!connection) throw notFound("Connection not found");
    try {
      await pingCloudConnection(connection);
      res.json({ ok: true });
    } catch (error) {
      res.json({ ok: false, error: error instanceof Error ? error.message : "Test failed" });
    }
  })
);

aiConnectionsRouter.delete(
  "/:id",
  asyncHandler(async (req: AuthRequest, res) => {
    const deleted = await deleteConnection(getUser(req).id, req.params.id);
    if (!deleted) throw notFound("Connection not found");
    res.json({ deleted: true });
  })
);
