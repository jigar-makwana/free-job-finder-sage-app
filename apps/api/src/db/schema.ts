import { pool } from "./pool.js";
import { config } from "../config.js";
import type { PoolClient } from "pg";

// Arbitrary constant identifying this app's migration lock.
const MIGRATION_LOCK_KEY = 873214905;

/**
 * Idempotent schema bootstrap. Every table former MongoDB collections used now
 * lives in Postgres, so the app depends on a single database engine.
 *
 * Runs under a session-level advisory lock so that concurrent boots (e.g. two
 * pods during a rolling restart) serialize: `CREATE INDEX IF NOT EXISTS` is not
 * race-safe and can otherwise fail with a pg_class duplicate-key error.
 *
 * This is intentionally a simple "CREATE ... IF NOT EXISTS" migration-on-boot;
 * for a larger deployment swap this for a real migration tool.
 */
export async function migrate(): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);
    try {
      await runMigration(client);
      if (config.memoryEnabled) {
        await runMemoryMigration(client);
      }
    } finally {
      await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY]);
    }
  } finally {
    client.release();
  }
}

async function runMigration(client: PoolClient): Promise<void> {
  const query = (text: string) => client.query(text);
  await query(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      display_name TEXT NOT NULL,
      display_name_lower TEXT NOT NULL UNIQUE,
      passcode_hash TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS companies (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      name_normalized TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (user_id, name_normalized)
    );
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS opportunities (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      company_id TEXT,
      title TEXT NOT NULL,
      status TEXT NOT NULL,
      priority TEXT,
      job_url TEXT,
      location TEXT,
      next_action TEXT,
      next_action_due DATE,
      decision_notes TEXT,
      response_date DATE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS ai_memory (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS user_activity (
      user_id TEXT PRIMARY KEY,
      display_name TEXT NOT NULL,
      last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS app_events (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      service TEXT NOT NULL,
      level TEXT NOT NULL,
      event TEXT NOT NULL,
      message TEXT NOT NULL,
      metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS resume_lab (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      role_target TEXT NOT NULL,
      resume_text TEXT NOT NULL,
      job_description TEXT,
      company TEXT,
      review TEXT,
      improved_resume TEXT,
      cover_letter TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS resume_bases (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      label TEXT NOT NULL,
      file_name TEXT NOT NULL,
      file_ext TEXT NOT NULL,
      file_base64 TEXT,
      extracted_text TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS role_profiles (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      profile_name TEXT NOT NULL,
      target_role TEXT NOT NULL,
      target_location TEXT,
      keywords JSONB NOT NULL DEFAULT '[]'::jsonb,
      career_pages JSONB NOT NULL DEFAULT '[]'::jsonb,
      job_boards JSONB NOT NULL DEFAULT '[]'::jsonb,
      job_board_credentials JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (user_id, profile_name)
    );
  `);

  // Per-user custom AI filtering criteria: a free-text prompt the user uploads/pastes
  // that the smart-search AI review applies as EXTRA strict gates on top of the built-in
  // ones. One row per user; `criteria` is encrypted at rest (it can hold personal info
  // such as immigration status). `enabled` lets a user keep criteria saved but pause it.
  await query(`
    CREATE TABLE IF NOT EXISTS smart_search_criteria (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      criteria TEXT,
      enabled BOOLEAN NOT NULL DEFAULT TRUE,
      source_name TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS job_sources (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      url TEXT NOT NULL,
      source_type TEXT NOT NULL,
      label TEXT,
      added_by TEXT,
      updated_by TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (user_id, url)
    );
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS job_board_listings (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      source_url TEXT NOT NULL,
      source_type TEXT NOT NULL,
      title TEXT NOT NULL,
      url TEXT NOT NULL,
      company TEXT,
      location TEXT,
      provider TEXT,
      hash TEXT NOT NULL,
      crawled_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (user_id, hash)
    );
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS blacklisted_companies (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      company_name TEXT NOT NULL,
      company_normalized TEXT NOT NULL,
      reason TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (user_id, company_normalized)
    );
  `);

  // Per-user blacklist of shady/unwanted job boards & sources. board_key is the
  // normalized provider name (e.g. "adzuna") or source host (e.g. "shadyjobs.com");
  // listings from a blacklisted board are hidden from Matched Jobs and skipped on save.
  await query(`
    CREATE TABLE IF NOT EXISTS blacklisted_job_boards (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      board_key TEXT NOT NULL,
      board_label TEXT NOT NULL,
      reason TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (user_id, board_key)
    );
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS crawler_runs (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      trigger TEXT NOT NULL,
      status TEXT NOT NULL,
      total_sources INTEGER NOT NULL DEFAULT 0,
      successful_sources INTEGER NOT NULL DEFAULT 0,
      failed_sources INTEGER NOT NULL DEFAULT 0,
      total_jobs INTEGER NOT NULL DEFAULT 0,
      started_at TIMESTAMPTZ NOT NULL,
      finished_at TIMESTAMPTZ NOT NULL,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      error TEXT
    );
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS smart_search_runs (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      status TEXT NOT NULL,
      expanded INTEGER NOT NULL DEFAULT 0,
      crawled INTEGER NOT NULL DEFAULT 0,
      reviewed INTEGER NOT NULL DEFAULT 0,
      approved INTEGER NOT NULL DEFAULT 0,
      rejected INTEGER NOT NULL DEFAULT 0,
      started_at TIMESTAMPTZ NOT NULL,
      finished_at TIMESTAMPTZ NOT NULL,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      error TEXT
    );
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS ai_connections (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      label TEXT,
      base_url TEXT NOT NULL,
      model TEXT NOT NULL,
      api_key_encrypted TEXT NOT NULL,
      key_last4 TEXT NOT NULL,
      is_default BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS crawl_batches (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      file_name TEXT,
      status TEXT NOT NULL,
      stage TEXT NOT NULL,
      backend TEXT NOT NULL,
      total_urls INTEGER NOT NULL DEFAULT 0,
      crawled INTEGER NOT NULL DEFAULT 0,
      extracted INTEGER NOT NULL DEFAULT 0,
      failed INTEGER NOT NULL DEFAULT 0,
      listings_saved INTEGER NOT NULL DEFAULT 0,
      errors JSONB NOT NULL DEFAULT '[]'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS profile_facts (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      category TEXT NOT NULL,
      fact_key TEXT NOT NULL,
      value_payload TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'draft',
      confidence REAL,
      priority INTEGER NOT NULL DEFAULT 0,
      created_by TEXT NOT NULL,
      expires_at TIMESTAMPTZ,
      superseded_by TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS profile_fact_sources (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      fact_id TEXT NOT NULL,
      source_type TEXT NOT NULL,
      source_id TEXT,
      source_label TEXT,
      evidence_excerpt TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS profile_fact_events (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      fact_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      actor TEXT NOT NULL,
      note TEXT,
      event_metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS profile_snapshots (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      summary_payload TEXT NOT NULL,
      source_hash TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value JSONB NOT NULL DEFAULT '{}'::jsonb,
      updated_by TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  // Additive column migrations for existing tables (idempotent).
  await query("ALTER TABLE job_sources ADD COLUMN IF NOT EXISTS enabled BOOLEAN NOT NULL DEFAULT TRUE;");
  await query(
    "ALTER TABLE job_board_listings ADD COLUMN IF NOT EXISTS dismissed BOOLEAN NOT NULL DEFAULT FALSE;"
  );
  await query("ALTER TABLE resume_lab ADD COLUMN IF NOT EXISTS base_resume_id TEXT;");
  await query("ALTER TABLE resume_lab ADD COLUMN IF NOT EXISTS resume_docx TEXT;");
  await query("ALTER TABLE resume_lab ADD COLUMN IF NOT EXISTS cover_letter_docx TEXT;");

  // Smart Job Search Service: per-profile preferred US states (soft tag/rank).
  await query("ALTER TABLE role_profiles ADD COLUMN IF NOT EXISTS preferred_states JSONB NOT NULL DEFAULT '[]'::jsonb;");
  // Smart Job Search Service: AI-review pipeline on crawled listings. A listing
  // stays hidden at ai_status='pending' until the edge AI agent vets it; only
  // 'approved' rows surface in Matched Jobs. The agent also caches the fetched
  // job-description body and extracts company/location/state + clearance flags.
  await query("ALTER TABLE job_board_listings ADD COLUMN IF NOT EXISTS ai_status TEXT NOT NULL DEFAULT 'pending';");
  await query("ALTER TABLE job_board_listings ADD COLUMN IF NOT EXISTS ai_reason TEXT;");
  await query("ALTER TABLE job_board_listings ADD COLUMN IF NOT EXISTS ai_state TEXT;");
  await query("ALTER TABLE job_board_listings ADD COLUMN IF NOT EXISTS ai_company TEXT;");
  await query("ALTER TABLE job_board_listings ADD COLUMN IF NOT EXISTS requires_citizenship BOOLEAN NOT NULL DEFAULT FALSE;");
  await query("ALTER TABLE job_board_listings ADD COLUMN IF NOT EXISTS requires_clearance BOOLEAN NOT NULL DEFAULT FALSE;");
  await query("ALTER TABLE job_board_listings ADD COLUMN IF NOT EXISTS description TEXT;");
  await query("ALTER TABLE job_board_listings ADD COLUMN IF NOT EXISTS ai_reviewed_at TIMESTAMPTZ;");
  // Smart-search match explanation (why it fits + gaps + positioning), cached at review time.
  await query("ALTER TABLE job_board_listings ADD COLUMN IF NOT EXISTS ai_explanation TEXT;");
  // Pre-filter gate: TRUE = a low-quality source (Adzuna/LinkedIn) that the dedicated
  // pre-filter service must vet before AI review touches it. AI review only reads
  // needs_prefilter=FALSE rows. See services/listingPrefilter.ts.
  await query("ALTER TABLE job_board_listings ADD COLUMN IF NOT EXISTS needs_prefilter BOOLEAN NOT NULL DEFAULT FALSE;");
  await query(
    "CREATE INDEX IF NOT EXISTS job_board_listings_prefilter_idx ON job_board_listings (user_id) WHERE needs_prefilter;"
  );
  // Backs the pre-filter's employer+title duplicate detection.
  await query(
    "CREATE INDEX IF NOT EXISTS job_board_listings_dedupe_idx ON job_board_listings (user_id, lower(btrim(company)), lower(btrim(title)));"
  );
  // De-dup flag: TRUE = a non-canonical copy of the same job (same employer/title/location,
  // often one posting reposted across adzuna/providers). Hidden from Matched Jobs + skipped
  // by AI review; one canonical copy per group stays visible. See listingPrefilter.ts.
  await query("ALTER TABLE job_board_listings ADD COLUMN IF NOT EXISTS is_duplicate BOOLEAN NOT NULL DEFAULT FALSE;");
  // De-dup groups by (user, employer, title) — served by job_board_listings_dedupe_idx above.
  // Match-cleanup pass: re-reviews already-approved listings against the user's full
  // profile set + memory and un-approves off-target ones. cleanup_reviewed_at marks rows
  // that have passed (or been freshly strict-reviewed); NULL = still needs cleanup. Drains
  // the legacy backlog over a few ticks, then idles. See cleanupApprovedForUser().
  await query("ALTER TABLE job_board_listings ADD COLUMN IF NOT EXISTS cleanup_reviewed_at TIMESTAMPTZ;");
  await query(
    "CREATE INDEX IF NOT EXISTS job_board_listings_cleanup_idx ON job_board_listings (user_id, ai_reviewed_at) WHERE ai_status='approved' AND cleanup_reviewed_at IS NULL;"
  );
  // AI review verdict extras: a final decision label (APPLY_NOW / APPLY_AFTER_QUICK_SPONSOR_CHECK
  // / CONTACT_RECRUITER_FIRST / SAVE_FOR_LATER / REJECT) to help the user prioritize which
  // matched jobs to apply to first, and an immigration/sponsorship-viability score 0-100
  // (NULL when not assessed). Surfaced on Matched Jobs.
  await query("ALTER TABLE job_board_listings ADD COLUMN IF NOT EXISTS ai_decision TEXT;");
  await query("ALTER TABLE job_board_listings ADD COLUMN IF NOT EXISTS ai_immigration_score INTEGER;");
  // Serves the retention purge of expired (not-re-seen) rejected rows.
  await query(
    "CREATE INDEX IF NOT EXISTS job_board_listings_retention_idx ON job_board_listings (crawled_at) WHERE ai_status='rejected';"
  );

  // Opt-in TOTP multi-factor auth. The secret is stored encrypted at rest
  // (AES-256-GCM via lib/crypto). mfa_enabled flips true only after the user
  // confirms a code during enrollment. Recovery codes are stored as a JSON
  // array of bcrypt hashes (one-time; removed/replaced when consumed).
  await query("ALTER TABLE users ADD COLUMN IF NOT EXISTS mfa_secret TEXT;");
  await query("ALTER TABLE users ADD COLUMN IF NOT EXISTS mfa_enabled BOOLEAN NOT NULL DEFAULT FALSE;");
  await query("ALTER TABLE users ADD COLUMN IF NOT EXISTS mfa_recovery_codes TEXT;");
  await query("ALTER TABLE users ADD COLUMN IF NOT EXISTS is_admin BOOLEAN NOT NULL DEFAULT FALSE;");
  await query("ALTER TABLE users ADD COLUMN IF NOT EXISTS admin_granted_at TIMESTAMPTZ;");
  await query("ALTER TABLE users ADD COLUMN IF NOT EXISTS admin_granted_reason TEXT;");
  await query("ALTER TABLE users ADD COLUMN IF NOT EXISTS disabled_at TIMESTAMPTZ;");
  // The first user to sign up is granted admin at creation time (see
  // services/users.ts). No name-specific bootstrap migration here.

  // Indexes that back the hot query paths.
  await query(
    "CREATE INDEX IF NOT EXISTS opportunities_user_created_idx ON opportunities (user_id, created_at DESC);"
  );
  await query("CREATE INDEX IF NOT EXISTS companies_user_idx ON companies (user_id);");
  await query(
    "CREATE INDEX IF NOT EXISTS ai_memory_user_scope_idx ON ai_memory (user_id, scope, created_at DESC);"
  );
  await query("CREATE INDEX IF NOT EXISTS user_activity_seen_idx ON user_activity (last_seen_at);");
  await query("CREATE INDEX IF NOT EXISTS users_admin_idx ON users (is_admin, mfa_enabled);");
  await query("CREATE INDEX IF NOT EXISTS users_disabled_idx ON users (disabled_at);");
  await query("CREATE INDEX IF NOT EXISTS app_events_created_idx ON app_events (created_at DESC);");
  await query("CREATE INDEX IF NOT EXISTS app_events_filter_idx ON app_events (service, level, created_at DESC);");
  await query(
    "CREATE INDEX IF NOT EXISTS resume_lab_user_idx ON resume_lab (user_id, updated_at DESC);"
  );
  await query(
    "CREATE INDEX IF NOT EXISTS resume_bases_user_idx ON resume_bases (user_id, updated_at DESC);"
  );
  await query(
    "CREATE INDEX IF NOT EXISTS job_sources_user_updated_idx ON job_sources (user_id, updated_at DESC);"
  );
  await query(
    "CREATE INDEX IF NOT EXISTS job_board_listings_user_idx ON job_board_listings (user_id, crawled_at DESC);"
  );
  await query(
    "CREATE INDEX IF NOT EXISTS blacklisted_companies_user_created_idx ON blacklisted_companies (user_id, created_at DESC);"
  );
  // Backs the smart-search pending-review scan + round-robin (oldest review first).
  await query(
    "CREATE INDEX IF NOT EXISTS job_board_listings_ai_status_idx ON job_board_listings (user_id, ai_status, ai_reviewed_at);"
  );
  await query("CREATE INDEX IF NOT EXISTS crawler_runs_finished_idx ON crawler_runs (finished_at DESC);");
  await query(
    "CREATE INDEX IF NOT EXISTS smart_search_runs_user_finished_idx ON smart_search_runs (user_id, finished_at DESC);"
  );
  await query(
    "CREATE INDEX IF NOT EXISTS ai_connections_user_idx ON ai_connections (user_id, updated_at DESC);"
  );
  // At most one default connection per user.
  await query(
    "CREATE UNIQUE INDEX IF NOT EXISTS ai_connections_one_default ON ai_connections (user_id) WHERE is_default;"
  );
  await query(
    "CREATE INDEX IF NOT EXISTS crawl_batches_user_idx ON crawl_batches (user_id, created_at DESC);"
  );
  await query(
    "CREATE INDEX IF NOT EXISTS profile_facts_user_status_idx ON profile_facts (user_id, status, updated_at DESC);"
  );
  await query(
    "CREATE INDEX IF NOT EXISTS profile_facts_user_category_idx ON profile_facts (user_id, category, status, updated_at DESC);"
  );
  await query(
    "CREATE INDEX IF NOT EXISTS profile_fact_sources_fact_idx ON profile_fact_sources (user_id, fact_id);"
  );
  await query(
    "CREATE INDEX IF NOT EXISTS profile_fact_events_fact_idx ON profile_fact_events (user_id, fact_id, created_at DESC);"
  );
  await query(
    "CREATE INDEX IF NOT EXISTS profile_snapshots_user_idx ON profile_snapshots (user_id, updated_at DESC);"
  );
  // One cached projection per user (enables the snapshot upsert in userProfile.ts).
  await query(
    "CREATE UNIQUE INDEX IF NOT EXISTS profile_snapshots_user_unique ON profile_snapshots (user_id);"
  );

  // Job-discovery usage ledger: one row per external search-API call (SerpApi,
  // Brave, etc.) for quota enforcement + the admin conversion funnel. Empty until
  // budgeted providers are wired (Slice 2+). See docs/job-discovery-expansion-progress.md.
  await query(`
    CREATE TABLE IF NOT EXISTS web_search_api_usage (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      user_id TEXT,
      profile_id TEXT,
      search_run_id TEXT,
      query TEXT,
      status TEXT NOT NULL DEFAULT 'ok',
      api_calls INTEGER NOT NULL DEFAULT 1,
      raw_results INTEGER NOT NULL DEFAULT 0,
      staged_links INTEGER NOT NULL DEFAULT 0,
      crawled_jobs INTEGER NOT NULL DEFAULT 0,
      reviewed INTEGER NOT NULL DEFAULT 0,
      matches INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      month_bucket TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await query(
    "CREATE INDEX IF NOT EXISTS web_search_api_usage_provider_month_idx ON web_search_api_usage (provider, month_bucket);"
  );
  await query(
    "CREATE INDEX IF NOT EXISTS web_search_api_usage_created_idx ON web_search_api_usage (created_at DESC);"
  );

  // Raw web-search discovery links (e.g. Brave) staged BEFORE crawl/AI review, kept
  // separate from matched jobs. Promising URLs are fed into the crawler; the crawled
  // jobs then flow through normal AI review. See docs/job-discovery-expansion-progress.md.
  await query(`
    CREATE TABLE IF NOT EXISTS web_search_results (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      profile_id TEXT,
      provider TEXT NOT NULL,
      query TEXT,
      result_url TEXT NOT NULL,
      title TEXT,
      snippet TEXT,
      rank INTEGER,
      status TEXT NOT NULL DEFAULT 'staged',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await query(
    "CREATE INDEX IF NOT EXISTS web_search_results_user_idx ON web_search_results (user_id, created_at DESC);"
  );
  // Ties staged links to their usage-ledger row so the conversion columns
  // (web_search_api_usage.reviewed/matches) can be filled from the final outcomes.
  await query("ALTER TABLE web_search_results ADD COLUMN IF NOT EXISTS search_run_id TEXT;");
  await query(
    "CREATE INDEX IF NOT EXISTS web_search_results_run_idx ON web_search_results (search_run_id);"
  );
}

/**
 * Semantic-memory schema (pgvector). Separated and guarded so that a Postgres
 * image without the `vector` extension does not block API startup — memory just
 * stays unavailable and chat is unaffected.
 */
async function runMemoryMigration(client: PoolClient): Promise<void> {
  const query = (text: string) => client.query(text);
  const dim = config.embeddingDimensions;
  try {
    await query("CREATE EXTENSION IF NOT EXISTS vector;");
    await query(`
      CREATE TABLE IF NOT EXISTS memory_items (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        type TEXT NOT NULL,
        content TEXT NOT NULL,
        metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
        source TEXT,
        confidence REAL,
        embedding vector(${dim}),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await query(
      "CREATE INDEX IF NOT EXISTS memory_items_user_created_idx ON memory_items (user_id, created_at DESC);"
    );
    // Approximate nearest-neighbour index for cosine similarity search.
    await query(
      "CREATE INDEX IF NOT EXISTS memory_items_embedding_idx ON memory_items USING hnsw (embedding vector_cosine_ops);"
    );
    // memory_items predates a user FK, so deletions that bypassed the app could
    // leave orphans. Clean any, then enforce ON DELETE CASCADE so a hard-deleted
    // user can never leave dangling semantic memory again (self-healing on boot).
    await query("DELETE FROM memory_items WHERE user_id NOT IN (SELECT id FROM users);");
    await query(
      "DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'memory_items_user_fk') THEN ALTER TABLE memory_items ADD CONSTRAINT memory_items_user_fk FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE; END IF; END $$;"
    );
  } catch (error) {
    console.warn(
      "Memory schema unavailable (is the Postgres image pgvector-enabled?):",
      error instanceof Error ? error.message : error
    );
  }
}
