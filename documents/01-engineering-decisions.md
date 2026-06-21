# Engineering Decisions & Why

This document explains *why* the Free Job Finder Sage is built the way it is — the
technologies, models, and methods chosen, the alternatives considered, and the
trade-offs behind each decision. It is written to make the engineering reasoning
legible, not just the result.

> **Guiding principle: local-first, private, no lock-in.** Everything runs on the
> user's own machine. Personal job-search data (and immigration/visa details, in
> some users' filtering rules) never leaves the box unless the user explicitly
> opts into a cloud AI provider. Every dependency is swappable.

---

## 1. One datastore: PostgreSQL (with pgvector)

**Decision:** a single Postgres instance is the *only* database — relational data,
job listings, AI chat history, **and** semantic-memory vector embeddings all live in it
(image `pgvector/pgvector:pg16`).

**Why:**
- **Operational simplicity.** A portfolio/local-first app should not require a
  user to run and wire up a relational DB *and* a separate vector DB (Pinecone,
  Weaviate, Qdrant…). One `POSTGRES_URL`, one backup, one thing to reason about.
- **pgvector is good enough.** Per-user memory is in the hundreds–thousands of
  rows, not billions. Postgres + an IVF/exact `vector` column handles cosine
  similarity search at this scale with no extra infrastructure.
- **Transactional consistency.** A job listing, its AI verdict, and the derived
  facts can be written/queried together without cross-store coordination.
- **Boot-time migrations** run under a Postgres **advisory lock** so rolling
  restarts never race on index creation — no migration tool needed for a PoC.

**Trade-off:** at massive scale a dedicated vector DB would win on ANN
performance. We explicitly chose simplicity for the target scale and documented
the upgrade path.

## 2. Semantic memory (pgvector + a local embedding model)

**Decision:** durable "semantic memory" (`memory_items`) stores facts with a
**768-dim embedding** produced by **`nomic-embed-text`** running on **CPU via Ollama**,
retrieved by cosine similarity (`MEMORY_TOP_K=5`, `MEMORY_MIN_SCORE=0.6`).

**Why these choices:**
- **`nomic-embed-text`** is a small, strong, open embedding model (137M params,
  768 dims) — fast on CPU, no GPU contention.
- **Embeddings on CPU, chat on GPU.** This is a deliberate split: the embedding
  model runs on system RAM (the gateway sends `num_gpu:0`) so the **GPU stays
  fully free for the chat model**. Two models, two compute pools — see
  [AI models & token strategy](04-ai-models-and-token-strategy.md).
- **Min-score floor** prevents low-relevance memories from polluting prompts.
- Memory **content is encrypted at rest** (AES-256-GCM); only the
  plaintext-derived embedding vector is used as the search key.

## 3. Edge AI models — local-first inference

**Decision:** chat/review/Resume-Lab/JD-analysis run on a **local** model by
default: **llama.cpp serving Google Gemma 4 12B (Q4_K_M)** on a 12 GB GPU, with
**Ollama** as the easy alternative for smaller machines, and any
**OpenAI-compatible cloud** provider as an opt-in fallback.

**Why:**
- **Privacy + cost.** Job-search data is personal. Running locally means no
  third party sees it and there are no per-token bills.
- **Gemma 4 12B Q4_K_M** fits an RTX-4070-class 12 GB card at `ctx-size 8192`
  (~11 GB VRAM) and gives strong instruction-following for structured JSON
  verdicts.
- **Two non-obvious flags were discovered by testing** and are now mandatory
  (documented in `docs`/our gotchas):
  - `--no-mmproj` — this llama.cpp build can't load Gemma 4's vision projector;
    without it the server exits. We only do text, so we skip it.
  - `--reasoning-budget 0` — Gemma 4 ships with "thinking" on, which returns an
    **empty `message.content`** (the answer lands in a separate field) and burns
    250+ tokens. Disabling it was the fix for silently-empty AI replies.
- **Model tiers by hardware** (Gemma 4 12B → Qwen2.5 7B → Llama 3.2 3B → Gemma 2
  2B → cloud) let the bootstrap **recommend a model that actually fits the user's
  machine**, instead of assuming a big GPU.

See [AI models & token strategy](04-ai-models-and-token-strategy.md) for sizing.

## 4. A dedicated AI gateway (single egress point)

**Decision:** all model calls go through one internal service, `ai-gateway`,
behind a shared bearer token; the API never calls a model directly.

**Why:**
- **One egress point** to audit and secure. The gateway is the only thing that
  talks to Ollama/llama.cpp/cloud.
