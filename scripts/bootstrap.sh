#!/usr/bin/env bash
#
# Free Job Finder Sage - one-and-done bootstrap for macOS / Linux.
#
# Spins up a local Kind cluster, generates strong random secrets, optionally collects
# search/cloud API keys, reviews your hardware and recommends an edge AI model, builds
# all images, deploys every Kubernetes resource, and waits until the app is ready.
#
# Usage:
#   ./scripts/bootstrap.sh                 # build + deploy (prompts for optional API keys)
#   ./scripts/bootstrap.sh --serve         # also port-forward the app when done
#   ./scripts/bootstrap.sh --force-secrets # regenerate k8s/secrets.yaml even if it exists
#   ./scripts/bootstrap.sh --non-interactive  # never prompt (CI / unattended)
#
# Prerequisites: Docker (running), kind, kubectl, openssl. See documents/README.md.
set -euo pipefail

CLUSTER_NAME="sage"
NAMESPACE="default"
SECRETS_FILE="k8s/secrets.yaml"
SERVE=false
FORCE_SECRETS=false
NON_INTERACTIVE=false

for arg in "$@"; do
  case "$arg" in
    --serve) SERVE=true ;;
    --force-secrets) FORCE_SECRETS=true ;;
    --non-interactive|--yes|-y) NON_INTERACTIVE=true ;;
    -h|--help) grep '^#' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $arg" >&2; exit 1 ;;
  esac
done

# Resolve repo root (this script lives in <root>/scripts).
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

info()  { printf '\033[1;36m==>\033[0m %s\n' "$*"; }
ok()    { printf '\033[1;32m  ok\033[0m %s\n' "$*"; }
warn()  { printf '\033[1;33m  ! \033[0m %s\n' "$*"; }
die()   { printf '\033[1;31mERROR:\033[0m %s\n' "$*" >&2; exit 1; }

# Interactive only when allowed AND a terminal is attached.
INTERACTIVE=true
[[ "$NON_INTERACTIVE" == true ]] && INTERACTIVE=false
[[ -e /dev/tty ]] || INTERACTIVE=false

# Rewrite a `KEY: ...` value in secrets.yaml (quoted). Portable across GNU/BSD sed.
set_secret() {
  local key="$1" val="$2" esc
  esc=$(printf '%s' "$val" | sed -e 's/[#&\\]/\\&/g')
  sed -i.bak -E "s#^([[:space:]]*${key}:[[:space:]]).*#\1\"${esc}\"#" "$SECRETS_FILE"
  rm -f "${SECRETS_FILE}.bak"
}

# Prompt for one optional API key and patch it into secrets.yaml (Enter = skip).
prompt_key() {
  local key="$1" label="$2" url="$3" val=""
  $INTERACTIVE || return 0
  printf '\n  %s\n  Get a free key: %s\n' "$label" "$url"
  printf '  Paste %s (Enter to skip): ' "$key"
  IFS= read -r val </dev/tty || val=""
  if [[ -n "$val" ]]; then set_secret "$key" "$val"; ok "$key saved"; else warn "$key skipped"; fi
}

# Yes/No prompt. $2 = default ("Y" or "N").
confirm() {
  local q="$1" def="${2:-N}" ans=""
  $INTERACTIVE || { [[ "$def" == "Y" ]] && return 0 || return 1; }
  local hint="[y/N]"; [[ "$def" == "Y" ]] && hint="[Y/n]"
  printf '  %s %s ' "$q" "$hint"
  IFS= read -r ans </dev/tty || ans=""
  [[ -z "$ans" ]] && ans="$def"
  [[ "$ans" =~ ^[Yy] ]]
}

# ----------------------------------------------------------------------------
# 1. Prerequisites
# ----------------------------------------------------------------------------
info "Checking prerequisites"
for cmd in docker kind kubectl openssl; do
  command -v "$cmd" >/dev/null 2>&1 || die "'$cmd' not found. Install it first (see documents/README.md)."
