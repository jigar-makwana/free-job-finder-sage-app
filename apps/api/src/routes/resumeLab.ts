import { Router } from "express";
import { asyncHandler } from "../middleware/asyncHandler.js";
import { authMiddleware, getUser, type AuthRequest } from "../middleware/auth.js";
import { badRequest, notFound } from "../lib/httpError.js";
import { extractText } from "../lib/fileText.js";
import { DOCX_MIME } from "../lib/resumeDocx.js";
import { resumeBaseUploadSchema, resumeExtractSchema, resumeReviewSchema } from "../schemas.js";
import {
  deleteResumeBase,
  getGeneratedDocument,
  listResumeBases,
  listResumes,
  reviewResume,
  saveResumeBase
} from "../services/resumeLab.js";

export const resumeLabRouter = Router();

resumeLabRouter.use(authMiddleware);

resumeLabRouter.get(
  "/",
  asyncHandler(async (req: AuthRequest, res) => {
    res.json(await listResumes(getUser(req).id));
  })
);

resumeLabRouter.get(
  "/bases",
  asyncHandler(async (req: AuthRequest, res) => {
    res.json(await listResumeBases(getUser(req).id));
  })
);

resumeLabRouter.post(
  "/bases",
  asyncHandler(async (req: AuthRequest, res) => {
    const input = resumeBaseUploadSchema.parse(req.body);
    const bytes = Buffer.from(input.fileBase64, "base64");
    if (bytes.length === 0) throw badRequest("Empty or invalid file data");

    let text: string;
    try {
      text = await extractText(input.fileName, bytes);
    } catch {
      throw badRequest("Could not read the uploaded file");
    }

    if (!text.trim()) {
      throw badRequest("No readable text found in the uploaded file");
    }
    res.json(
      await saveResumeBase(getUser(req).id, {
        label: input.label,
        fileName: input.fileName,
        fileBase64: input.fileBase64,
        extractedText: text
      })
    );
  })
);

resumeLabRouter.delete(
  "/bases/:id",
  asyncHandler(async (req: AuthRequest, res) => {
    const ok = await deleteResumeBase(getUser(req).id, req.params.id);
    if (!ok) throw notFound("Base resume not found");
    res.json({ deleted: true });
  })
);

resumeLabRouter.post(
  "/review",
  asyncHandler(async (req: AuthRequest, res) => {
    const input = resumeReviewSchema.parse(req.body);
    res.json(await reviewResume(getUser(req).id, input));
  })
);

resumeLabRouter.get(
  "/:id/download/:kind",
  asyncHandler(async (req: AuthRequest, res) => {
    if (req.params.kind !== "resume" && req.params.kind !== "cover-letter") {
      throw notFound("Generated document not found");
    }
    const doc = await getGeneratedDocument(getUser(req).id, req.params.id, req.params.kind);
    res.setHeader("Content-Type", DOCX_MIME);
    res.setHeader("Content-Disposition", `attachment; filename="${doc.fileName}"`);
    res.send(doc.bytes);
  })
);

// Extract plain text from an uploaded resume file (pdf/docx/txt/md/etc.) so the
// user can upload instead of pasting. Returns the text for review/edit before
// it is sent to the AI review step. Uses the shared file-text extractor.
resumeLabRouter.post(
  "/extract",
  asyncHandler(async (req: AuthRequest, res) => {
    const input = resumeExtractSchema.parse(req.body);
    const bytes = Buffer.from(input.fileBase64, "base64");
    if (bytes.length === 0) throw badRequest("Empty or invalid file data");

    let text: string;
    try {
      text = await extractText(input.fileName, bytes);
    } catch {
      throw badRequest("Could not read the uploaded file");
    }

    if (!text.trim()) {
      throw badRequest("No readable text found in the uploaded file");
    }
    res.json({ fileName: input.fileName, text });
  })
);
