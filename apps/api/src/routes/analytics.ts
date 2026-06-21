import { Router } from "express";
import { asyncHandler } from "../middleware/asyncHandler.js";
import { authMiddleware, getUser, type AuthRequest } from "../middleware/auth.js";
import { responseTimes, stageCounts } from "../services/analytics.js";

export const analyticsRouter = Router();

analyticsRouter.use(authMiddleware);

analyticsRouter.get(
  "/stage-counts",
  asyncHandler(async (req: AuthRequest, res) => {
    res.json(await stageCounts(getUser(req).id));
  })
);

analyticsRouter.get(
  "/response-times",
  asyncHandler(async (req: AuthRequest, res) => {
    res.json(await responseTimes(getUser(req).id));
  })
);
