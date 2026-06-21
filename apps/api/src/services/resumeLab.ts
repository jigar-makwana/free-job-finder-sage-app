import { query } from "../db/pool.js";
import { decryptNullable, decryptString, encryptNullable, encryptString } from "../lib/crypto.js";
import { badRequest, notFound, serviceUnavailable } from "../lib/httpError.js";
import { generateId } from "../lib/ids.js";
import { aiChat, withFairAiSlot } from "../lib/ai.js";
import { renderResumeDocx } from "../lib/resumeDocx.js";
import type { LocalAiBackend } from "../lib/localAi.js";
import { buildUnifiedMemoryContext } from "./unifiedMemory.js";
import { projectResumeBaseFacts } from "./factProjection.js";

export type ResumeReviewInput = {
  roleTarget: string;
  resumeText?: string;
  baseResumeId?: string;
  jobDescription?: string;
  company?: string;
  localBackend?: LocalAiBackend;
};

type ResumeBase = {
  id: string;
  label: string;
  fileName: string;
  fileExt: string;
  fileBase64: string;
  extractedText: string;
  updatedAt: Date;
  createdAt: Date;
};

type ResumeBaseListRow = {
  id: string;
  label: string;
  file_name: string;
  file_ext: string;
  updated_at: Date;
  created_at: Date;
};

type ResumeBaseUpload = {
  label?: string;
  fileName: string;
  fileBase64: string;
  extractedText: string;
};

type DownloadKind = "resume" | "cover-letter";

function extension(fileName: string): string {
  const match = /\.([a-z0-9]+)$/i.exec(fileName.trim());
  return match ? match[1].toLowerCase() : "txt";
}

