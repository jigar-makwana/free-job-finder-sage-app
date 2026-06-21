<#
.SYNOPSIS
  Free Job Finder Sage - one-and-done bootstrap for Windows (PowerShell).

.DESCRIPTION
  Spins up a local Kind cluster, generates strong random secrets, optionally collects
  search/cloud API keys, reviews your hardware and recommends an edge AI model, builds all
  images, deploys every Kubernetes resource, and waits until the app is ready.

.EXAMPLE
  ./scripts/bootstrap.ps1
  ./scripts/bootstrap.ps1 -Serve            # also port-forward the app when done
  ./scripts/bootstrap.ps1 -ForceSecrets     # regenerate k8s/secrets.yaml and re-prompt for keys
  ./scripts/bootstrap.ps1 -NonInteractive   # never prompt (CI / unattended)

.NOTES
  Prerequisites: Docker Desktop (running), kind, kubectl. See documents/README.md.
#>
[CmdletBinding()]
param(
  [switch]$Serve,
  [switch]$ForceSecrets,
  [switch]$NonInteractive
)

$ErrorActionPreference = "Stop"
$ClusterName = "sage"
$Namespace = "default"
$SecretsFile = "k8s/secrets.yaml"
$Interactive = -not $NonInteractive

# Repo root (this script lives in <root>/scripts).
$Root = Split-Path -Parent $PSScriptRoot
Set-Location $Root

function Write-Info($m) { Write-Host "==> $m" -ForegroundColor Cyan }
function Write-Ok($m)   { Write-Host "  ok $m" -ForegroundColor Green }
function Write-Warn2($m){ Write-Host "  ! $m" -ForegroundColor Yellow }
function Die($m) { Write-Host "ERROR: $m" -ForegroundColor Red; exit 1 }
function Assert-LastExit($m) { if ($LASTEXITCODE -ne 0) { Die $m } }

# Rewrite a `KEY: ...` value in secrets.yaml (quoted). Writes UTF-8 without BOM.
function Set-SecretValue($key, $val) {
  $path = Join-Path $Root $SecretsFile
  $c = Get-Content $path -Raw
  $valSafe = $val.Replace('$', '$$')   # protect $ in the -replace replacement string
  $pattern = "(?m)^(\s*" + [regex]::Escape($key) + ":\s).*"
  $c = $c -replace $pattern, ('${1}"' + $valSafe + '"')
  [System.IO.File]::WriteAllText($path, $c, (New-Object System.Text.UTF8Encoding($false)))
}

# Prompt for one optional API key and patch it into secrets.yaml (Enter = skip).
function Prompt-Key($key, $label, $url) {
  if (-not $Interactive) { return }
  Write-Host ""
  Write-Host "  $label"
  Write-Host "  Get a free key: $url"
  $val = Read-Host "  Paste $key (Enter to skip)"
  if ($val) { Set-SecretValue $key $val; Write-Ok "$key saved" } else { Write-Warn2 "$key skipped" }
}

# Yes/No prompt. $def = "Y" or "N".
function Confirm-YesNo($q, $def) {
  if (-not $Interactive) { return ($def -eq "Y") }
  $hint = "[y/N]"; if ($def -eq "Y") { $hint = "[Y/n]" }
  $ans = Read-Host "  $q $hint"
  if (-not $ans) { $ans = $def }
  return ($ans -match "^[Yy]")
}

function New-Secret {
  $bytes = New-Object byte[] 32
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  $rng.GetBytes($bytes)
  ($bytes | ForEach-Object { $_.ToString("x2") }) -join ""
}

# ----------------------------------------------------------------------------
# 1. Prerequisites
# ----------------------------------------------------------------------------
Write-Info "Checking prerequisites"
foreach ($cmd in @("docker", "kind", "kubectl")) {
  if (-not (Get-Command $cmd -ErrorAction SilentlyContinue)) {
    Die "'$cmd' not found. Install it first (see documents/README.md)."
  }
}
docker info *> $null
if ($LASTEXITCODE -ne 0) { Die "Docker is not running. Start Docker Desktop and retry." }
Write-Ok "docker, kind, kubectl present; Docker is running"

