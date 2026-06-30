# Antigravity (agy) plugin for Claude Code

Use the **Antigravity CLI (`agy`)** from inside Claude Code for code reviews or to delegate tasks to another agent model.

Forked from [`abiswas97/gemini-plugin-cc`](https://github.com/abiswas97/gemini-plugin-cc) (itself based on [`openai/codex-plugin-cc`](https://github.com/openai/codex-plugin-cc)) and re-targeted from the Gemini CLI to the Antigravity CLI. Because `agy` exposes a simple one-shot `--print` interface (no ACP), the runtime is a thin subprocess adapter (`scripts/lib/agy.mjs`) — the rest of the plugin is unchanged.

## What you get

- `/agy:review` — read-only code review (git diff → structured JSON verdict)
- `/agy:adversarial-review` — steerable challenge review
- `/agy:rescue`, `/agy:status`, `/agy:result`, `/agy:cancel` — delegate work and manage background jobs
- `/agy:setup` — verify the `agy` CLI is ready and manage the review gate
- `/agy:task` — quick one-off task delegation

## Requirements

- **Antigravity CLI** (`agy`) installed and authenticated — run `agy` once to log in, then `agy models` should list models.
- **Node.js 18.18+**

## Models

`agy` is a multi-model gateway. Use `--model` with an alias (resolved in `scripts/lib/models.mjs`) or the exact name from `agy models`:

| alias | model |
|---|---|
| `flash` | Gemini 3.5 Flash (Medium) |
| `flash-high` / `flash-low` | Gemini 3.5 Flash (High/Low) |
| `pro` / `pro-low` | Gemini 3.1 Pro (High/Low) |
| `sonnet` | Claude Sonnet 4.6 (Thinking) |
| `opus` | Claude Opus 4.6 (Thinking) |
| `gpt` | GPT-OSS 120B (Medium) |

## Install

```bash
/plugin marketplace add <your-github-owner>/agy-plugin-cc
/plugin install agy
```

## Notes / limitations vs the Gemini original

- Print mode is one-shot: no live token streaming, and resumable session ids are not surfaced (`--conversation` resume is best-effort).
- The `acp-*` runtime files were removed (agy does not speak ACP).
- Authored by **MMK**.
