# Project Documentation

Curated documentation for the **Free Job Finder Sage** — a privacy-first, local-first
job-search CRM with an on-device AI filtering pipeline. These docs explain not just
*how* to run it, but *why* it's built the way it is.

| # | Document | What's inside |
| --- | --- | --- |
| 1 | [Engineering Decisions & Why](01-engineering-decisions.md) | The reasoning behind every major choice — PostgreSQL + pgvector, semantic memory, edge AI models, the crawler design, search APIs, multi-user model, MFA, Kubernetes, and the testing methodology. |
| 2 | [Manual Setup](02-manual-setup.md) | Step-by-step Kind/Kubernetes setup by hand, for when the one-and-done bootstrap script doesn't work on your machine. |
| 3 | [Running Without Docker or Kubernetes](03-running-without-docker-or-kubernetes.md) | The bare-metal path: native PostgreSQL + Node processes + native Ollama, no containers at all. |
| 4 | [AI Models, Context Windows & Token Strategy](04-ai-models-and-token-strategy.md) | Which models to pick for your hardware, why the 8192 context window, where tokens go, and how AI capacity is divided fairly across users. |
| 5 | [Security & Safety](05-security-and-safety.md) | Plain-English account of what the app does (and doesn't do), the full hardening map, the threat model, and honest limitations. |

## TL;DR

- **Local-first & private.** Runs on your machine; your data and the AI both stay
  local unless you opt into a cloud provider.
- **One datastore.** PostgreSQL with `pgvector` handles relational data *and*
  semantic-memory embeddings — no separate vector DB.
- **On-device AI.** A local model (Gemma 4 12B via llama.cpp by default, smaller
  Ollama models for modest hardware) rates jobs against your profile and your own
  uploadable criteria, producing decision labels + a visa-sponsorship score.
- **Fewer, better jobs.** A deterministic pre-filter runs before the AI; matches
  are de-duplicated, retained for 14 days, and prioritized.
- **Hardened.** bcrypt + pinned-HS256 JWTs + opt-in TOTP MFA + AES-256-GCM
  field encryption + etcd encryption + TLS + strict CSP + SSRF guards.

Start with **[Engineering Decisions](01-engineering-decisions.md)** for the
portfolio-level overview.