done
docker info >/dev/null 2>&1 || die "Docker is not running. Start Docker Desktop / the Docker daemon and retry."
ok "docker, kind, kubectl, openssl present; Docker is running"

# ----------------------------------------------------------------------------
# 2. Review hardware + recommend an edge AI model
# ----------------------------------------------------------------------------
info "Reviewing your system for local AI"
CPU_CORES=1; RAM_GB=0; GPU_NAME=""; VRAM_GB=0; OS="$(uname -s)"
if [[ "$OS" == "Linux" ]]; then
  CPU_CORES=$(nproc 2>/dev/null || echo 1)
  RAM_GB=$(awk '/MemTotal/{printf "%d", $2/1024/1024}' /proc/meminfo 2>/dev/null || echo 0)
elif [[ "$OS" == "Darwin" ]]; then
  CPU_CORES=$(sysctl -n hw.ncpu 2>/dev/null || echo 1)
  RAM_GB=$(( $(sysctl -n hw.memsize 2>/dev/null || echo 0) / 1024 / 1024 / 1024 ))
fi
if command -v nvidia-smi >/dev/null 2>&1; then
  GPU_NAME=$(nvidia-smi --query-gpu=name --format=csv,noheader 2>/dev/null | head -1 || true)
  VRAM_MB=$(nvidia-smi --query-gpu=memory.total --format=csv,noheader,nounits 2>/dev/null | head -1 || echo 0)
  [[ -n "${VRAM_MB:-}" ]] && VRAM_GB=$(( VRAM_MB / 1024 ))
fi
printf '    CPU cores: %s    RAM: %s GB    GPU: %s    VRAM: %s GB\n' \
  "$CPU_CORES" "$RAM_GB" "${GPU_NAME:-none (no NVIDIA GPU detected)}" "$VRAM_GB"

cat <<'CATALOG'

  Edge AI chat models and what they need:
    Model               Approx. need              How to run
    Gemma 4 12B (best)  ~12 GB GPU VRAM           llama.cpp -> ./scripts/start-ai.sh
    Qwen2.5 7B          ~8 GB VRAM / ~12 GB RAM   Ollama    -> ollama pull qwen2.5:7b
    Llama 3.2 3B        ~5 GB VRAM / ~8 GB RAM    Ollama    -> ollama pull llama3.2:3b
    Gemma 2 2B (tiny)   ~3 GB VRAM / ~6 GB RAM    Ollama    -> ollama pull gemma2:2b
    (nothing fits)      -                         Use a cloud API key (no GPU needed)
  Embeddings (semantic memory) always run on CPU/RAM (~1 GB) via Ollama nomic-embed-text.
CATALOG

REC_CLOUD=false
if   [[ "$VRAM_GB" -ge 12 ]]; then REC="Your GPU can run the best model: Gemma 4 12B. After deploy run  ./scripts/start-ai.sh"
elif [[ "$VRAM_GB" -ge 8  ]]; then REC="Your GPU fits a 7-8B model. Use Ollama:  ollama pull qwen2.5:7b   (set LOCAL_AI_BACKEND=ollama, OLLAMA_MODEL=qwen2.5:7b in k8s/secrets.yaml)"
elif [[ "$VRAM_GB" -ge 5  ]]; then REC="Your GPU fits a 3-4B model. Use Ollama:  ollama pull llama3.2:3b   (set LOCAL_AI_BACKEND=ollama, OLLAMA_MODEL=llama3.2:3b)"
elif [[ "$RAM_GB"  -ge 16 ]]; then REC="No big GPU, but plenty of RAM: run a 3B model on CPU via Ollama:  ollama pull llama3.2:3b   (slower; set LOCAL_AI_BACKEND=ollama, OLLAMA_MODEL=llama3.2:3b)"
elif [[ "$RAM_GB"  -ge 8  ]]; then REC="Limited hardware: try a tiny 2B model on CPU via Ollama:  ollama pull gemma2:2b   (set LOCAL_AI_BACKEND=ollama, OLLAMA_MODEL=gemma2:2b)"
else REC="Your system is too small for a local model - use a cloud AI provider instead."; REC_CLOUD=true
fi
printf '  Recommendation: %s\n' "$REC"

