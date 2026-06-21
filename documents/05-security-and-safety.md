# Security & Safety

This document explains, in plain terms, **what this app does, what it deliberately
does not do, and how it's hardened**. The short version: it is a local-first
application that runs on your own machine and processes only *your* job-search
data. It is not adware, spyware, or a credential stealer; the code is plain and
auditable.

---

## 1. What the app actually does (data flow in one breath)

You sign up locally → you save what roles you want → a crawler fetches public job
postings → a **local** AI model rates them → matches show up in your dashboard.
Everything is stored in **your** PostgreSQL on **your** machine.

**The only outbound network calls the app makes are:**
1. To the **job sources you've enabled** — public job APIs (Remotive, Arbeitnow,
   Jobicy, and, with your key, Adzuna), public job/career pages it crawls, and
   the search APIs **you** opt into (SerpApi, Brave).
2. To the **AI model** — by default a model running **on your own machine**
   (llama.cpp / Ollama). It only contacts a cloud AI provider if **you** add a
   cloud API key.
3. To **download the AI model weights** — once, from their official source
   (Hugging Face / Ollama registry), the first time you start the model.

There is **no telemetry, no analytics, no "phone home," no usage tracking, and no
data exfiltration.** Nothing about your searches or data is sent anywhere you did
not explicitly configure.

## 2. "Is this safe? My antivirus flagged a script."

The bootstrap/setup scripts are plain shell and PowerShell. They:
- **generate random secrets** for *your* local install using the OS's
  cryptographic RNG (`openssl` / .NET `RandomNumberGenerator`),
- **prompt you** to paste optional API keys, and write them into your local,
  git-ignored `secrets.yaml`,
- run standard tools you already trust: `docker`, `kind`, `kubectl`.

Some antivirus engines use **heuristics** that flag *any* script combining
"generate random/crypto values" + "write a file with API-key-like strings" +
"launch processes" as *potentially* suspicious — even when it's benign config
generation. That pattern is exactly what a legitimate setup script for a
self-hosted app looks like, so **false positives can happen**. The scripts:
- contain **no obfuscated or encoded code**,
- **download no executables** at runtime (only official container images and
  model weights, from official registries),
- **touch no system files, registry, or security settings**,
- are short enough to read top-to-bottom before running.

If your AV quarantines a script, you can read it, then restore/allow it — or use
the [manual setup](02-manual-setup.md), which runs the same steps by hand.

## 3. How the app is hardened

This is a condensed map; each item is real and lives where noted.

### Authentication
- **bcrypt** (cost 10) passcodes; signup requires ≥ 8 chars.
- **JWTs pinned to HS256** (`jwt.verify` algorithm allow-list) — blocks
  algorithm-confusion attacks. 7-day access tokens.
- **No user enumeration:** login always runs a bcrypt compare (a dummy hash when
  the profile is missing) so timing can't reveal whether an account exists.
- **Account lockout** (8 failures per profile+IP / 15 min) + per-IP
  **rate limiting** on auth routes. `trust proxy 1` so the real client IP is used.

### Multi-factor auth (opt-in)
- **RFC 6238 TOTP**, dependency-free, validated against the **RFC 4226 test
  vectors**. The secret is **encrypted at rest**; **recovery codes are
  bcrypt-hashed and single-use**.
- The login MFA step uses a **short-lived (5 min) `stage:"mfa"` token** that the
  main auth middleware refuses — it can't be used as an access token.
- Admin powers require MFA to be enabled.

### Encryption at rest
- **AES-256-GCM** field encryption (`v1:<iv>:<tag>:<ciphertext>`) for everything
  sensitive: cloud API keys, job-board credentials, Resume-Lab content, chat +
  semantic memory, decision notes, the MFA secret. Backward-compatible (legacy
  plaintext still reads, re-encrypts on next write).
- **etcd Secret encryption** (aescbc) at the Kubernetes layer, so Kubernetes
  Secrets aren't stored as plaintext in etcd.
- Columns used for `WHERE`/`ORDER BY` (titles, statuses, dates) are intentionally
  **not** encrypted, so search/sort still work and only non-indexed PII is sealed.

### Encryption in transit
- **Envoy Gateway** terminates TLS at the edge (HTTP→HTTPS redirect). In-cluster
  hops are plaintext on the pod network (acceptable for local-first; use a mesh
  for stricter needs).

### Web / app hardening
- **Strict Content-Security-Policy** (`script-src 'self'`, no inline scripts) —
  third-party libs (chart.js, xlsx) are **vendored locally**, not loaded from a
  CDN. Plus `X-Frame-Options DENY`, `nosniff`, `Referrer-Policy`,
  `Permissions-Policy`, `server_tokens off`.
- **XSS-safe rendering:** user/AI/crawler text is written via DOM **text nodes**,
  not `innerHTML`. External links restricted to http/https.
- **CSV/formula-injection** guard: leading `= + - @ \t \r` cells are quoted on export.
- **SSRF guards:** optional private-network fetch blocking for the crawler; and
  per-user cloud connection URLs **must** be public HTTPS — the gateway rejects
  loopback/private/link-local resolutions before proxying.
- **Constant-time** comparisons for shared tokens (crawler-cron, AI-gateway).
- **Input validation:** zod schemas on every route; malformed JSON → 400,
  oversized bodies → 413.
- **Production boot guard:** in `NODE_ENV=production` the API **refuses to start**
  if any well-known development-default secret is still set.

## 4. Threat model (what it protects against)

| Protects against | How |
| --- | --- |
| Database / disk theft | AES-256-GCM field encryption of PII + credentials |
| etcd file theft | aescbc Kubernetes Secret encryption |
| Network sniffing (client ↔ cluster) | Envoy TLS termination |
| Passcode brute force | bcrypt + lockout + rate limit |
| Stolen passcode | Opt-in TOTP MFA |
| XSS / clickjacking / CSV injection | CSP + headers + DOM text nodes + CSV escaping |
| Timing / account enumeration | Dummy bcrypt + constant-time token compares |
| Server-side request forgery | Private-network fetch guards on crawler + cloud URLs |

## 5. Honest limitations (by design, for local-first)

- **One server-side encryption key**, not per-user — this protects against disk/DB
  theft, **not** against the operator of the server (which, for a self-hosted
  local app, is you).
- **In-cluster hops** (Envoy→Nginx→API→Postgres, API→gateway) are plaintext on the
  pod network.
- The local TLS cert is **self-signed** (browser warning); **MFA is opt-in**.
- The fair-share throttle, lockout, and reply cache are **in-memory** → correct at
  a single API replica. Horizontal scaling needs a distributed equivalent.

## 6. Before exposing it beyond your own machine

The repo ships **development-default secrets** for zero-friction local use. Before
putting it on any network:
1. Set **strong random** values for `JWT_SECRET`, `CREDENTIALS_ENCRYPTION_KEY`,
   `AI_GATEWAY_TOKEN`, `CRAWLER_CRON_TOKEN` (the bootstrap does this for you).
2. Set **`NODE_ENV=production`** (the API then refuses to boot on any default secret).
3. **Enroll MFA.**
4. Prefer a **private overlay** (Tailscale) or an **auth-gated tunnel**
   (Cloudflare Access) over a bare public tunnel.

---

*This is a portfolio/PoC project. The security work above is real and tested, but
treat `k8s/secrets.yaml` and any local API keys as sensitive local state. Related:
[Engineering decisions](01-engineering-decisions.md) ·
[AI models & token strategy](04-ai-models-and-token-strategy.md).*
