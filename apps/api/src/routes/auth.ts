import { Router } from "express";
import { asyncHandler } from "../middleware/asyncHandler.js";
import {
  authMiddleware,
  getUser,
  signMfaPendingToken,
  signToken,
  verifyMfaPendingToken,
  type AuthRequest
} from "../middleware/auth.js";
import { HttpError, unauthorized } from "../lib/httpError.js";
import { assertNotLockedOut, recordFailure, recordSuccess } from "../lib/lockout.js";
import { safeLower } from "../lib/text.js";
import { loginSchema, mfaCodeSchema, mfaVerifySchema, signupSchema } from "../schemas.js";
import { authenticateUser, createUser } from "../services/users.js";
import { recordAppEventSafe } from "../services/appEvents.js";
import {
  disableMfa,
  enableMfa,
  getMfaStatus,
  startMfaSetup,
  verifyMfaForLogin
} from "../services/mfa.js";

export const authRouter = Router();

authRouter.post(
  "/signup",
  asyncHandler(async (req, res) => {
    const { displayName, passcode } = signupSchema.parse(req.body);
    const user = await createUser(displayName, passcode);
    void recordAppEventSafe({
      userId: user.id,
      service: "api",
      level: "info",
      event: "auth.signup",
      message: "Profile created",
      metadata: { displayName: user.displayName }
    });
    res.status(201).json({ token: signToken(user), user });
  })
);

authRouter.post(
  "/login",
  asyncHandler(async (req, res) => {
    const { displayName, passcode } = loginSchema.parse(req.body);
    // Lock out by profile + client IP after repeated failures (defense in depth
    // alongside the per-IP rate limiter).
    const lockoutKey = `${safeLower(displayName)}:${req.ip ?? "unknown"}`;
    assertNotLockedOut(lockoutKey);

    let user;
    try {
      user = await authenticateUser(displayName, passcode);
    } catch (error) {
      // Only count genuine credential rejections toward lockout.
      if (error instanceof HttpError && error.status === 401) {
        recordFailure(lockoutKey);
      }
      void recordAppEventSafe({
        service: "api",
        level: "warn",
        event: "auth.login.failed",
        message: "Login failed",
        metadata: {
          displayNameLower: safeLower(displayName),
          status: error instanceof HttpError ? error.status : undefined
        }
      });
      throw error;
    }

    // Passcode was correct — clear passcode lockout regardless of MFA.
    recordSuccess(lockoutKey);

    const { enabled } = await getMfaStatus(user.id);
    if (enabled) {
      // Don't issue a full token yet; require the second factor.
      void recordAppEventSafe({
        userId: user.id,
        service: "api",
        level: "info",
        event: "auth.login.mfa_required",
        message: "Login passcode accepted; MFA required"
      });
      return res.json({ mfaRequired: true, mfaToken: signMfaPendingToken(user) });
    }
    void recordAppEventSafe({
      userId: user.id,
      service: "api",
      level: "info",
      event: "auth.login.success",
      message: "Login completed"
    });
    res.json({ token: signToken(user), user });
  })
);

// Second login step: exchange an MFA-pending token + a TOTP/recovery code for a
// real access token.
authRouter.post(
  "/mfa/verify",
  asyncHandler(async (req, res) => {
    const { mfaToken, code } = mfaVerifySchema.parse(req.body);
    const user = verifyMfaPendingToken(mfaToken);
    if (!user) throw unauthorized("MFA session expired. Sign in again.");

    const mfaKey = `mfa:${user.id}`;
    assertNotLockedOut(mfaKey);

    const ok = await verifyMfaForLogin(user.id, code);
    if (!ok) {
      recordFailure(mfaKey);
      void recordAppEventSafe({
        userId: user.id,
        service: "api",
        level: "warn",
        event: "auth.mfa.failed",
        message: "MFA verification failed"
      });
      throw unauthorized("Invalid two-factor code");
    }
    recordSuccess(mfaKey);
    void recordAppEventSafe({
      userId: user.id,
      service: "api",
      level: "info",
      event: "auth.mfa.success",
      message: "MFA login completed"
    });
    res.json({ token: signToken(user), user });
  })
);

authRouter.get(
  "/me",
  authMiddleware,
  asyncHandler(async (req: AuthRequest, res) => {
    res.json(getUser(req));
  })
);

authRouter.get(
  "/mfa/status",
  authMiddleware,
  asyncHandler(async (req: AuthRequest, res) => {
    res.json(await getMfaStatus(getUser(req).id));
  })
);

// Begin enrollment: returns the secret + otpauth URI to add to an authenticator.
authRouter.post(
  "/mfa/setup",
  authMiddleware,
  asyncHandler(async (req: AuthRequest, res) => {
    const user = getUser(req);
    res.json(await startMfaSetup(user.id, user.displayName));
  })
);

// Confirm enrollment with a code; returns one-time recovery codes.
authRouter.post(
  "/mfa/enable",
  authMiddleware,
  asyncHandler(async (req: AuthRequest, res) => {
    const { code } = mfaCodeSchema.parse(req.body);
    const user = getUser(req);
    const result = await enableMfa(user.id, code);
    void recordAppEventSafe({
      userId: user.id,
      service: "api",
      level: "info",
      event: "auth.mfa.enabled",
      message: "MFA enabled"
    });
    res.json(result);
  })
);

// Disable MFA after verifying a current TOTP or recovery code.
authRouter.post(
  "/mfa/disable",
  authMiddleware,
  asyncHandler(async (req: AuthRequest, res) => {
    const { code } = mfaCodeSchema.parse(req.body);
    const user = getUser(req);
    await disableMfa(user.id, code);
    void recordAppEventSafe({
      userId: user.id,
      service: "api",
      level: "warn",
      event: "auth.mfa.disabled",
      message: "MFA disabled"
    });
    res.json({ ok: true });
  })
);