# ----------------------------------------------------------------------------
# 2. Review hardware + recommend an edge AI model
# ----------------------------------------------------------------------------
Write-Info "Reviewing your system for local AI"
$cores = $env:NUMBER_OF_PROCESSORS
$ramGB = [math]::Round((Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory / 1GB)
$gpuName = "none (no NVIDIA GPU detected)"; $vramGB = 0
if (Get-Command nvidia-smi -ErrorAction SilentlyContinue) {
  try {
    $n = (nvidia-smi --query-gpu=name --format=csv,noheader | Select-Object -First 1)
    if ($n) { $gpuName = $n.Trim() }
    $v = (nvidia-smi --query-gpu=memory.total --format=csv,noheader,nounits | Select-Object -First 1)
    if ($v) { $vramGB = [int]([int]($v.Trim()) / 1024) }
  } catch { }
}
Write-Host "    CPU cores: $cores    RAM: $ramGB GB    GPU: $gpuName    VRAM: $vramGB GB"

Write-Host @'

  Edge AI chat models and what they need:
    Model               Approx. need              How to run
    Gemma 4 12B (best)  ~12 GB GPU VRAM           llama.cpp -> ./scripts/start-ai.ps1
    Qwen2.5 7B          ~8 GB VRAM / ~12 GB RAM   Ollama    -> ollama pull qwen2.5:7b
    Llama 3.2 3B        ~5 GB VRAM / ~8 GB RAM    Ollama    -> ollama pull llama3.2:3b
    Gemma 2 2B (tiny)   ~3 GB VRAM / ~6 GB RAM    Ollama    -> ollama pull gemma2:2b
    (nothing fits)      -                         Use a cloud API key (no GPU needed)
  Embeddings (semantic memory) always run on CPU/RAM (~1 GB) via Ollama nomic-embed-text.
'@

$recCloud = $false
if     ($vramGB -ge 12) { $rec = "Your GPU can run the best model: Gemma 4 12B. After deploy run  ./scripts/start-ai.ps1" }
elseif ($vramGB -ge 8)  { $rec = "Your GPU fits a 7-8B model. Use Ollama:  ollama pull qwen2.5:7b   (set LOCAL_AI_BACKEND=ollama, OLLAMA_MODEL=qwen2.5:7b in k8s/secrets.yaml)" }
elseif ($vramGB -ge 5)  { $rec = "Your GPU fits a 3-4B model. Use Ollama:  ollama pull llama3.2:3b   (set LOCAL_AI_BACKEND=ollama, OLLAMA_MODEL=llama3.2:3b)" }
elseif ($ramGB  -ge 16) { $rec = "No big GPU, but plenty of RAM: run a 3B model on CPU via Ollama:  ollama pull llama3.2:3b   (slower; set LOCAL_AI_BACKEND=ollama, OLLAMA_MODEL=llama3.2:3b)" }
elseif ($ramGB  -ge 8)  { $rec = "Limited hardware: try a tiny 2B model on CPU via Ollama:  ollama pull gemma2:2b   (set LOCAL_AI_BACKEND=ollama, OLLAMA_MODEL=gemma2:2b)" }
else   { $rec = "Your system is too small for a local model - use a cloud AI provider instead."; $recCloud = $true }
Write-Host "  Recommendation: $rec"

# ----------------------------------------------------------------------------
# 3. Generate secrets (strong random values) - never overwrite without -ForceSecrets
# ----------------------------------------------------------------------------
if ((Test-Path $SecretsFile) -and (-not $ForceSecrets)) {
  Write-Warn2 "$SecretsFile already exists - keeping it (use -ForceSecrets to regenerate + re-prompt for keys)"
} else {
  Write-Info "Generating $SecretsFile with random secrets"
  $jwt = New-Secret; $enc = New-Secret; $gw = New-Secret; $cron = New-Secret; $dbpw = New-Secret
  $c = Get-Content "k8s/secrets.example.yaml" -Raw
  # $dbpw (hex, URL-safe) goes in BOTH POSTGRES_URL and POSTGRES_PASSWORD so they match.
  $c = $c -replace 'tracker:CHANGE_ME@', ('tracker:' + $dbpw + '@')
  $c = $c -replace '(?m)^(\s*POSTGRES_PASSWORD:\s).*',          ('${1}' + $dbpw)
  $c = $c -replace '(?m)^(\s*JWT_SECRET:\s).*',                ('${1}' + $jwt)
  $c = $c -replace '(?m)^(\s*CREDENTIALS_ENCRYPTION_KEY:\s).*', ('${1}' + $enc)
  $c = $c -replace '(?m)^(\s*AI_GATEWAY_TOKEN:\s).*',           ('${1}' + $gw)
  $c = $c -replace '(?m)^(\s*CRAWLER_CRON_TOKEN:\s).*',         ('${1}' + $cron)
  [System.IO.File]::WriteAllText((Join-Path $Root $SecretsFile), $c, (New-Object System.Text.UTF8Encoding($false)))
  Write-Ok "Wrote $SecretsFile (gitignored). DB password / JWT / encryption key / gateway + cron tokens randomized."

  # ----- Optional search-provider API keys (improve job coverage) -----
  if ($Interactive) {
    Write-Info "Optional search-provider API keys (press Enter to skip any)"
    Prompt-Key "SERPAPI_API_KEY"      "SerpApi - Google Jobs results (free tier ~250 searches/month)" "https://serpapi.com/users/sign_up"
    Prompt-Key "BRAVE_SEARCH_API_KEY" "Brave Search - discovers crawlable company/ATS pages (free tier ~2k/month)" "https://api-dashboard.search.brave.com/register"
  }

  # ----- Cloud AI key when no local model is viable -----
  if ($recCloud -and $Interactive) {
    Write-Host ""
    if (Confirm-YesNo "Add a cloud AI provider now so AI features work without a GPU?" "Y") {
      $base = Read-Host "  Base URL (Enter for https://api.openai.com/v1)"; if (-not $base) { $base = "https://api.openai.com/v1" }
      $model = Read-Host "  Model (Enter for gpt-4o-mini)"; if (-not $model) { $model = "gpt-4o-mini" }
      $key = Read-Host "  API key"
      if ($key) {
        Set-SecretValue "CLOUD_FALLBACK_ENABLED" "true"
        Set-SecretValue "CLOUD_API_BASE" $base
        Set-SecretValue "CLOUD_MODEL" $model
        Set-SecretValue "CLOUD_API_KEY" $key
        Write-Ok "Cloud AI provider configured ($model)"
      } else {
        Write-Warn2 "No key entered - cloud AI left disabled (add it later in k8s/secrets.yaml)"
      }
    }
  }
}

# ----------------------------------------------------------------------------
# 4. Kind cluster
# ----------------------------------------------------------------------------
$existing = (kind get clusters) 2>$null
if ($existing -contains $ClusterName) {
  Write-Ok "Kind cluster '$ClusterName' already exists"
} else {
  Write-Info "Creating Kind cluster '$ClusterName'"
  kind create cluster --config k8s/kind-cluster.yaml
  Assert-LastExit "Failed to create Kind cluster"
  Write-Ok "Cluster created"
}
kubectl config use-context "kind-$ClusterName" | Out-Null

# ----------------------------------------------------------------------------
# 5. Build images
# ----------------------------------------------------------------------------
Write-Info "Building images (this can take a few minutes the first time)"
function Build-Image($tag, $context) {
  Write-Info "  building $tag"
  docker build -t $tag $context
  Assert-LastExit "docker build failed for $tag"
  Write-Ok $tag
}
Build-Image "sage-api:local"  "apps/api"
Build-Image "sage-app:local"  "apps/app"
Build-Image "sage-ai-gateway:local"   "apps/ai-gateway"
Build-Image "sage-crawler:local"      "apps/job-crawler"

# ----------------------------------------------------------------------------
# 6. Load images into the cluster
# ----------------------------------------------------------------------------
Write-Info "Loading images into Kind"
kind load docker-image `
  sage-api:local sage-app:local `
  sage-ai-gateway:local sage-crawler:local `
  --name $ClusterName
Assert-LastExit "Failed to load images into Kind"
Write-Ok "Images loaded"

# ----------------------------------------------------------------------------
# 7. Apply manifests
# ----------------------------------------------------------------------------
Write-Info "Applying Kubernetes manifests"
$manifests = @(
  "secrets.yaml",
  "postgres-pvc.yaml", "postgres-deployment.yaml", "postgres-service.yaml",
  "ai-gateway-deployment.yaml", "ai-gateway-service.yaml",
  "job-crawler-deployment.yaml", "job-crawler-service.yaml",
  "api-deployment.yaml", "api-service.yaml",
  "app-deployment.yaml", "app-service.yaml",
  # Background pipeline: crawl, pre-filter, smart-search review, matched-jobs retention.
  "crawler-cronjob.yaml", "prefilter-cronjob.yaml",
  "smart-search-cronjob.yaml", "matched-retention-cronjob.yaml"
)
foreach ($m in $manifests) {
  kubectl apply -n $Namespace -f "k8s/$m" | Out-Null
  Assert-LastExit "kubectl apply failed for $m"
}
Write-Ok "Manifests applied"

# ----------------------------------------------------------------------------
# 8. Wait for rollouts
# ----------------------------------------------------------------------------
Write-Info "Waiting for deployments to become ready"
foreach ($dep in @("sage-postgres", "sage-ai-gateway", "sage-crawler", "sage-api", "sage-app")) {
  kubectl rollout status -n $Namespace "deployment/$dep" --timeout=180s
  Assert-LastExit "Deployment $dep did not become ready"
}
Write-Ok "All deployments are ready"

# ----------------------------------------------------------------------------
# 9. Optionally start the RAM model (Ollama embeddings) now
# ----------------------------------------------------------------------------
if ($Interactive) {
  Write-Host ""
  if (Confirm-YesNo "Start the RAM model now (Ollama 'nomic-embed-text' for semantic memory, ~300MB, CPU)?" "Y") {
    docker rm -f ollama *> $null
    docker run -d --name ollama --restart unless-stopped -v ollama:/root/.ollama -p 11434:11434 ollama/ollama | Out-Null
    if ($LASTEXITCODE -eq 0) {
      Write-Info "Pulling nomic-embed-text (one-time)..."
      docker exec ollama ollama pull nomic-embed-text
      Write-Ok "Embeddings model running on CPU/RAM (Ollama on :11434)"
    } else {
      Write-Warn2 "Could not start Ollama (is port 11434 free?). Skipping."
    }
  }
}

# ----------------------------------------------------------------------------
# 10. Done
# ----------------------------------------------------------------------------
Write-Host ""
Write-Host "Free Job Finder Sage is up." -ForegroundColor Green
Write-Host @"

  Open the app:   kubectl port-forward svc/sage-app 4000:80
                  then visit  http://localhost:4000   (sign up to create your account)

  Your AI recommendation:
    $rec

  More AI options & cloud setup:  documents/README.md
  Search API keys (SerpApi/Brave): documents/README.md  ("Search API keys")

  Useful:
    kubectl get pods
    kubectl logs deploy/sage-api -f
    kind delete cluster --name $ClusterName   # tear everything down
"@

if ($Serve) {
  Write-Info "Port-forwarding http://localhost:4000  (Ctrl+C to stop; the cluster keeps running)"
  kubectl port-forward svc/sage-app 4000:80
}
