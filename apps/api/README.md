# API

Express + TypeScript backend for the Free Job Finder Sage. All data is stored in
PostgreSQL (relational tables plus JSONB for document-style records).

## Development

```bash
npm install
npm run dev      # tsx watch
```

Requires a reachable PostgreSQL instance (`POSTGRES_URL`). The schema is created
on boot via `src/db/schema.ts`.

## Structure

- `routes/` — Express routers (request validation + delegation)
- `services/` — business logic and database access
- `db/` — connection pool and schema migration
- `lib/` — shared helpers (crypto, AI client, CSV, SSRF-safe fetch, ids)
- `middleware/` — auth, async error wrapping, central error handler

## Scripts

```bash
npm run build       # compile to dist/
npm start           # run compiled server
npm run typecheck   # tsc --noEmit
npm run lint        # eslint
npm test            # vitest unit tests
npm run format      # prettier
```
