# AI Models, Context Windows & Token Strategy

This document covers which AI models to run, how their **context windows** are
budgeted, where **tokens** go, and how AI capacity is **divided fairly across
multiple users**. The throughline: this is a single-GPU, local-first app serving
several users, so every design choice protects a scarce resource.

---

## 1. Two models, two compute pools

The app runs **two** models with deliberately separate hardware:

| Model | Job | Runs on | Why there |
| --- | --- | --- | --- |
| **Chat model** (e.g. Gemma 4 12B) | chat, job review, Resume Lab, JD analysis | **GPU VRAM** | needs the throughput; benefits from GPU |
| **Embedding model** (`nomic-embed-text`, 768-dim) | semantic memory vectors | **CPU / system RAM** | small + frequent; keeps the GPU free for chat |

The gateway sends `num_gpu:0` for embeddings so they **never compete with chat for
VRAM**. This is why the bootstrap can *always* start the embedding model (RAM is
plentiful) and only *advises* on the chat model (VRAM is scarce).

## 2. Choosing the chat model for your hardware

The bootstrap detects RAM + GPU/VRAM and recommends from this ladder:

| Model | Params | Quant | Approx. need | Runtime | Notes |
| --- | --- | --- | --- | --- | --- |
| **Gemma 4 12B** | 12B | Q4_K_M | ~12 GB VRAM | llama.cpp | best quality; the project default |
| **Qwen2.5 7B** | 7B | Q4 | ~8 GB VRAM / ~12 GB RAM | Ollama | strong, smaller |
| **Llama 3.2 3B** | 3B | Q4 | ~5 GB VRAM / ~8 GB RAM | Ollama | runs on modest GPUs or CPU |
| **Gemma 2 2B** | 2B | Q4 | ~3 GB VRAM / ~6 GB RAM | Ollama | last-resort local |
| *(cloud)* | — | — | none | OpenAI-compatible | when no local model fits |

**Why Gemma 4 12B Q4_K_M as the default:** it's the largest model that fits an
RTX-4070-class **12 GB** card at a usable context, and it follows the
strict-JSON-verdict instructions reliably. Two flags are mandatory and were found
by testing:
- `--no-mmproj` — skip Gemma 4's vision projector (this build can't load it; text-only).
- `--reasoning-budget 0` — turn off "thinking", which otherwise returns empty
  `message.content` and wastes 250+ tokens per call.

## 3. Context window: why 8192, and the trade-off

`--ctx-size 8192` (and `OLLAMA_NUM_CTX=8192`) is the sweet spot:

- At 8192 tokens with all layers on GPU, Gemma 4 12B Q4_K_M uses **~11 GB of
  12 GB** VRAM — it fits with headroom.
- **16384 would OOM** the card.
- The cost: very long Resume-Lab / JD prompts can bump against 8192. That's an
  accepted trade-off on 12 GB; raise `--ctx-size` (and the env) only if you have
  spare VRAM.

## 4. Where the tokens go (and how they're capped)

Every AI call assembles a prompt from several parts, each **bounded** so the total
stays inside the context window:

| Prompt part | Cap | Why the cap |
| --- | --- | --- |
| Retrieved semantic memory | top **5** items (`MEMORY_TOP_K`), min cosine **0.6** | only the most relevant facts; no padding |
| Job posting body (review) | **9000 chars** | enough to judge a posting; leaves room for the rest |
| User AI criteria | **6000 chars** (`CRITERIA_MAX_CHARS`) | a big pasted doc can't blow past `ctx` |
| Chat history (assembly) | **~12000 chars** (`CHAT_CONTEXT_CHAR_BUDGET`) | older turns are dropped before a large prompt overflows |

These caps are not arbitrary — they're the levers that keep a single 8192-token
window usable while still giving the model what it needs to decide.

**Keeping the model warm:** `OLLAMA_KEEP_ALIVE=-1` (and llama.cpp residency) keeps
the model loaded between requests, so the first call after idle skips the cold
load (warm first-token ~0.4 s instead of a multi-second reload).

## 5. Dividing AI capacity across users (the interesting part)

A single GPU serving multiple users needs a **fair-share** policy, or one user's
batch review starves everyone else. The app implements this in
`withFairAiSlot` (`apps/api/src/lib/ai.ts`):

```
perUserCapacity = max(1, floor(AI_TOTAL_CAPACITY / activeUsers))
```

- **`AI_TOTAL_CAPACITY`** (default **4**) is the total number of concurrent AI
  calls allowed.
- It's divided by the number of **currently active users**, so each user gets an
  equal slice of concurrency that **shrinks as more users come online** and grows
  back as they leave.
- A user at their limit **waits in a FIFO queue** until a slot frees, rather than
  piling more load on the GPU.

On top of that:
- **`SMART_SEARCH_CYCLE_CAP`** (default 250) bounds how many pending listings the
  background reviewer processes **per user per tick**, so the per-tick GPU time is
  predictable.
- The smart-search scheduler is **round-robin by oldest-review-first**, so no
  user is starved across ticks.
- An in-process **reply cache** short-circuits identical repeated prompts so the
  GPU isn't asked to recompute them.

**Honest limitation:** the fair-share semaphore, lockout, and reply cache are
**in-process**, so they're only correct while the API runs as a **single
replica** (the current deployment). To scale the API horizontally, replace the
in-memory semaphore with a **distributed** one (Redis, or Postgres advisory
locks). This is called out in the code and the security model.

## 6. Local vs. cloud routing

The default is **local-first**. Cloud is used only when:
- the user picks a saved cloud connection for a message or as their default, or
- `CLOUD_FALLBACK_ENABLED=true` and the prompt exceeds
  `ROUTER_CLOUD_CHAR_THRESHOLD` (default 4000 chars) — i.e., overflow long prompts
  to a bigger cloud context while everyday prompts stay local, or
- a local call fails (symmetric runtime fallback; for streaming, only before the
  first token).

**Sensitive prompts always stay local**, even when a cloud model is selected.
Per-user cloud keys are stored **AES-256-GCM encrypted** and passed inline to the
gateway per request — the API never persists a cloud key in plaintext.

## 7. Picking a model: a quick rule of thumb

- **12 GB+ GPU** → Gemma 4 12B locally (`./scripts/start-ai.sh`). Best results.
- **6–11 GB GPU** → Qwen2.5 7B / Llama 3.2 3B on Ollama.
- **No GPU, ≥16 GB RAM** → Llama 3.2 3B on CPU via Ollama (slower but private).
- **No GPU, ≤8 GB RAM** → use a cloud provider; local will be painful.

Always run `nomic-embed-text` for embeddings — it's tiny and CPU-bound, and it
makes semantic memory work regardless of which chat model you pick.

---

*Related: [Engineering decisions](01-engineering-decisions.md) ·
[Security & safety](05-security-and-safety.md).*
