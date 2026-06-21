import { Router } from "express";
import { asyncHandler } from "../middleware/asyncHandler.js";
import { authMiddleware, getUser, type AuthRequest } from "../middleware/auth.js";
import { badRequest, notFound } from "../lib/httpError.js";
import { extractText } from "../lib/fileText.js";
import { formatUsStateName, US_STATE_NAMES } from "../lib/location.js";
import {
  roleSearchProfileSchema,
  roleSearchRequestSchema,
  smartSearchCriteriaExtractSchema,
  smartSearchCriteriaSchema
} from "../schemas.js";
import {
  deleteProfile,
  getLatestProfileApi,
  getProfileByIdApi,
  listProfilesApi,
  saveProfile
} from "../services/roleProfiles.js";
import { CRITERIA_MAX_CHARS, getCriteria, saveCriteria } from "../services/smartSearchCriteria.js";
import { runRoleSearch } from "../services/roleSearch.js";

export const roleSearchRouter = Router();

roleSearchRouter.use(authMiddleware);

roleSearchRouter.get(
  "/us-states",
  asyncHandler(async (_req: AuthRequest, res) => {
    res.json(
      US_STATE_NAMES.map((state) => ({
        value: state,
        label: formatUsStateName(state)
      }))
    );
  })
);

roleSearchRouter.get(
  "/profile",
  asyncHandler(async (req: AuthRequest, res) => {
    res.json(await getLatestProfileApi(getUser(req).id));
  })
);

roleSearchRouter.get(
  "/profiles",
  asyncHandler(async (req: AuthRequest, res) => {
    res.json(await listProfilesApi(getUser(req).id));
  })
);

roleSearchRouter.get(
  "/profile/:id",
  asyncHandler(async (req: AuthRequest, res) => {
    const profile = await getProfileByIdApi(getUser(req).id, req.params.id);
    if (!profile) throw notFound("Profile not found");
    res.json(profile);
  })
);

roleSearchRouter.post(
  "/profile",
  asyncHandler(async (req: AuthRequest, res) => {
    const user = getUser(req);
    const input = roleSearchProfileSchema.parse(req.body);
    await saveProfile(user.id, input);
    res.json({ status: "saved" });
  })
);

roleSearchRouter.delete(
  "/profile/:id",
  asyncHandler(async (req: AuthRequest, res) => {
    const deleted = await deleteProfile(getUser(req).id, req.params.id);
    if (!deleted) throw notFound("Profile not found");
    res.json({ status: "deleted" });
  })
);

roleSearchRouter.post(
  "/run",
  asyncHandler(async (req: AuthRequest, res) => {
    const input = roleSearchRequestSchema.parse(req.body ?? {});
    const matches = await runRoleSearch(getUser(req).id, input);
    res.json({ matches });
  })
);

// --- Custom AI filtering criteria (per user) ---

roleSearchRouter.get(
  "/criteria",
  asyncHandler(async (req: AuthRequest, res) => {
    const { criteria, enabled, sourceName, updatedAt } = await getCriteria(getUser(req).id);
    res.json({ criteria, enabled, sourceName, updatedAt, maxChars: CRITERIA_MAX_CHARS });
  })
);

roleSearchRouter.post(
  "/criteria",
  asyncHandler(async (req: AuthRequest, res) => {
    const input = smartSearchCriteriaSchema.parse(req.body ?? {});
    const saved = await saveCriteria(getUser(req).id, input);
    res.json({ criteria: saved.criteria, enabled: saved.enabled, sourceName: saved.sourceName, updatedAt: saved.updatedAt });
  })
);

// Extract plain text from an uploaded file (md/txt/pdf/docx) so the user can upload a
// criteria document instead of pasting it. Returns the text; the client reviews then saves.
roleSearchRouter.post(
  "/criteria/extract",
  asyncHandler(async (req: AuthRequest, res) => {
    const { fileName, fileBase64 } = smartSearchCriteriaExtractSchema.parse(req.body ?? {});
    let bytes: Buffer;
    try {
      bytes = Buffer.from(fileBase64, "base64");
    } catch {
      throw badRequest("Could not decode the uploaded file");
    }
    const text = (await extractText(fileName, bytes)).trim();
    if (!text) throw badRequest("No readable text found in the uploaded file");
    res.json({ text: text.slice(0, CRITERIA_MAX_CHARS), truncated: text.length > CRITERIA_MAX_CHARS });
  })
);
