import cors, { type CorsOptions } from "cors";
import express from "express";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import { config } from "./config.js";
import { errorHandler, notFoundHandler } from "./middleware/error.js";
import { authRouter } from "./routes/auth.js";
import { activityRouter } from "./routes/activity.js";
import { adminRouter } from "./routes/admin.js";
import { aiRouter } from "./routes/ai.js";
import { aiConnectionsRouter } from "./routes/aiConnections.js";
import { analyticsRouter } from "./routes/analytics.js";
import { dataRouter } from "./routes/data.js";
import { internalRouter } from "./routes/internal.js";
import { jobSourcesRouter } from "./routes/jobSources.js";
import { opportunitiesRouter } from "./routes/opportunities.js";
import { resumeLabRouter } from "./routes/resumeLab.js";
import { roleSearchRouter } from "./routes/roleSearch.js";

function corsOptions(): CorsOptions {
  // Empty allowlist => reflect the request origin (convenient for local-first,
  // single-origin use). A configured allowlist restricts cross-origin access.
  if (config.corsAllowedOrigins.length === 0) {
    return { origin: true };
  }
  return {
    origin(origin, callback) {
      if (!origin || config.corsAllowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      callback(new Error("Origin not allowed by CORS"));
    }
  };
}

export function createApp() {
  const app = express();

  app.disable("x-powered-by");
  // Trust exactly one proxy hop (the app's nginx). This makes req.ip the real
  // client address from X-Forwarded-For so the rate limiter and login lockout
  // key per client instead of lumping everyone under nginx's IP. nginx appends
  // the true peer as the last XFF entry, so a client-forged header is ignored.
  app.set("trust proxy", 1);
  app.use(helmet());
  app.use(cors(corsOptions()));
  // File imports / batch uploads carry base64-encoded file bytes; allow a larger
  // body for those routes. Registered first so the global 5mb parser skips an
  // already-parsed body.
  app.use(
    [
      "/api/job-sources/import",
      "/api/job-sources/batch",
      "/api/resume-lab/extract",
      "/api/resume-lab/bases"
    ],
    express.json({ limit: "15mb" })
  );
  app.use(express.json({ limit: "5mb" }));

  app.get("/health", (_req, res) => res.json({ status: "ok" }));

  // Throttle credential endpoints to slow down brute-force attempts.
  const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many attempts, please try again later" }
  });
  app.use("/api/auth/login", authLimiter);
  app.use("/api/auth/signup", authLimiter);
  app.use("/api/auth/mfa/verify", authLimiter);

  app.use("/api/auth", authRouter);
  app.use("/api/activity", activityRouter);
  app.use("/api/admin", adminRouter);
  app.use("/api/ai", aiRouter);
  app.use("/api/connections", aiConnectionsRouter);
  app.use("/api/analytics", analyticsRouter);
  app.use("/api/opportunities", opportunitiesRouter);
  app.use("/api/resume-lab", resumeLabRouter);
  app.use("/api/role-search", roleSearchRouter);
  app.use("/api/internal", internalRouter);
  app.use("/api", dataRouter);
  app.use("/api", jobSourcesRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
