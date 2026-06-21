/**
 * One-off re-encryption migration for rotating CREDENTIALS_ENCRYPTION_KEY.
 *
 * Reads every encrypted field (format `v1:iv:tag:ct`, AES-256-GCM keyed by
 * sha256(key) — see apps/api/src/lib/crypto.ts), decrypts with OLD_KEY, and
 * re-encrypts with NEW_KEY. Recurses into JSONB columns so nested encrypted
 * strings (e.g. role_profiles.job_board_credentials) are handled too.
 *
 * Safe to re-run: a value that can't be decrypted with OLD_KEY (e.g. already
 * migrated to NEW_KEY) is left untouched, not destroyed.
 *
 * Usage (inside the api pod, which has `pg` + POSTGRES_URL):
 *   OLD_KEY='<old>' NEW_KEY='<new>' node reencrypt-credentials.cjs
 */
const crypto = require("node:crypto");
const { Client } = require("pg");

const OLD = process.env.OLD_KEY;
const NEW = process.env.NEW_KEY;
const PG = process.env.POSTGRES_URL;
if (!OLD || !NEW || !PG) {
  console.error("Require OLD_KEY, NEW_KEY, and POSTGRES_URL env vars.");
  process.exit(1);
}

const keyOf = (k) => crypto.createHash("sha256").update(k).digest();
const oldKey = keyOf(OLD);
const newKey = keyOf(NEW);

/** Strict decrypt — throws on any tampering/format/key mismatch. */
function decrypt(value, key) {
  const parts = String(value).split(":");
  if (parts.length !== 4 || parts[0] !== "v1") throw new Error("not v1");
  const iv = Buffer.from(parts[1], "base64");
  const tag = Buffer.from(parts[2], "base64");
  const ct = Buffer.from(parts[3], "base64");
  const d = crypto.createDecipheriv("aes-256-gcm", key, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]).toString("utf8");
}

function encrypt(value, key) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([c.update(value, "utf8"), c.final()]);
  const tag = c.getAuthTag();
  return `v1:${iv.toString("base64")}:${tag.toString("base64")}:${ct.toString("base64")}`;
}

let reencrypted = 0;
let skipped = 0;

/** Recursively re-encrypt any `v1:` string (strings, arrays, JSONB objects). */
function walk(v) {
  if (typeof v === "string") {
    if (!v.startsWith("v1:")) return v;
    try {
      const out = encrypt(decrypt(v, oldKey), newKey);
      reencrypted += 1;
      return out;
    } catch {
      skipped += 1; // can't decrypt with OLD_KEY — leave it untouched
      return v;
    }
  }
  if (Array.isArray(v)) return v.map(walk);
  if (v && typeof v === "object") {
    const out = {};
    for (const k of Object.keys(v)) out[k] = walk(v[k]);
    return out;
  }
  return v;
}

const TEXT_COLUMNS = [
  ["ai_connections", "api_key_encrypted"],
  ["ai_memory", "content"],
  ["memory_items", "content"],
  ["users", "mfa_secret"],
  ["opportunities", "decision_notes"],
  ["resume_lab", "resume_text"],
  ["resume_lab", "job_description"],
  ["resume_lab", "review"],
  ["resume_lab", "improved_resume"],
  ["resume_lab", "cover_letter"]
];
const JSONB_COLUMNS = [["role_profiles", "job_board_credentials"]];

(async () => {
  const client = new Client({ connectionString: PG });
  await client.connect();
  let rowsUpdated = 0;

  for (const [table, col] of TEXT_COLUMNS) {
    const { rows } = await client.query(
      `SELECT id, ${col} AS v FROM ${table} WHERE ${col} LIKE 'v1:%'`
    );
    for (const r of rows) {
      const nv = walk(r.v);
      if (nv !== r.v) {
        await client.query(`UPDATE ${table} SET ${col} = $1 WHERE id = $2`, [nv, r.id]);
        rowsUpdated += 1;
      }
    }
    if (rows.length) console.log(`  ${table}.${col}: ${rows.length} encrypted rows`);
  }

  for (const [table, col] of JSONB_COLUMNS) {
    const { rows } = await client.query(
      `SELECT id, ${col} AS v FROM ${table} WHERE ${col} IS NOT NULL`
    );
    for (const r of rows) {
      const nv = walk(r.v);
      if (JSON.stringify(nv) !== JSON.stringify(r.v)) {
        await client.query(`UPDATE ${table} SET ${col} = $1::jsonb WHERE id = $2`, [
          JSON.stringify(nv),
          r.id
        ]);
        rowsUpdated += 1;
      }
    }
    if (rows.length) console.log(`  ${table}.${col}: ${rows.length} rows (jsonb)`);
  }

  await client.end();
  console.log(`DONE. re-encrypted ${reencrypted} fields across ${rowsUpdated} rows; skipped ${skipped}.`);
})().catch((e) => {
  console.error("MIGRATION ERROR:", e.message);
  process.exit(1);
});
