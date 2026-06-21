import { config } from "./config.js";
import { createApp } from "./app.js";
import { migrate } from "./db/schema.js";
import { pool } from "./db/pool.js";
import { tickSelfCheck } from "./services/smartSearch.js";
import { checkUserDeletionCoverage } from "./services/adminUsers.js";
import { recordAppEventSafe } from "./services/appEvents.js";

async function start(): Promise<void> {
  await migrate();
  const app = createApp();
  const server = app.listen(config.port, () => {
    console.log(`API listening on :${config.port}`);
  });

  // Integration self-check: validate the smart-search tick SQL against the live schema
  // at boot, so a column/CTE regression logs loudly HERE instead of silently stalling
  // the tick for hours (see the 2026-06-07 `description`-missing-from-CTE incident).
  void tickSelfCheck().then((result) => {
    if (result.ok) {
      console.log(`Tick self-check passed (${result.checks.join(", ")})`);
    } else {
      console.error(`TICK SELF-CHECK FAILED after [${result.checks.join(", ")}]: ${result.error}`);
      void recordAppEventSafe({
        service: "smart-search",
        level: "error",
        event: "smart_search.selfcheck_failed",
        message: `Tick self-check failed: ${result.error}`,
        metadata: { checks: result.checks, error: result.error }
      });
    }
  });

  // Guard: every per-user table must be cleaned on user deletion (explicit list or FK
  // cascade), else a forgotten new table silently orphans rows (see 2026-06-07 cleanup).
  void checkUserDeletionCoverage().then((result) => {
    if (result.ok) {
      console.log(`User-deletion coverage OK (${result.total} per-user tables)`);
    } else {
      console.error(`USER-DELETION COVERAGE GAP — uncovered tables will orphan on delete: ${result.uncovered.join(", ")}`);
      void recordAppEventSafe({
        service: "api",
        level: "error",
        event: "admin.user_deletion_coverage_gap",
        message: `Per-user table(s) not covered by user deletion: ${result.uncovered.join(", ")}`,
        metadata: { uncovered: result.uncovered, total: result.total }
      });
    }
  });

  const shutdown = async (signal: string) => {
    console.log(`Received ${signal}, shutting down...`);
    server.close();
    await pool.end().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

start().catch((error) => {
  console.error("Failed to start API", error);
  process.exit(1);
});