- **Provider abstraction.** It speaks the **OpenAI-compatible** API, so the same
  code path serves local llama.cpp, local Ollama, and cloud (OpenAI, OpenRouter,
  vLLM, Anthropic's compat endpoint…). Swapping providers is config, not code.
- **Local-to-local + local-to-cloud fallback**, model warmup/residency, and
  **per-user cloud connections** (each user can bring their own key, stored
  encrypted) all live in one place.
- **Sensitive prompts always stay local**, even when a cloud model is selected.

## 5. Crawler behaviour — coverage *and* good web citizenship

**Decision:** a **hybrid crawler**: no-key job APIs + budgeted search APIs +
web-search *discovery* + company career/ATS pages, feeding a
**deterministic pre-filter → AI review → retention** pipeline.

**Why this shape:**
- **Layered sources.** No-key aggregators (Remotive, Arbeitnow, Jobicy) give a
  baseline; **Adzuna** (free key) broadens it; **SerpApi (Google Jobs)** recovers
  Indeed/LinkedIn/Glassdoor coverage legally; **Brave Search** *discovers*
  crawlable company/ATS pages.
- **Respect ToS / don't get users flagged.** **Indeed and Glassdoor are
  deliberately excluded** from automated search — they block bots (403/anti-bot)
  and their terms prohibit scraping, so crawling them only wastes cycles and
  risks a user's personal account. We prefer official ATS pages, RSS, public
  APIs, and search APIs.
- **Cheap work before expensive work.** A deterministic pre-filter rejects the
  obvious junk (no-employer, duplicates, low-quality sources) **before** any
  GPU/AI time is spent. Only survivors reach the AI reviewer.
- **De-duplication** collapses the same job reposted across providers/locations
  (Adzuna explodes one role across dozens of suburbs) to one canonical row.
- **A per-provider pending cap** stops any single source from flooding the
  review queue.
- **Retention:** matched jobs older than 14 days are purged daily (configurable)
  so the list stays fresh and the table stays bounded.

## 6. Search-API usage — budgeted free tiers

**Decision:** SerpApi and Brave are **optional** and **budgeted** (a couple of
searches per user per day, global monthly caps) so they stay inside free tiers.
The bootstrap **prompts** for the keys (skippable).

**Why:** these APIs meaningfully widen coverage but cost money past the free
tier. Budgeting in code (not trusting the user to ration) keeps the app free to
run while still benefiting from them when a key is present. With no keys, the
no-key aggregators still work.

## 7. The AI filtering engine — fewer, better jobs

**Decision:** every crawled listing is judged by the local model against the
user's profile, plus **per-user uploadable criteria**, producing a **decision
label** (`APPLY_NOW` / `APPLY_AFTER_QUICK_SPONSOR_CHECK` / `CONTACT_RECRUITER_FIRST`
/ `SAVE_FOR_LATER` / `REJECT`) and a **0–100 visa-sponsorship score**.

**Why:** the goal is *fewer, better* matches, not more listings. Hard gates
(role fit, US-only, citizenship/clearance) run first; then the user's own rules
apply as extra strict gates; then the model ranks what survives. A post-match
cleanup pass re-reviews approved jobs to catch off-target ones that slipped
through. This turns a noisy firehose into a prioritized shortlist.

## 8. Multi-user model

**Decision:** the app is multi-user with per-user isolation throughout.

- **Per-user everything:** profiles, sources, saved jobs, AI criteria, blacklisted
  companies **and job boards**, cloud connections, memory.
- **First signup auto-becomes admin** (atomic `NOT EXISTS` check at creation);
  admin powers additionally require MFA.
- **Fair scheduling:** the smart-search tick processes **every** profiled user
  each cycle (round-robin by oldest review), and AI concurrency is **fair-shared**
  across active users (see doc 4). A user can be **disabled** to pause all their
  background work.

## 9. Auth & security posture (summary)

bcrypt passcodes, **algorithm-pinned HS256 JWTs**, opt-in **TOTP MFA** with
bcrypt-hashed single-use recovery codes, **AES-256-GCM field encryption** of all
PII/credentials, **etcd Secret encryption**, **Envoy-terminated TLS**, strict
**CSP**, SSRF guards, CSV-injection escaping, constant-time token compares,
account lockout + rate limiting, and a production boot-guard that refuses to start
on default secrets. Full detail in [Security & safety](05-security-and-safety.md).

## 10. Kubernetes (Kind) for a local app — on purpose

**Decision:** the app deploys to a local **Kind** Kubernetes cluster, with a
**one-and-done bootstrap** script per OS.

**Why:** it mirrors a realistic production topology (separate app/API/gateway/
crawler/DB, cron-driven background jobs, Secrets, rolling deploys) while staying
entirely local — a deliberate demonstration of the full ops loop
(build → load → deploy → migrate → verify). For users who don't want
containers at all, there is a [no-Docker path](03-running-without-docker-or-kubernetes.md).

## 11. How this was built — testing & validation methodology

A recurring theme of this project is **verifying behaviour, not assuming it**:

- **Unit tests (Vitest)** for the risky pure logic — TOTP against RFC 4226
  vectors, location parsing, board-identity derivation, AI-criteria injection,
  decision/score coercion, de-dup SQL — 150+ tests, plus `tsc` typechecking gates.
- **A tick self-check** runs the *real* smart-search SQL against the live schema
  at API boot, so a column/CTE regression fails loudly instead of silently
  stalling the pipeline.
- **Real-API smoke tests through Nginx** (not just the API directly) because the
  proxy enforces limits (body size, timeouts, CSP) that direct calls hide.
- **In-browser verification with Playwright** (signup, MFA enroll, file upload,
  AI generate, chart rendering) with zero console/CSP errors as the bar.
- **In-pod verification** for things that need the real encryption key / DB
  (e.g., confirming criteria are encrypted at rest, running the real AI review).
- **An isolated second cluster** (`jst-test`) was stood up on the side to validate
  the whole deploy path and new features (admin bootstrap, board blacklist)
  end-to-end **without risking the primary environment**.

The intent: when this doc says a feature "works," it was observed working.

---

*Related: [AI models & token strategy](04-ai-models-and-token-strategy.md) ·
[Security & safety](05-security-and-safety.md) ·
[Manual setup](02-manual-setup.md) ·
[Running without Docker/Kubernetes](03-running-without-docker-or-kubernetes.md).*
