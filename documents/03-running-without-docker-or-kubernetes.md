# Running Without Docker or Kubernetes

You can run the whole app as plain Node.js processes against a native PostgreSQL —
no Docker, no Kind, no Kubernetes. This is the most "bare-metal" path: useful on
machines where containers aren't allowed, or just to understand the moving parts.

The app is four pieces; natively you run them as four processes (plus Postgres):

| Piece | Native process | Port |
| --- | --- | --- |
| Database | PostgreSQL + `pgvector` | 5432 |
| AI gateway | `apps/ai-gateway` (Node) | 4100 |
| Crawler | `apps/job-crawler` (Node) | 4200 |
| API | `apps/api` (Node) | 4000 |
| Frontend | static files + a tiny `/api` proxy | 3000 |

## Prerequisites

- **Node.js 20+** and **npm** — <https://nodejs.org/>
- **PostgreSQL 16** with the **pgvector** extension
- **(AI)** either **Ollama** installed natively (no Docker), or a cloud API key

## Step 1 — PostgreSQL + pgvector (native)

Install Postgres 16 and the pgvector extension for your OS:

- **macOS:** `brew install postgresql@16 pgvector`
- **Debian/Ubuntu:** `sudo apt install postgresql-16 postgresql-16-pgvector`
- **Windows:** the EDB PostgreSQL installer, then install pgvector
  (<https://github.com/pgvector/pgvector#installation>)

Create the role, database, and extension:

```sql
-- run in psql as a superuser
CREATE ROLE tracker WITH LOGIN PASSWORD 'trackerpass';
CREATE DATABASE jobsearch OWNER tracker;
\c jobsearch
CREATE EXTENSION IF NOT EXISTS vector;
```

Your connection string is:
`postgresql://tracker:trackerpass@localhost:5432/jobsearch`

> The API creates all tables itself on first boot (migration-on-start). You only
> need the role, the database, and the `vector` extension.

## Step 2 — Configuration (environment variables)

Natively there is no `secrets.yaml`; every setting is an environment variable.
Generate the secrets once:

```bash
openssl rand -hex 32   # JWT_SECRET
openssl rand -hex 32   # CREDENTIALS_ENCRYPTION_KEY
openssl rand -hex 32   # AI_GATEWAY_TOKEN
openssl rand -hex 32   # CRAWLER_CRON_TOKEN
```

Create a shell file you can `source` (macOS/Linux — `env.sh`):

```bash
export POSTGRES_URL="postgresql://tracker:trackerpass@localhost:5432/jobsearch"
export JWT_SECRET="<paste>"
export CREDENTIALS_ENCRYPTION_KEY="<paste>"
export AI_GATEWAY_TOKEN="<paste>"
export CRAWLER_CRON_TOKEN="<paste>"

# Service wiring (point at localhost instead of in-cluster DNS)
export AI_GATEWAY_URL="http://localhost:4100"
export CRAWLER_SERVICE_URL="http://localhost:4200"

# Local AI backend (Ollama is easiest natively; see Step 5)
export LOCAL_AI_BACKEND="ollama"
export OLLAMA_BASE_URL="http://localhost:11434"
export OLLAMA_MODEL="llama3.2:3b"        # any model you've pulled
export EMBED_BACKEND="ollama"
export OLLAMA_EMBED_MODEL="nomic-embed-text"
export EMBEDDING_DIMENSIONS="768"
```

> On Windows PowerShell, set each with `$env:NAME = "value"` in the same terminal
> you launch the service from, or use a `.env` loader.
> See `k8s/secrets.example.yaml` for the full list of tunables and their meaning.

## Step 3 — Install dependencies

```bash
( cd apps/ai-gateway && npm install )
( cd apps/job-crawler && npm install )
( cd apps/api         && npm install )
```

## Step 4 — Start the three Node services

Use three terminals (each with the env from Step 2 loaded, e.g. `source env.sh`):

```bash
# Terminal 1 — AI gateway (:4100)
cd apps/ai-gateway && npm run dev

# Terminal 2 — Crawler (:4200)
cd apps/job-crawler && npm run dev

# Terminal 3 — API (:4000)   (runs the DB migration on boot)
cd apps/api && npm run dev
```

(`npm run dev` uses hot-reload; for a "production" run do `npm run build` then
`npm start` in each.)

## Step 5 — AI: native Ollama (no Docker) or cloud

**Native Ollama** (installs as a normal app, no containers):

```bash
# install from https://ollama.com/download, then:
ollama pull llama3.2:3b        # a small chat model (match OLLAMA_MODEL)
ollama pull nomic-embed-text   # embeddings for semantic memory
```

Ollama listens on `:11434` automatically, which matches `OLLAMA_BASE_URL` above.
Pick a model that fits your machine — see
[AI models & token strategy](04-ai-models-and-token-strategy.md).

**Or cloud** (no local model at all): set
`LOCAL_AI_BACKEND` unset/empty and instead
`CLOUD_FALLBACK_ENABLED=true`, `CLOUD_API_BASE`, `CLOUD_API_KEY`, `CLOUD_MODEL`.

## Step 6 — Serve the frontend + proxy `/api`

The frontend is static files that call `/api` on the **same origin**. Natively
there's no Nginx, so run this tiny dependency-free Node proxy. Save it as
`serve.cjs` in the repo root:

```js
// serve.cjs - static frontend on :3000, proxying /api -> API on :4000. No deps.
const http = require("http");
const fs = require("fs");
const path = require("path");
const ROOT = path.join(__dirname, "apps", "app", "public");
const TYPES = { ".html":"text/html", ".js":"text/javascript", ".css":"text/css",
  ".json":"application/json", ".svg":"image/svg+xml", ".png":"image/png",
  ".ico":"image/x-icon", ".woff2":"font/woff2" };

http.createServer((req, res) => {
  if (req.url.startsWith("/api")) {                       // proxy to the API
    const p = http.request(
      { host: "localhost", port: 4000, path: req.url, method: req.method, headers: req.headers },
      (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); }
    );
    p.on("error", (e) => { res.writeHead(502); res.end("API not reachable: " + e.message); });
    req.pipe(p);
    return;
  }
  const rel = (req.url === "/" ? "/index.html" : req.url).split("?")[0];
  const file = path.join(ROOT, path.normalize(rel));
  if (!file.startsWith(ROOT)) { res.writeHead(403); return res.end("Forbidden"); }
  fs.readFile(file, (e, data) => {
    if (e) { res.writeHead(404); return res.end("Not found"); }
    res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream" });
    res.end(data);
  });
}).listen(3000, () => console.log("Frontend on http://localhost:3000 (proxying /api -> :4000)"));
```

Run it:

```bash
node serve.cjs
```

## Step 7 — Open the app

Visit **<http://localhost:3000>** and **sign up** (the first account becomes admin).

## Notes & trade-offs vs. the container path

- **No background cron jobs.** The Kubernetes deployment runs crawl / pre-filter /
  smart-search / retention on cron schedules. Natively, trigger them on demand
  by POSTing to the API's internal endpoints with your `CRAWLER_CRON_TOKEN`
  header (e.g. `POST /api/internal/smart-search/tick`), or wire them into your OS
  scheduler (cron / Task Scheduler).
- **No TLS / Nginx hardening.** The container path puts the app behind Nginx
  (CSP, security headers) and optional Envoy TLS. The bare proxy above is for
  **local development on `localhost` only** — don't expose it to a network as-is.
- **You manage Postgres.** Backups, upgrades, and the `pgvector` extension are
  your responsibility instead of the `pgvector/pgvector:pg16` image's.

If any of this is fiddly, the [container path](02-manual-setup.md) is the
supported, batteries-included route.
