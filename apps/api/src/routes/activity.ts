import { Router } from "express";
import { asyncHandler } from "../middleware/asyncHandler.js";
import { authMiddleware, getUser, type AuthRequest } from "../middleware/auth.js";
import { activitySummary, touchActivity } from "../services/activity.js";

export const activityRouter = Router();

activityRouter.use(authMiddleware);

activityRouter.post(
  "/ping",
  asyncHandler(async (req: AuthRequest, res) => {
    const user = getUser(req);
    await touchActivity(user.id, user.displayName);
    res.json({ status: "ok" });
  })
);

activityRouter.get(
  "/summary",
  asyncHandler(async (_req: AuthRequest, res) => {
    res.json(await activitySummary());
  })
);
