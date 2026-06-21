import { Router } from "express";
import { asyncHandler } from "../middleware/asyncHandler.js";
import { authMiddleware, getUser, type AuthRequest } from "../middleware/auth.js";
import { opportunitySchema, updateOpportunitySchema } from "../schemas.js";
import { toCsv } from "../lib/csv.js";
import {
  deleteOpportunity,
  getOpportunity,
  insertOpportunity,
  listOpportunities,
  updateOpportunity
} from "../services/opportunities.js";
import { pool } from "../db/pool.js";

export const opportunitiesRouter = Router();

opportunitiesRouter.use(authMiddleware);

const CSV_COLUMNS = [
  "id",
  "company",
  "title",
  "status",
  "priority",
  "jobUrl",
  "location",
  "nextAction",
  "nextActionDue",
  "decisionNotes",
  "responseDate",
  "createdAt",
  "updatedAt"
];

opportunitiesRouter.get(
  "/",
  asyncHandler(async (req: AuthRequest, res) => {
    res.json(await listOpportunities(getUser(req).id));
  })
);

// Registered before "/:id" so the literal path is not captured as an id.
opportunitiesRouter.get(
  "/export.csv",
  asyncHandler(async (req: AuthRequest, res) => {
    const opportunities = await listOpportunities(getUser(req).id);
    const csv = toCsv(CSV_COLUMNS, opportunities as Array<Record<string, unknown>>);
    res.setHeader("Content-Type", "text/csv");
    res.setHeader("Content-Disposition", "attachment; filename=opportunities.csv");
    res.send(csv);
  })
);

opportunitiesRouter.post(
  "/",
  asyncHandler(async (req: AuthRequest, res) => {
    const payload = opportunitySchema.parse(req.body);
    const created = await insertOpportunity(pool, getUser(req).id, payload);
    res.status(201).json(created);
  })
);

opportunitiesRouter.get(
  "/:id",
  asyncHandler(async (req: AuthRequest, res) => {
    res.json(await getOpportunity(getUser(req).id, req.params.id));
  })
);

opportunitiesRouter.put(
  "/:id",
  asyncHandler(async (req: AuthRequest, res) => {
    const patch = updateOpportunitySchema.parse(req.body);
    res.json(await updateOpportunity(getUser(req).id, req.params.id, patch));
  })
);

opportunitiesRouter.delete(
  "/:id",
  asyncHandler(async (req: AuthRequest, res) => {
    const deleted = await deleteOpportunity(getUser(req).id, req.params.id);
    res.json({ deleted });
  })
);