# ----------------------------------------------------------------------------
# 3. Generate secrets (strong random values) - never overwrite without --force-secrets
# ----------------------------------------------------------------------------
gen() { openssl rand -hex 32; }
if [[ -f "$SECRETS_FILE" && "$FORCE_SECRETS" == false ]]; then
  warn "$SECRETS_FILE already exists - keeping it (use --force-secrets to regenerate + re-prompt for keys)"
else
  info "Generating $SECRETS_FILE with random secrets"
  JWT="$(gen)"; ENC="$(gen)"; GW="$(gen)"; CRON="$(gen)"; DB_PW="$(gen)"
  # DB_PW (hex, URL-safe) is set in BOTH POSTGRES_URL and POSTGRES_PASSWORD so the app
  # and the Postgres init agree. No hardcoded DB password.
  sed \
    -e "s#tracker:CHANGE_ME@#tracker:${DB_PW}@#" \
    -e "s#^\( *POSTGRES_PASSWORD: \).*#\1${DB_PW}#" \
    -e "s#^\( *JWT_SECRET: \).*#\1${JWT}#" \
    -e "s#^\( *CREDENTIALS_ENCRYPTION_KEY: \).*#\1${ENC}#" \
    -e "s#^\( *AI_GATEWAY_TOKEN: \).*#\1${GW}#" \
    -e "s#^\( *CRAWLER_CRON_TOKEN: \).*#\1${CRON}#" \
    k8s/secrets.example.yaml > "$SECRETS_FILE"
  ok "Wrote $SECRETS_FILE (gitignored). DB password / JWT / encryption key / gateway + cron tokens randomized."

  # ----- Optional search-provider API keys (improve job coverage) -----
  if $INTERACTIVE; then
    info "Optional search-provider API keys (press Enter to skip any)"
    prompt_key "SERPAPI_API_KEY"     "SerpApi - Google Jobs results (free tier ~250 searches/month)" "https://serpapi.com/users/sign_up"
    prompt_key "BRAVE_SEARCH_API_KEY" "Brave Search - discovers crawlable company/ATS pages (free tier ~2k/month)" "https://api-dashboard.search.brave.com/register"
  fi

  # ----- Cloud AI key when no local model is viable -----
  if $REC_CLOUD && $INTERACTIVE; then
    printf '\n'
    if confirm "Add a cloud AI provider now so AI features work without a GPU?" "Y"; then
      base="https://api.openai.com/v1"; model="gpt-4o-mini"; key=""
      printf '  Base URL [%s]: ' "$base"; IFS= read -r ans </dev/tty || ans=""; [[ -n "$ans" ]] && base="$ans"
      printf '  Model [%s]: ' "$model"; IFS= read -r ans </dev/tty || ans=""; [[ -n "$ans" ]] && model="$ans"
      printf '  API key: '; IFS= read -r key </dev/tty || key=""
      if [[ -n "$key" ]]; then
        set_secret "CLOUD_FALLBACK_ENABLED" "true"
        set_secret "CLOUD_API_BASE" "$base"
        set_secret "CLOUD_MODEL" "$model"
        set_secret "CLOUD_API_KEY" "$key"
        ok "Cloud AI provider configured ($model)"
      else
        warn "No key entered - cloud AI left disabled (add it later in k8s/secrets.yaml)"
      fi
    fi
  fi
fi

# ----------------------------------------------------------------------------
# 4. Kind cluster
# ----------------------------------------------------------------------------
if kind get clusters 2>/dev/null | grep -qx "$CLUSTER_NAME"; then
  ok "Kind cluster '$CLUSTER_NAME' already exists"
else
  info "Creating Kind cluster '$CLUSTER_NAME'"
  kind create cluster --config k8s/kind-cluster.yaml
  ok "Cluster created"