function safeFilePart(value: string): string {
  return (value || "document")
    .replace(/[^a-z0-9]+/gi, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
    .toLowerCase();
}

function splitSections(reply: string) {
  const reviewMatch = reply.match(/REVIEW[\s\S]*?(?=RESUME_REWRITE|$)/i);
  const resumeMatch = reply.match(/RESUME_REWRITE[\s\S]*?(?=COVER_LETTER|$)/i);
  const coverMatch = reply.match(/COVER_LETTER[\s\S]*$/i);
  return {
    review: reviewMatch
      ? reviewMatch[0].replace(/^REVIEW\s*:?/i, "").trim()
      : "No structured review section returned.",
    improvedResume: resumeMatch ? resumeMatch[0].replace(/^RESUME_REWRITE\s*:?/i, "").trim() : reply,
    coverLetter: coverMatch
      ? coverMatch[0].replace(/^COVER_LETTER\s*:?/i, "").trim()
      : "No cover letter section returned."
  };
}

function toBaseApi(row: {
  id: string;
  label: string;
  file_name: string;
  file_ext: string;
  updated_at: Date;
  created_at: Date;
}) {
  return {
    id: row.id,
    label: row.label,
    fileName: row.file_name,
    fileExt: row.file_ext,
    updatedAt: row.updated_at,
    createdAt: row.created_at
  };
}

export async function listResumeBases(userId: string) {
  const result = await query<ResumeBaseListRow>(
    `SELECT id, label, file_name, file_ext, updated_at, created_at
     FROM resume_bases
     WHERE user_id = $1
     ORDER BY updated_at DESC
     LIMIT 50`,
    [userId]
  );
  return result.rows.map(toBaseApi);
}

export async function saveResumeBase(userId: string, input: ResumeBaseUpload) {
  const id = generateId("base");
  const label = (input.label || input.fileName).trim();
  await query(
    `INSERT INTO resume_bases (
       id, user_id, label, file_name, file_ext, file_base64, extracted_text
     ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      id,
      userId,
      label,
      input.fileName,
      extension(input.fileName),
      encryptString(input.fileBase64),
      encryptString(input.extractedText)
    ]
  );
  // Background: extract draft profile facts from the resume (AI). Fire-and-forget
  // so the upload responds immediately; failures are swallowed.
  void projectResumeBaseFacts(userId, {
    id,
    label,
    extractedText: input.extractedText
  }).catch((error) => {
    console.warn(
      "Resume fact projection skipped:",
      error instanceof Error ? error.message : error
    );
  });

  const bases = await listResumeBases(userId);
  return bases.find((base) => base.id === id) ?? bases[0];
}

/** Base resumes with their decrypted text, for fact re-projection / backfill. */
export async function listResumeBaseTexts(
  userId: string
): Promise<Array<{ id: string; label: string; extractedText: string }>> {
  const result = await query(
    `SELECT id, label, extracted_text FROM resume_bases WHERE user_id = $1 ORDER BY updated_at DESC LIMIT 50`,
    [userId]
  );
  return result.rows.map((row) => ({
    id: row.id,
    label: row.label,
    extractedText: decryptString(row.extracted_text)
  }));
}

export async function deleteResumeBase(userId: string, id: string): Promise<boolean> {
  const result = await query("DELETE FROM resume_bases WHERE user_id = $1 AND id = $2", [userId, id]);
  return (result.rowCount ?? 0) > 0;
}

async function getResumeBase(userId: string, id: string): Promise<ResumeBase | null> {
  const result = await query(
    `SELECT id, label, file_name, file_ext, file_base64, extracted_text, updated_at, created_at
     FROM resume_bases
     WHERE user_id = $1 AND id = $2
     LIMIT 1`,
    [userId, id]
  );
  const row = result.rows[0];
  return row
    ? {
        id: row.id,
        label: row.label,
        fileName: row.file_name,
        fileExt: row.file_ext,
        fileBase64: decryptString(row.file_base64),
        extractedText: decryptString(row.extracted_text),
        updatedAt: row.updated_at,
        createdAt: row.created_at
      }
    : null;
}

function reviewPrompt(input: ResumeReviewInput, resumeText: string, profileContext = ""): string {
  const roleContext = input.jobDescription?.trim()
    ? `\nRole description:\n${input.jobDescription.trim().slice(0, 7000)}`
    : "";
  const profileBlock = profileContext
    ? `\nKnown user profile (durable facts — use to choose what to emphasize and the cover-letter angle; do NOT invent experience beyond the base resume):\n${profileContext}\n`
    : "";
  return `You are a senior career coach. Use only truthful facts from the base resume, tailor the content to the target role, and return three sections exactly named REVIEW, RESUME_REWRITE, COVER_LETTER.

Target role: ${input.roleTarget}
Company: ${input.company || "N/A"}${roleContext}
${profileBlock}
Base resume text:
${resumeText.slice(0, 10000)}`;
}

export async function reviewResume(userId: string, input: ResumeReviewInput) {
  const base = input.baseResumeId ? await getResumeBase(userId, input.baseResumeId) : null;
  if (input.baseResumeId && !base) throw notFound("Base resume not found");

  const resumeText = (base?.extractedText || input.resumeText || "").trim();
  if (!resumeText) throw badRequest("Upload or select a base resume first");

  // Durable user-profile facts (goals, strengths, skills) + relevant semantic
  // memory tailor the output via the shared unified-memory builder. Best-effort.
  const { contextText: profileSummary } = await buildUnifiedMemoryContext(userId, "resume_rewrite", {
    query: `${input.roleTarget} ${input.jobDescription ?? ""}`.trim().slice(0, 600)
  });

  let reply: string;
  try {
    reply = await withFairAiSlot(userId, () =>
      aiChat(
        [
          {
            role: "system",
            content:
              "You are an expert resume and cover letter strategist. Return sections exactly with headings REVIEW, RESUME_REWRITE, COVER_LETTER."
          },
          { role: "user", content: reviewPrompt(input, resumeText, profileSummary) }
        ],
        "local",
        undefined,
        input.localBackend
      )
    );
  } catch (error) {
    throw serviceUnavailable(
      "Resume AI unavailable",
      error instanceof Error ? error.message : "Unknown error"
    );
  }

  const { review, improvedResume, coverLetter } = splitSections(reply);
  const id = generateId("resume");
  const resumeDocx = await renderResumeDocx({
    title: `${input.roleTarget} Resume`,
    body: improvedResume,
    baseFileName: base?.fileName,
    baseFileBase64: base?.fileBase64,
    variantSeed: `${userId}:${id}:resume`
  });
  const coverLetterDocx = await renderResumeDocx({
    title: input.company ? `Cover Letter - ${input.company}` : "Cover Letter",
    body: coverLetter,
    baseFileName: base?.fileName,
    baseFileBase64: base?.fileBase64,
    variantSeed: `${userId}:${id}:cover`
  });

  await query(
    `INSERT INTO resume_lab (
       id, user_id, role_target, resume_text, job_description, company, review,
       improved_resume, cover_letter, base_resume_id, resume_docx, cover_letter_docx
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [
      id,
      userId,
      input.roleTarget,
      encryptString(resumeText),
      encryptNullable(input.jobDescription),
      input.company ?? null,
      encryptString(review),
      encryptString(improvedResume),
      encryptString(coverLetter),
      base?.id ?? null,
      encryptString(resumeDocx.toString("base64")),
      encryptString(coverLetterDocx.toString("base64"))
    ]
  );

  return {
    id,
    review,
    improvedResume,
    coverLetter,
    resumeDownloadUrl: `/api/resume-lab/${id}/download/resume`,
    coverLetterDownloadUrl: `/api/resume-lab/${id}/download/cover-letter`
  };
}

export async function listResumes(userId: string) {
  const result = await query(
    `SELECT r.id, r.role_target, r.company, r.job_description, r.resume_text, r.review,
            r.improved_resume, r.cover_letter, r.base_resume_id, r.resume_docx,
            r.cover_letter_docx, r.updated_at, r.created_at, b.label AS base_label
     FROM resume_lab r
     LEFT JOIN resume_bases b ON b.id = r.base_resume_id AND b.user_id = r.user_id
     WHERE r.user_id = $1
     ORDER BY r.updated_at DESC
     LIMIT 25`,
    [userId]
  );
  return result.rows.map((row) => ({
    id: row.id,
    roleTarget: row.role_target,
    company: row.company,
    jobDescription: decryptNullable(row.job_description),
    resumeText: decryptNullable(row.resume_text),
    review: decryptNullable(row.review),
    improvedResume: decryptNullable(row.improved_resume),
    coverLetter: decryptNullable(row.cover_letter),
    baseResumeId: row.base_resume_id,
    baseResumeLabel: row.base_label,
    resumeDownloadUrl: `/api/resume-lab/${row.id}/download/resume`,
    coverLetterDownloadUrl: `/api/resume-lab/${row.id}/download/cover-letter`,
    hasResumeDocx: Boolean(row.resume_docx),
    hasCoverLetterDocx: Boolean(row.cover_letter_docx),
    updatedAt: row.updated_at,
    createdAt: row.created_at
  }));
}

export async function getGeneratedDocument(userId: string, id: string, kind: DownloadKind) {
  const result = await query(
    `SELECT r.id, r.role_target, r.company, r.improved_resume, r.cover_letter,
            r.resume_docx, r.cover_letter_docx, b.file_name, b.file_base64
     FROM resume_lab r
     LEFT JOIN resume_bases b ON b.id = r.base_resume_id AND b.user_id = r.user_id
     WHERE r.user_id = $1 AND r.id = $2
     LIMIT 1`,
    [userId, id]
  );
  const row = result.rows[0];
  if (!row) throw notFound("Resume Lab result not found");

  const storedBase64 = decryptString(kind === "resume" ? row.resume_docx : row.cover_letter_docx);
  const body = decryptNullable(kind === "resume" ? row.improved_resume : row.cover_letter) || "";
  const bytes = storedBase64
    ? Buffer.from(storedBase64, "base64")
    : await renderResumeDocx({
        title: kind === "resume" ? `${row.role_target} Resume` : `Cover Letter - ${row.company || "Role"}`,
        body,
        baseFileName: row.file_name,
        baseFileBase64: decryptString(row.file_base64),
        variantSeed: `${userId}:${id}:${kind}`
      });

  const prefix = kind === "resume" ? "resume" : "cover-letter";
  return {
    fileName: `${prefix}-${safeFilePart(row.company || row.role_target)}.docx`,
    bytes
  };
}
