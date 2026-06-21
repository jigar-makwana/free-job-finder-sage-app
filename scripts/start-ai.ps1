<#
.SYNOPSIS
  Start the local AI agent (llama.cpp serving Gemma 4 12B) for the app.

.DESCRIPTION
  Powers chat, smart-search review, Resume Lab, and JD analysis. The cluster reaches it on
  the host at host.docker.internal:8080 (the secrets default LLAMA_CPP_BASE_URL points there).

  Requires an NVIDIA GPU + NVIDIA Container Toolkit for --gpus all. ~7GB model download the
  first time (cached in the llama_cpp_cache volume). ~11GB VRAM on a 12GB card.

.EXAMPLE
  ./scripts/start-ai.ps1          # start (or restart) the model server
  ./scripts/start-ai.ps1 -Stop    # stop and remove the container
#>
[CmdletBinding()]
param([switch]$Stop)

$ErrorActionPreference = "Stop"
$Name = "llama-cpp"

function Remove-Container {
  docker rm -f $Name *> $null
}

if ($Stop) {
  Remove-Container
  Write-Host "Stopped $Name."
  exit 0
}

Write-Host "Starting llama.cpp (Gemma 4 12B) as container '$Name' on :8080 ..."
Remove-Container
# --no-mmproj and --reasoning-budget 0 are REQUIRED (the build can't load Gemma 4's
# projector, and reasoning-on returns empty message.content). See documents/04-ai-models-and-token-strategy.md.
docker run -d --name $Name --gpus all -p 8080:8080 -v llama_cpp_cache:/root/.cache `
  ghcr.io/ggml-org/llama.cpp:server-cuda `
  -hf ggml-org/gemma-4-12B-it-GGUF:Q4_K_M --alias gemma4:12b --no-mmproj `
  --reasoning-budget 0 --ctx-size 8192 --host 0.0.0.0 --port 8080 --gpu-layers all --no-webui | Out-Null
if ($LASTEXITCODE -ne 0) { Write-Host "ERROR: failed to start container." -ForegroundColor Red; exit 1 }

Write-Host "Waiting for the model to load (first run downloads ~7GB)..."
for ($i = 0; $i -lt 120; $i++) {
  try {
    $h = Invoke-RestMethod -Uri "http://localhost:8080/health" -TimeoutSec 2 -ErrorAction Stop
    if ($h.status -eq "ok") {
      Write-Host "AI agent is ready at http://localhost:8080 (model alias: gemma4:12b)." -ForegroundColor Green
      exit 0
    }
  } catch { }
  if (-not (docker ps -q -f "name=^$Name$")) {
    Write-Host "Container exited. Logs:" -ForegroundColor Red
    docker logs --tail 30 $Name
    exit 1
  }
  Start-Sleep -Seconds 3
}
Write-Host "Timed out waiting for the model. Check: docker logs $Name" -ForegroundColor Red
exit 1
