# Free Job Finder Sage

[![Documentation](https://img.shields.io/badge/docs-read%20the%20docs-2563eb?style=for-the-badge)](documents/README.md)
&nbsp;[![Engineering Decisions](https://img.shields.io/badge/start%20here-engineering%20decisions-16a34a?style=flat-square)](documents/01-engineering-decisions.md)
&nbsp;[![Security](https://img.shields.io/badge/security-%26%20safety-555?style=flat-square)](documents/05-security-and-safety.md)

A privacy-first, open-source job-search CRM for tracking applications, companies,
resumes, interviews, follow-ups, and decisions without AI lock-in or spreadsheet
chaos.

> 📚 **New here?** Read the [project documentation](documents/README.md) — start with
> [Engineering Decisions & Why](documents/01-engineering-decisions.md).

This repository is a starter implementation that targets local-first use and can
also be deployed to a Kubernetes cluster (Kind on Docker Desktop).

## Quickstart (one-and-done)

From the repo root, with **Docker running** plus `kind` and `kubectl` installed:

```bash
# macOS / Linux
./scripts/bootstrap.sh --serve
```

```powershell
# Windows (PowerShell)
./scripts/bootstrap.ps1 -Serve
```

This creates a local Kind cluster, **generates strong random secrets**, prompts for optional
search API keys (SerpApi/Brave), **reviews your hardware and recommends an edge AI model**,
builds the images, deploys everything, and opens the app at <http://localhost:4000>. Then give
it an AI brain — run `./scripts/start-ai.sh` (local Gemma 4 12B) or point it at any
cloud/OpenAI-compatible provider. Manual / no-container setup: see the docs below.

## Documentation

Full project documentation lives in **[`documents/`](documents/README.md)**:

- [1 · Engineering Decisions & Why](documents/01-engineering-decisions.md) — the reasoning
  behind PostgreSQL + pgvector, semantic memory, edge AI models, the crawler design, search
  APIs, the multi-user model, MFA, Kubernetes, and the testing methodology. **Start here.**
- [2 · Manual Setup](documents/02-manual-setup.md) — Kind/Kubernetes by hand, for when the
  bootstrap script doesn't work on your machine.
- [3 · Running Without Docker or Kubernetes](documents/03-running-without-docker-or-kubernetes.md)
  — the bare-metal path: native PostgreSQL + Node processes + native Ollama.
- [4 · AI Models, Context Windows & Token Strategy](documents/04-ai-models-and-token-strategy.md)
  — picking a model for your hardware, the 8192 context window, token budgeting, and fair
  AI sharing across users.
- [5 · Security & Safety](documents/05-security-and-safety.md) — what the app does (and
  doesn't do), the hardening map, threat model, and honest limitations.

## Local development

Quick API run:

```bash
cd C:\work\sage\apps\api
npm install
npm run dev
```

The API is organized into layers under `apps/api/src`:

- `routes/` — thin Express routers (validation + delegation)
- `services/` — business logic and all database access
- `db/` — Postgres pool and the boot-time schema migration
- `lib/` — shared helpers (crypto, AI client, CSV, SSRF-safe fetch, ids)
- `middleware/` — auth, async error wrapping, central error handler

Useful scripts (run inside `apps/api`):

```bash
npm run typecheck   # tsc --noEmit
npm run lint        # eslint
npm test            # vitest unit tests
npm run format      # prettier
```

## Kind deployment (Docker Desktop)

This stack runs as a 4-tier architecture:

- `app` (Nginx static frontend)
- `api` (Node.js/Express backend, layered into routes/services/db)
- `ai-gateway` (authenticated internal AI proxy)
- data tier (`PostgreSQL` only — a single engine holds all relational and
  document-style data, with JSONB for the latter)

Build images:

```bash
cd C:\work\sage\apps\api
docker build -t sage-api:local .

cd C:\work\sage\apps\app
docker build -t sage-app:local .

cd C:\work\sage\apps\ai-gateway
docker build -t sage-ai-gateway:local .

cd C:\work\sage\apps\job-crawler
docker build -t sage-crawler:local .
```

Load images and deploy manifests:

```powershell
cd C:\work\sage\k8s
.\kind-load.ps1 -ClusterName sage
.\kind-deploy.ps1
```

`kind-deploy.ps1` applies the manifests and restarts the app deployments so
existing pods pick up refreshed `:local` images. To apply manifests without a
restart, run `.\kind-deploy.ps1 -RestartDeployments $false`.
If your Kind cluster has a different name, pass that name to `kind-load.ps1`.

Use the app:

```bash
kubectl get pods
kubectl port-forward svc/sage-app 4000:80
```

Open `http://127.0.0.1:4000`.

UI tabs now include:

- `Dashboard` (pipeline + quick AI panel + AI file ingestion)
- `Entries` (individual edit pages)
- `Graphs` (status and response-time charts)
- `AI` (dedicated conversation memory)
- `Resume Lab` (saved base resumes, tailored Word resume, and cover letter downloads)
- `Job Finder` (target profile, career pages, job-board sources, crawler runs, and matched jobs)

## Edge AI with llama.cpp first

The current PoC default is host-side `llama.cpp` serving Gemma 4 12B through its
OpenAI-compatible `/v1` API. Ollama remains supported as an optional fallback,
but new local setup should start with `llama.cpp`.

Run Gemma with `llama-server` (Docker, NVIDIA GPU):

```bash
docker run -d --name llama-cpp --restart unless-stopped --gpus all -p 8080:8080 \
  -v llama_cpp_cache:/root/.cache ghcr.io/ggml-org/llama.cpp:server-cuda \
  -hf ggml-org/gemma-4-12B-it-GGUF:Q4_K_M --alias gemma4:12b \
  --no-mmproj --reasoning-budget 0 --ctx-size 8192 --gpu-layers all \
  --host 0.0.0.0 --port 8080 --no-webui
```

Two flags are **current temporary limitations** for Gemma 4 on the `server-cuda`
image (see [documents/04-ai-models-and-token-strategy.md](documents/04-ai-models-and-token-strategy.md)):
- `--no-mmproj` — `-hf` auto-downloads Gemma 4's multimodal projector, which this
  build can't load (`unknown projector type: gemma4uv`) and the server exits.
  The web app will get image input after the runtime/projector path is validated.
- `--reasoning-budget 0` — Gemma 4 ships with thinking **on**; without this, short
  replies can come back with an empty `message.content` because useful text can
  land in a separate `reasoning_content` field. The app will enable reasoning
  after the gateway/API/UI preserve and display that field safely.

`--ctx-size 8192` fits Gemma 4 12B Q4_K_M fully on a 12 GB GPU (~11 GB used); 16384
would OOM. Raise both this and `OLLAMA_NUM_CTX` only if you have VRAM headroom.

Then point the gateway at it:

- `LLAMA_CPP_BASE_URL=http://host.docker.internal:8080/v1`
- `LLAMA_CPP_MODEL=gemma4:12b` — must match the `--alias` above (`llama-server`
  otherwise just serves whatever GGUF it loaded).
- `LLAMA_CPP_API_KEY=` only if your `llama.cpp` server requires one
- `LOCAL_AI_BACKEND=llama_cpp` makes llama.cpp the default local route
  (`ollama` keeps Ollama as default).

### Optional Ollama fallback

If you want a second local runtime, run Ollama on host Docker with NVIDIA GPU and
set `OLLAMA_MODEL` in `k8s/secrets.yaml`:

```bash
docker run -d --name ollama --restart unless-stopped --gpus all -p 11434:11434 -v ollama:/root/.ollama ollama/ollama
docker exec -it ollama ollama pull gemma4:e4b
```

**Automatic fallback / freeing the GPU.** When both backends are configured the
gateway tries the default backend first and automatically falls back to the
other if the default is unreachable. So you can stop one runtime to free GPU
memory and chat keeps working on the other:

```bash
docker stop ollama      # free the GPU; requests fall back to llama.cpp
docker start ollama     # bring it back; the default route resumes
```

The gateway logs each fallback and tags its response with the backend that
actually served the request (`localBackend`). The AI tab, dashboard AI card, Resume
Lab, and bulk Job Finder extractor can also explicitly target either local
backend to compare them. If you later keep only one, set `LOCAL_AI_BACKEND`
accordingly and clear the other model variable to disable that path.

> Note: streaming chat can only fall back *before* the first token is emitted
> (a stopped/refused backend). A mid-stream failure surfaces as an error rather
> than silently restarting on the other backend. Embedding fallback is
> dimension-sensitive — only rely on it if both backends serve the same
> embedding model.

If GPU runtime fails, verify with:

```bash
docker run --rm --gpus all nvidia/cuda:12.4.1-base-ubuntu22.04 nvidia-smi
```

The API/AI gateway use:

- `AI_GATEWAY_URL=http://sage-ai-gateway:4100`
- `AI_GATEWAY_TOKEN=<shared-token>`
- `LOCAL_AI_BACKEND=llama_cpp` (or `ollama`; the gateway falls back to the other)
- `OLLAMA_BASE_URL=http://host.docker.internal:11434` (used by ai-gateway)
- `OLLAMA_MODEL=` (blank disables Ollama; set e.g. `gemma4:e4b` to re-enable it as fallback)
- `LLAMA_CPP_BASE_URL=http://host.docker.internal:8080/v1`
- `LLAMA_CPP_MODEL=gemma4:12b` (must match the llama-server `--alias`)
- `LLAMA_CPP_API_KEY=` (optional)
- `EMBED_BACKEND=ollama`
- `OLLAMA_EMBED_MODEL=` (blank disables semantic-memory embeddings)
- `LLAMA_CPP_EMBED_MODEL=` (optional embedding model for llama.cpp)
- `OLLAMA_NUM_CTX=8192` (match the llama.cpp `--ctx-size`; 8192 fits 12 GB VRAM)
- `AI_TOTAL_CAPACITY=4` (used for per-user fair-share AI throttling)

Configure a local embedding model before enabling semantic memory:

```bash
docker exec -it ollama ollama pull <embedding-model>
```

## Semantic memory

Semantic memory is local-first and stored in the same Postgres database via
pgvector. Chat retrieves relevant memories before the model call, injects them
into the system prompt, and then runs a best-effort local extractor after the
reply to save durable non-sensitive facts.

The AI tab shows recent semantic memory separately from the raw chat transcript.
Chat responses include `memoryUsed`, `memoryCount`, and `savedMemoryCount` so
the UI and smoke tests can prove whether retrieval and extraction happened.

For how semantic memory is designed (pgvector, the embedding model, why embeddings
run on CPU), see [documents/01-engineering-decisions.md](documents/01-engineering-decisions.md)
and [documents/04-ai-models-and-token-strategy.md](documents/04-ai-models-and-token-strategy.md).

## Local/cloud AI routing

Chat is local-first. The API chooses a route for each prompt, keeps sensitive
content local, and sends the selected backend through the `ai-gateway` so model
egress stays centralized. The AI tab and dashboard show the selected route,
reason, local backend/model when applicable, and whether semantic memory was
used for the latest reply.

Cloud fallback is optional. Configure it in `k8s/secrets.yaml`:

- `CLOUD_FALLBACK_ENABLED=false` keeps all chat local.
- `ROUTER_CLOUD_CHAR_THRESHOLD=4000` routes long prompts to cloud only when
  fallback is enabled.
- `CLOUD_API_BASE`, `CLOUD_API_KEY`, and `CLOUD_MODEL` configure the gateway's
  OpenAI-compatible cloud backend.

Sensitive prompts containing passwords, tokens, API keys, private keys, SSNs, or
credit-card language stay on the local route even when cloud fallback is enabled.

For the routing design and the full component flow, see
[documents/04-ai-models-and-token-strategy.md](documents/04-ai-models-and-token-strategy.md)
and [documents/01-engineering-decisions.md](documents/01-engineering-decisions.md).

To confirm the model is running on GPU (and see if it spills into CPU/RAM):

```bash
docker exec -it ollama ollama ps
```

These are configured in `k8s/secrets.yaml` and injected into `k8s/api-deployment.yaml`
and `k8s/ai-gateway-deployment.yaml`.

## Security and privacy notes

The frontend renders user, crawler, and AI-provided text through DOM text nodes
instead of injecting dynamic HTML. External links rendered by the UI are limited
to `http` and `https` URLs.

Job Finder credentials are encrypted at rest. Saved job-board passwords are not
returned to the browser; password fields stay blank and show when an existing
password will be preserved. Enter a new password only when you want to replace
the saved value.

### Encryption at rest

Two layers protect data at rest:

- **Application field encryption** (AES-256-GCM via `apps/api/src/lib/crypto.ts`,
  keyed by `CREDENTIALS_ENCRYPTION_KEY`). In addition to Job Finder credentials
  and saved cloud API keys, the following personal-content columns are encrypted
  before they touch Postgres and decrypted on read: base resume files/text
  (`resume_bases`), resume text / job description / AI review / rewritten resume /
  cover letter / generated DOCX blobs (`resume_lab`), AI chat and
  semantic-memory content (`ai_memory`, `memory_items`), and opportunity decision
  notes (`opportunities`). Decryption is backward-compatible — pre-existing
  plaintext rows still read and are encrypted the next time they are written.
- **etcd Secret encryption** (Kubernetes layer). The Secret holding the app's
  passwords/keys is otherwise stored base64-only in etcd. Two ways to enable it,
  both using an `EncryptionConfiguration` (template:
  `k8s/encryption/encryption-config.example.yaml`; the real keyed file is
  gitignored — keep the key safe, losing it makes Secrets unreadable):

  - **Reliable — bake it in at cluster creation** (recommended). Create the
    keyed `enc/encryption-config.yaml`, then create the cluster with
    `k8s/encryption/kind-cluster-with-encryption.yaml`. Recreating an existing
    cluster destroys etcd and non-retained volumes, so back up Postgres first
    (`pg_dump`) and restore after.
  - **Convenience — patch a running cluster** via
    `k8s/enable-etcd-encryption.ps1 -ClusterName sage`. It backs up the
    kube-apiserver manifest, adds the flag, force-reloads the static pod, rewrites
    existing Secrets, and rolls back on failure. App pods keep serving during the
    brief API-server restart. Caveat: the Kind kubelet only re-reads a static
    manifest once the apiserver pod is fully gone (~30s) and can be finicky — if
    the flag won't stick, use the cluster-creation method instead.

> Multi-user note: field encryption uses one server-side key, not per-user keys,
> so it protects against database/disk exposure, not against the server operator.

### Encryption in transit (TLS via Gateway API)

Edge TLS is terminated by [Envoy Gateway](https://gateway.envoyproxy.io/)
(a Gateway API implementation), so the browser↔cluster hop is HTTPS instead of
the plain `port-forward` HTTP. Install and apply once:

```powershell
# 1. Install Envoy Gateway (controller + Gateway API CRDs)
kubectl apply --server-side -f https://github.com/envoyproxy/gateway/releases/download/v1.8.0/install.yaml
kubectl wait -n envoy-gateway-system deploy/envoy-gateway --for=condition=Available --timeout=180s

# 2. Create a TLS cert Secret (self-signed for local; needs openssl)
cd C:\work\sage\k8s\gateway
.\gen-cert.ps1

# 3. GatewayClass + Gateway (HTTP+HTTPS listeners) + HTTPRoutes
kubectl apply -f gatewayclass.yaml -f gateway.yaml -f httproute.yaml
```

The Gateway terminates HTTPS, routes to the app's nginx Service (which proxies
`/api` to the API), and 301-redirects plain HTTP to HTTPS. On Kind there is no
LoadBalancer, so reach it by port-forwarding the provisioned Envoy Service:

```powershell
# find the service name, then forward (avoid local :8080 — llama.cpp uses it)
$svc = kubectl get svc -n envoy-gateway-system -o name | Select-String envoy-default-job-search
kubectl port-forward -n envoy-gateway-system $svc 8443:443 8081:80
```

Open `https://localhost:8443` (accept the self-signed cert warning). `http://localhost:8081`
redirects to HTTPS. For a real deployment, swap the self-signed Secret for a CA
cert (e.g. cert-manager + Let's Encrypt) of the same name `sage-tls`. The
existing `kubectl port-forward svc/sage-app 4000:80` HTTP path still works
for local-only use.

Secrets are managed via `k8s/secrets.example.yaml` (committed template). Copy it
to `k8s/secrets.yaml` and fill in real values:

```bash
cp k8s/secrets.example.yaml k8s/secrets.yaml
```

PoC note: by explicit user decision, real local values may remain in
`k8s/secrets.yaml` while this app is still a PoC. Treat that file as sensitive
local state even if this workspace is copied outside git. Externalizing and
rotating secrets is a production-readiness step.

For non-Kubernetes local runs, `.env.example` lists the same core API, gateway,
memory, routing, and crawler variables.

Before exposing the app beyond a trusted local network:

- Replace every value in `k8s/secrets.yaml` with strong secrets.
- Set `NODE_ENV=production` on the `api` deployment. The API refuses to boot in
  production while any in-code development default secret is still in use.
- Optionally set `CORS_ALLOWED_ORIGINS` to an allowlist and
  `BLOCK_PRIVATE_NETWORK_FETCHES=true` to stop the crawler/role-finder from
  reaching private network addresses (SSRF protection).

The API also sends standard security headers via `helmet` and rate-limits the
login/signup endpoints.

## Free public exposure

Quick free public URL using Cloudflare quick tunnel (no account required):

```bash
docker run --rm -it cloudflare/cloudflared:latest tunnel --url http://host.docker.internal:4000
```

Keep it running and share the generated `trycloudflare.com` URL.

## Local network sharing

`kubectl port-forward` binds to `127.0.0.1` by default, so it only answers on
`localhost`. To reach the app from other devices on your LAN, bind to all
interfaces **and** open the Windows firewall for the port.

```powershell
# 1. One-time: allow inbound TCP 4000 from your subnet (run in an ELEVATED
#    PowerShell — right-click > Run as administrator). Adjust the subnet to yours.
New-NetFirewallRule -DisplayName "sage LAN" -Direction Inbound -Action Allow `
  -Protocol TCP -LocalPort 4000 -RemoteAddress 192.168.1.0/24

# 2. Bind the forward to all interfaces and leave it running (normal PowerShell).
kubectl port-forward --address 0.0.0.0 -n default svc/sage-app 4000:80
```

Then open `http://<your-pc-lan-ip>:4000` from any device on the network (find your
IP with `ipconfig` — e.g. the Wi-Fi adapter's IPv4). The forward must stay running;
closing the window stops LAN access. A Lens/Freelens port-forward binds to
`localhost` only, so use the command above for LAN access.

For **HTTPS over the LAN**, point the `--address 0.0.0.0` forward at the Envoy
gateway instead (see "Encryption in transit"); browsers will warn on the
self-signed cert:

```powershell
$svc = (kubectl get svc -n envoy-gateway-system -o name | Select-String envoy-default-job-search) -replace 'service/',''
kubectl port-forward --address 0.0.0.0 -n envoy-gateway-system "svc/$svc" 8443:443
# then: https://<your-pc-lan-ip>:8443
```

> Security: exposing on the LAN means anyone on the network can reach the app.
> Keep the firewall rule scoped to your subnet. The stack ships with **development
> default secrets** — before sharing beyond a trusted home network, set real
> values in `k8s/secrets.yaml`, run the API with `NODE_ENV=production` (it refuses
> to boot on dev defaults in production), and enroll MFA.

## License

MIT