fi
kubectl config use-context "kind-$CLUSTER_NAME" >/dev/null

# ----------------------------------------------------------------------------
# 5. Build images
# ----------------------------------------------------------------------------
info "Building images (this can take a few minutes the first time)"
build() { info "  building $1"; docker build -t "$1" "$2" >/dev/null; ok "$1"; }
build sage-api:local  apps/api
build sage-app:local  apps/app
build sage-ai-gateway:local   apps/ai-gateway
build sage-crawler:local      apps/job-crawler

# ----------------------------------------------------------------------------
# 6. Load images into the cluster
# ----------------------------------------------------------------------------
info "Loading images into Kind"
kind load docker-image \
  sage-api:local sage-app:local \
  sage-ai-gateway:local sage-crawler:local \
  --name "$CLUSTER_NAME" >/dev/null
ok "Images loaded"

# ----------------------------------------------------------------------------
# 7. Apply manifests
# ----------------------------------------------------------------------------
info "Applying Kubernetes manifests"
apply() { kubectl apply -n "$NAMESPACE" -f "$1" >/dev/null; }
apply k8s/secrets.yaml
apply k8s/postgres-pvc.yaml
apply k8s/postgres-deployment.yaml
apply k8s/postgres-service.yaml
apply k8s/ai-gateway-deployment.yaml
apply k8s/ai-gateway-service.yaml
apply k8s/job-crawler-deployment.yaml
apply k8s/job-crawler-service.yaml
apply k8s/api-deployment.yaml
apply k8s/api-service.yaml
apply k8s/app-deployment.yaml
apply k8s/app-service.yaml
# Background pipeline: crawl, pre-filter, smart-search review, and matched-jobs retention.
apply k8s/crawler-cronjob.yaml
apply k8s/prefilter-cronjob.yaml
apply k8s/smart-search-cronjob.yaml
apply k8s/matched-retention-cronjob.yaml
ok "Manifests applied"

# ----------------------------------------------------------------------------
# 8. Wait for rollouts
# ----------------------------------------------------------------------------
info "Waiting for deployments to become ready"
for dep in sage-postgres sage-ai-gateway sage-crawler sage-api sage-app; do
  kubectl rollout status -n "$NAMESPACE" "deployment/$dep" --timeout=180s
done
ok "All deployments are ready"

# ----------------------------------------------------------------------------
# 9. Optionally start the RAM model (Ollama embeddings) now
# ----------------------------------------------------------------------------
if $INTERACTIVE; then
  printf '\n'
  if confirm "Start the RAM model now (Ollama 'nomic-embed-text' for semantic memory, ~300MB, CPU)?" "Y"; then
    docker rm -f ollama >/dev/null 2>&1 || true
    docker run -d --name ollama --restart unless-stopped -v ollama:/root/.ollama -p 11434:11434 ollama/ollama >/dev/null
    info "Pulling nomic-embed-text (one-time)..."
    docker exec ollama ollama pull nomic-embed-text
    ok "Embeddings model running on CPU/RAM (Ollama on :11434)"
  fi
fi

# ----------------------------------------------------------------------------
# 10. Done
# ----------------------------------------------------------------------------
printf '\n\033[1;32mFree Job Finder Sage is up.\033[0m\n'
cat <<EOF

  Open the app:   kubectl port-forward svc/sage-app 4000:80
                  then visit  http://localhost:4000   (sign up to create your account)

  Your AI recommendation:
    $REC

  More AI options & cloud setup:  documents/README.md
  Search API keys (SerpApi/Brave): documents/README.md  ("Search API keys")

  Useful:
    kubectl get pods
    kubectl logs deploy/sage-api -f
    kind delete cluster --name $CLUSTER_NAME   # tear everything down

EOF

if [[ "$SERVE" == true ]]; then
  info "Port-forwarding http://localhost:4000  (Ctrl+C to stop; the cluster keeps running)"
  exec kubectl port-forward svc/sage-app 4000:80
fi
