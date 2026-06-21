import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import { config } from "../config.js";
import { unauthorized } from "../lib/httpError.js";
import { touchActivity } from "../services/activity.js";
import { isUserDisabled } from "../services/users.js";

export type AuthUser = { id: string; displayName: string };
export type AuthRequest = Request & { user?: AuthUser };

export function signToken(user: AuthUser): string {
  return jwt.sign({ sub: user.id, displayName: user.displayName }, config.jwtSecret, {
    expiresIn: config.jwtExpiresIn as jwt.SignOptions["expiresIn"]
  });
}

/**
 * Short-lived token issued after a correct passcode when MFA is required but
 * not yet satisfied. It carries `stage: "mfa"` and is ONLY accepted by the
 * MFA-verify endpoint — it cannot be used as a normal access token.
 */
export function signMfaPendingToken(user: AuthUser): string {
  return jwt.sign({ sub: user.id, displayName: user.displayName, stage: "mfa" }, config.jwtSecret, {
    expiresIn: "5m"
  });
}

/** Verify an MFA-pending token, returning the user or null if invalid/expired. */
export function verifyMfaPendingToken(token: string): AuthUser | null {
  try {
    const decoded = jwt.verify(token, config.jwtSecret, { algorithms: ["HS256"] }) as {
      sub: string;
      displayName: string;
      stage?: string;
    };
    if (decoded.stage !== "mfa") return null;
    return { id: decoded.sub, displayName: decoded.displayName };
  } catch {
    return null;
  }
}

function extractToken(req: Request): string | null {
  const header = req.header("authorization");
  if (!header || !header.toLowerCase().startsWith("bearer ")) return null;
  return header.slice(7).trim();
}

/** Require a valid bearer token and attach the user to the request. */
export async function authMiddleware(req: AuthRequest, _res: Response, next: NextFunction): Promise<void> {
  const token = extractToken(req);
  if (!token) {
    return next(unauthorized());
  }
  try {
    // Pin the algorithm so a token can't request a weaker/unexpected one
    // (algorithm-confusion defense).
    const decoded = jwt.verify(token, config.jwtSecret, { algorithms: ["HS256"] }) as {
      sub: string;
      displayName: string;
      stage?: string;
    };
    // Reject MFA-pending tokens here: they are only valid at the MFA-verify
    // endpoint, never as a full access token.
    if (decoded.stage === "mfa") {
      return next(unauthorized("MFA not completed"));
    }
    if (await isUserDisabled(decoded.sub)) {
      return next(unauthorized("Profile is disabled"));
    }
    req.user = { id: decoded.sub, displayName: decoded.displayName };
    // Best-effort activity bump; never blocks the request.
    void touchActivity(decoded.sub, decoded.displayName).catch(() => undefined);
    return next();
  } catch {
    return next(unauthorized("Invalid or expired token"));
  }
}

/** Read the authenticated user, throwing if the middleware did not run. */
export function getUser(req: AuthRequest): AuthUser {
  if (!req.user) {
    throw unauthorized("Missing user context");
  }
  return req.user;
}
