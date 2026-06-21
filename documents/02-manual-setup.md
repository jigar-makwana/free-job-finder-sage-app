# Manual Setup (when the bootstrap script doesn't work)

The one-and-done `scripts/bootstrap.sh` / `bootstrap.ps1` does all of this for you.
If a script fails on your machine (unusual shell, locked-down PowerShell, an
antivirus blocking script execution, a partially-created cluster, etc.), run the
same steps by hand. Every command here is plain and auditable.

> **Goal:** a local Kind/Kubernetes cluster running the full app, reachable at
> `http://localhost:4000`.

## Prerequisites

- **Docker** (Desktop or Engine), running
- **kind** — <https://kind.sigs.k8s.io/docs/user/quick-start/>
- **kubectl** — <https://kubernetes.io/docs/tasks/tools/>
- **openssl** (for generating secrets; preinstalled on macOS/Linux)

Verify:

```bash
docker info   # must succeed (daemon running)
kind version
kubectl version --client
```

## Step 1 — Create the cluster

```bash
kind create cluster --name sage
kubectl config use-context kind-sage
```

(If you prefer the repo's config: `kind create cluster --config k8s/kind-cluster.yaml`.)

## Step 2 — Create `k8s/secrets.yaml` with strong random values

Copy the example, then replace each `CHANGE_ME`:

```bash
cp k8s/secrets.example.yaml k8s/secrets.yaml
```

Generate four random secrets:

```bash
openssl rand -hex 32   # -> JWT_SECRET
openssl rand -hex 32   # -> CREDENTIALS_ENCRYPTION_KEY
openssl rand -hex 32   # -> AI_GATEWAY_TOKEN
openssl rand -hex 32   # -> CRAWLER_CRON_TOKEN
openssl rand -hex 32   # -> the DB password (used in TWO places, see below)
```

Edit `k8s/secrets.yaml` and set:
- `JWT_SECRET`, `CREDENTIALS_ENCRYPTION_KEY`, `AI_GATEWAY_TOKEN`,
  `CRAWLER_CRON_TOKEN` → the values above.
- The **DB password appears twice and the two must match** (the DB is ClusterIP-only,
  so any value is fine): set `POSTGRES_PASSWORD` to your DB password, and replace the
  `CHANGE_ME` inside `POSTGRES_URL` with the **same** value, e.g.:
  - `POSTGRES_PASSWORD: <db-password>`
  - `POSTGRES_URL: postgresql://tracker:<db-password>@sage-postgres:5432/jobsearch`

Leave the optional search/cloud keys (`SERPAPI_API_KEY`, `BRAVE_SEARCH_API_KEY`,
`ADZUNA_*`, `CLOUD_*`) blank for now — add them later if you want (see
[AI doc](04-ai-models-and-token-strategy.md) and the README's search-keys note).

> **Windows note:** if you don't have `openssl`, generate a value in PowerShell:
> ```powershell
> $b = New-Object byte[] 32; [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); ($b|%{$_.ToString('x2')}) -join ''
> ```

## Step 3 — Build the four images

```bash
docker build -t sage-api:local  apps/api
docker build -t sage-app:local  apps/app
docker build -t sage-ai-gateway:local   apps/ai-gateway
docker build -t sage-crawler:local      apps/job-crawler
```

## Step 4 — Load the images into the cluster

```bash
kind load docker-image \
  sage-api:local sage-app:local \
  sage-ai-gateway:local sage-crawler:local \
  --name sage
```

## Step 5 — Apply the manifests (in this order)

```bash
kubectl apply -f k8s/secrets.yaml
kubectl apply -f k8s/postgres-pvc.yaml
kubectl apply -f k8s/postgres-deployment.yaml
kubectl apply -f k8s/postgres-service.yaml
kubectl apply -f k8s/ai-gateway-deployment.yaml
kubectl apply -f k8s/ai-gateway-service.yaml
kubectl apply -f k8s/job-crawler-deployment.yaml
kubectl apply -f k8s/job-crawler-service.yaml
kubectl apply -f k8s/api-deployment.yaml
kubectl apply -f k8s/api-service.yaml
kubectl apply -f k8s/app-deployment.yaml
kubectl apply -f k8s/app-service.yaml
# Background pipeline (crawl, pre-filter, AI review, retention)
kubectl apply -f k8s/crawler-cronjob.yaml
kubectl apply -f k8s/prefilter-cronjob.yaml
kubectl apply -f k8s/smart-search-cronjob.yaml
kubectl apply -f k8s/matched-retention-cronjob.yaml
```

## Step 6 — Wait for everything to be ready

```bash
for d in sage-postgres sage-ai-gateway sage-crawler sage-api sage-app; do
  kubectl rollout status deployment/$d --timeout=180s
done
kubectl get pods            # all should be Running
```

The API runs the schema migration automatically on boot (no manual DB step).

## Step 7 — Open the app

```bash
kubectl port-forward svc/sage-app 4000:80
```

Visit **<http://localhost:4000>** and **sign up** (the first account becomes the admin).

## Step 8 — Give it an AI brain

Start the local model (or configure cloud):

```bash
./scripts/start-ai.sh        # macOS / Linux  (llama.cpp Gemma 4 12B on :8080)
./scripts/start-ai.ps1       # Windows
```

If even `start-ai` fails, run the container directly:

```bash
docker run -d --name llama-cpp --gpus all -p 8080:8080 -v llama_cpp_cache:/root/.cache \
  ghcr.io/ggml-org/llama.cpp:server-cuda \
  -hf ggml-org/gemma-4-12B-it-GGUF:Q4_K_M --alias gemma4:12b --no-mmproj \
  --reasoning-budget 0 --ctx-size 8192 --host 0.0.0.0 --port 8080 --gpu-layers all --no-webui
```

No GPU? Use a cloud provider or a small Ollama model — see
[AI models & token strategy](04-ai-models-and-token-strategy.md).

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `kubectl apply` fails on `secrets.yaml` | YAML must be UTF-8 **without a BOM**; re-save the file as UTF-8. |
| Pods stuck `ImagePullBackOff` | The image wasn't loaded into Kind — re-run Step 4 (note the `:local` tag and `--name sage`). |
| Pods stuck `Pending` | Cluster still starting, or low disk/RAM — `kubectl describe pod <name>` for the reason. |
| `Unknown`/`Error` pods after a host reboot | Kind needs a moment after Docker restarts; wait, or `kubectl rollout restart deployment/<name>`. |
| App loads but AI features fail | Start the model (Step 8) or configure cloud; the model takes ~30–60 s to load on first request. |
| Port 8080 already in use | Something else owns it; stop it or change the llama.cpp port **and** `LLAMA_CPP_BASE_URL` in `secrets.yaml`. |
| Start over cleanly | `kind delete cluster --name sage` and repeat from Step 1. |

> Want to run **without** Docker or Kubernetes at all? See
> [Running without Docker/Kubernetes](03-running-without-docker-or-kubernetes.md).
