import type { NextFunction, Response } from "express";
import { forbidden } from "../lib/httpError.js";
import { getUser, type AuthRequest } from "./auth.js";
import { getAdminAccessStatus } from "../services/adminUsers.js";

export async function requireAdmin(req: AuthRequest, _res: Response, next: NextFunction): Promise<void> {
  try {
    const user = getUser(req);
    const status = await getAdminAccessStatus(user.id);
    if (!status.isAdmin) {
      return next(
        forbidden(
          status.adminGrantedAt && !status.mfaEnabled
            ? "Admin access requires two-factor authentication"
            : "Admin access required"
        )
      );
    }
    return next();
  } catch (error) {
    return next(error);
  }
}

