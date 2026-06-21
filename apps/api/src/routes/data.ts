import { Router } from "express";
import { parse } from "csv-parse/sync";
import { asyncHandler } from "../middleware/asyncHandler.js";
import { authMiddleware, getUser, type AuthRequest } from "../middleware/auth.js";
import { importCsvSchema, importJsonSchema } from "../schemas.js";
import { csvRecordToOpportunity } from "../lib/csv.js";
import { listCompanies } from "../services/companies.js";
import {
  appendOpportunityPayloads,
  cleanupDummyData,
  listOpportunities,
  replaceFromJson
} from "../services/opportunities.js";

/** Backup / import / cleanup endpoints (mounted at /api). */
export const dataRouter = Router();

dataRouter.use(authMiddleware);

dataRouter.get(
  "/backup",
  asyncHandler(async (req: AuthRequest, res) => {
    const userId = getUser(req).id;
    const [companies, opportunities] = await Promise.all([
      listCompanies(userId),
      listOpportunities(userId)
    ]);
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Content-Disposition", "attachment; filename=backup.json");
    res.send(JSON.stringify({ companies, opportunities }, null, 2));
  })
);

dataRouter.post(
  "/import/json",
  asyncHandler(async (req: AuthRequest, res) => {
    const userId = getUser(req).id;
    const input = importJsonSchema.parse(req.body);
    await replaceFromJson(userId, input);
    const opportunities = await listOpportunities(userId);
    res.json({ status: "imported", count: opportunities.length });
  })
);

dataRouter.post(
  "/import/csv",
  asyncHandler(async (req: AuthRequest, res) => {
    const { csv } = importCsvSchema.parse(req.body);
    const records = parse(csv, {
      columns: true,
      skip_empty_lines: true,
      trim: true
    }) as Record<string, string>[];
    const payloads = records.map(csvRecordToOpportunity).filter((p) => p.company && p.title);
    const createdCount = await appendOpportunityPayloads(getUser(req).id, payloads);
    res.json({ status: "imported", createdCount });
  })
);

dataRouter.post(
  "/cleanup-dummy",
  asyncHandler(async (req: AuthRequest, res) => {
    const removed = await cleanupDummyData(getUser(req).id);
    res.json({ status: "cleaned", removed });
  })
);
