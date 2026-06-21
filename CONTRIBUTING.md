# Contributing

Thanks for your interest in contributing!

## Getting started

- Keep changes focused and easy to review.
- Prefer plain TypeScript conventions; match the surrounding code.
- AI is a core part of this app (edge LLM chat, smart-search review, semantic memory, Resume Lab). Keep new AI features local-first and routed through the AI gateway.

## Development workflow

The app is built and runs on a local Kind cluster. See `docs/handoff.md` for the build/deploy loop,
`docs/architecture.md` for the design, and `docs/gotchas.md` before debugging anything environment-specific.
