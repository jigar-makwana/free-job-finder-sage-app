import type { NextFunction, Request, Response } from "express";
import { ZodError } from "zod";
import { HttpError } from "../lib/httpError.js";

/** 404 handler for unmatched routes. */
export function notFoundHandler(_req: Request, res: Response): void {
  res.status(404).json({ error: "Not found" });
}

/**
 * Central error handler. Converts known error shapes (HttpError, ZodError) into
 * structured responses and hides internal details on unexpected failures.
 */
export function errorHandler(
  err: unknown,
  _req: Request,
  res: Response,
  _next: NextFunction
): void {
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: err.message, details: err.details });
    return;
  }
  if (err instanceof ZodError) {
    res.status(400).json({ error: err.flatten() });
    return;
  }

  // body-parser / http-errors style failures carry a numeric status (e.g.
  // malformed JSON => 400 "entity.parse.failed", oversized body => 413). These
  // are client errors, not server faults, so surface the real 4xx instead of
  // masking them as a 500.
  const status = httpErrorStatus(err);
  if (status !== undefined && status >= 400 && status < 500) {
    const message =
      getErrorType(err) === "entity.parse.failed"
        ? "Malformed JSON in request body"
        : status === 413
          ? "Request body too large"
          : "Bad request";
    res.status(status).json({ error: message });
    return;
  }

  console.error("Unhandled error:", err);
  res.status(500).json({ error: "Internal server error" });
}

/** Read a numeric `status`/`statusCode` off an error, if present. */
function httpErrorStatus(err: unknown): number | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  const candidate = (err as { status?: unknown; statusCode?: unknown });
  const value = candidate.status ?? candidate.statusCode;
  return typeof value === "number" ? value : undefined;
}

function getErrorType(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  const value = (err as { type?: unknown }).type;
  return typeof value === "string" ? value : undefined;
}
