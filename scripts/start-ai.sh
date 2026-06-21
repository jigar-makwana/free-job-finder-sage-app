#!/usr/bin/env bash
#
# Start the local AI agent (llama.cpp serving Gemma 4 12B) that powers the app's chat,
# smart-search review, Resume Lab, and JD analysis. The cluster reaches it on the host at
# host.docker.internal:8080, which the secrets default LLAMA_CPP_BASE_URL already points to.
#
# Requires an NVIDIA GPU + the NVIDIA Container Toolkit for --gpus all. ~7GB model download
# the first time (cached in the llama_cpp_cache volume). ~11GB VRAM on a 12GB card.
#
# Usage:  ./scripts/start-ai.sh         # start (or restart) the model server
#         ./scripts/start-ai.sh --stop  # stop and remove the container
set -euo pipefail

NAME="llama-cpp"

if [[ "${1:-}" == "--stop" ]]; then
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  echo "Stopped $NAME."
  exit 0
fi

echo "Starting llama.cpp (Gemma 4 12B) as container '$NAME' on :8080 ..."
docker rm -f "$NAME" >/dev/null 2>&1 || true
# --no-mmproj and --reasoning-budget 0 are REQUIRED (the build can't load Gemma 4's
# projector, and reasoning-on returns empty message.content). See documents/04-ai-models-and-token-strategy.md.
docker run -d --name "$NAME" --gpus all -p 8080:8080 -v llama_cpp_cache:/root/.cache \
  ghcr.io/ggml-org/llama.cpp:server-cuda \
  -hf ggml-org/gemma-4-12B-it-GGUF:Q4_K_M --alias gemma4:12b --no-mmproj \
  --reasoning-budget 0 --ctx-size 8192 --host 0.0.0.0 --port 8080 --gpu-layers all --no-webui >/dev/null

echo "Waiting for the model to load (first run downloads ~7GB)..."
for _ in $(seq 1 120); do
  if curl -s -m 2 http://localhost:8080/health 2>/dev/null | grep -q '"status":"ok"'; then
    echo "AI agent is ready at http://localhost:8080 (model alias: gemma4:12b)."
    exit 0
  fi
  if [[ -z "$(docker ps -q -f name="^${NAME}$")" ]]; then
    echo "Container exited. Logs:" >&2; docker logs --tail 30 "$NAME" >&2; exit 1
  fi
  sleep 3
done
echo "Timed out waiting for the model. Check: docker logs $NAME" >&2
exit 1
