<p align="center">
  <img src="docs/banner.svg" alt="Free Model Aggregator — Auto-failover router across 7 free LLM providers" width="100%">
</p>

<p align="center">
  <a href="https://github.com/AryanPatelx/free-model-aggregator/actions/workflows/test.yml"><img src="https://github.com/AryanPatelx/free-model-aggregator/actions/workflows/test.yml/badge.svg" alt="Tests"></a>
  <a href="https://github.com/AryanPatelx/free-model-aggregator/releases/latest"><img src="https://img.shields.io/github/v/release/AryanPatelx/free-model-aggregator?color=145643" alt="Latest release"></a>
  <img src="https://img.shields.io/badge/node-%3E%3D24-145643" alt="Node.js 24+">
  <img src="https://img.shields.io/badge/dependencies-0-145643" alt="Zero dependencies">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT License"></a>
  <a href="https://aryanpatelx.github.io/free-model-aggregator/"><img src="https://img.shields.io/badge/live%20site-free%20models%20%2B%20workbench-36a37a" alt="Live site"></a>
</p>

<p align="center">
  <strong>Stop losing flow to <code>429 Too Many Requests</code> on free AI models.</strong><br>
  Browse free-tier models live, generate a zero-secret <code>fma.json</code>, and run one loopback proxy that auto-fails over across <strong>7 local &amp; free-tier providers</strong> for Cursor, Cline, OpenCode, and Claude Code.
</p>

<p align="center">
  <a href="https://aryanpatelx.github.io/free-model-aggregator/"><strong>Open Live Free Models &amp; Workbench →</strong></a> ·
  <a href="https://github.com/AryanPatelx/free-model-aggregator/releases/latest">Download v0.4.0</a> ·
  <a href="ARCHITECTURE.md">Architecture</a> ·
  <a href="CHANGELOG.md">Changelog</a> ·
  <a href="CONTRIBUTING.md">Contribute</a>
</p>

---

## Why Use This?

- **One local endpoint** (`127.0.0.1:4141`) speaking **both OpenAI and Anthropic wires** — streaming SSE, tool calling, vision, and offline `POST /v1/messages/count_tokens` for Claude Code.
- **Automatic cooldown & failover** — when Provider 1 returns `429`/`5xx`, times out, or fails before the first committed SSE event, `fma serve` cools it down and retries on Provider 2. `--strategy fastest` routes using EWMA latency saved locally in `state.json`.
- **Zero dependencies, zero telemetry, zero secret leaks** — pure Node.js 24 ESM, `fma.json` rejects raw secrets (`keyEnv` only), and the [browser workbench](https://aryanpatelx.github.io/free-model-aggregator/) runs strictly offline (`connect-src 'none'`).

## 30-Second Quickstart

```sh
# Install v0.4.0 (or `npx free-model-aggregator` once published to npm)
npm install -g https://github.com/AryanPatelx/free-model-aggregator/releases/download/v0.4.0/free-model-aggregator-0.4.0.tgz

# 1. Auto-detect local Ollama/LM Studio models & write a starter fma.json
fma init

# 2. Check provider reachability, latency, and cooldowns (no keys printed)
fma doctor

# 3. Start the loopback proxy with latency-aware failover
fma serve --config fma.json --strategy fastest
```

Point any tool to `http://127.0.0.1:4141`:

| Tool | Config |
| --- | --- |
| **Cursor** | OpenAI Base URL: `http://127.0.0.1:4141/v1` · Key: `fma-local` · Model: `auto` |
| **Cline** | Provider: `OpenAI Compatible` · Base URL: `http://127.0.0.1:4141/v1` · Model: `auto` |
| **Claude Code** | `ANTHROPIC_BASE_URL=http://127.0.0.1:4141 ANTHROPIC_API_KEY=fma-local claude` |
| **OpenCode** | `@ai-sdk/openai-compatible` with `baseURL: "http://127.0.0.1:4141/v1"` (full JSON below) |

## Live Free Models (Auto-Updated Daily)

<!-- FREE_MODELS_TABLE_START -->
*Snapshot updated `2026-12-26` (14 verified `:free` models on OpenRouter — [browse providers & offers on the live site](https://aryanpatelx.github.io/free-model-aggregator/)).*

| Model ID | Context | Capabilities |
| --- | ---: | --- |
| `openrouter/~z-ai/glm-latest:free` | 1M | tools |
| `openrouter/particle-ai/particle-1:free` | 1M | tools, vision |
| `openrouter/prime-intellect/intellect-4:free` | 1M | tools |
| `openrouter/z-ai/glm-5.3:free` | 1M | tools |
| `openrouter/nvidia/nemotron-3-ultra-550b-a55b:free` | 1M | tools |
| `openrouter/nvidia/nemotron-3.5-lightning:free` | 1M | tools |
| `openrouter/nvidia/nemotron-3.5-super-vl:free` | 1M | tools, vision |
| `openrouter/scaledown/toolcall:free` | 1M | tools |
| `openrouter/~recursive/flint-latest:free` | 262K | tools |
| `openrouter/google/gemma-4-26b-a4b-it:free` | 262K | tools, vision |
<!-- FREE_MODELS_TABLE_END -->

> Check current free-tier quotas and policies directly with each provider — full signup links live on the [Free Models tab](https://aryanpatelx.github.io/free-model-aggregator/).

## 7 Opt-In Free-Tier Providers

Remote providers are strictly opt-in: no request leaves your machine unless you set its key and list a model from that provider.

| Provider ID | Type | Wire | Env Var | Key / Download | Notes |
| --- | --- | --- | --- | --- | --- |
| `ollama` | Local | OpenAI | *(none)* | [ollama.com](https://ollama.com/download) | `127.0.0.1:11434/v1`; excludes `:cloud` / `-cloud` tags |
| `lmstudio` | Local | OpenAI | *(none)* | [lmstudio.ai](https://lmstudio.ai/) | `127.0.0.1:1234/v1` |
| `openrouter` | Remote | OpenAI | `OPENROUTER_API_KEY` | [openrouter.ai/keys](https://openrouter.ai/keys) | Enforces `:free` slug and numeric zero pricing |
| `groq` | Remote | OpenAI | `GROQ_API_KEY` | [console.groq.com](https://console.groq.com/keys) | Fast OpenAI-compatible inference |
| `cerebras` | Remote | OpenAI | `CEREBRAS_API_KEY` | [cloud.cerebras.ai](https://cloud.cerebras.ai/) | High-throughput OpenAI-compatible inference |
| `mistral` | Remote | OpenAI | `MISTRAL_API_KEY` | [console.mistral.ai](https://console.mistral.ai/api-keys) | Mistral free/experiment tier |
| `gemini` | Remote | Gemini | `GEMINI_API_KEY` | [aistudio.google.com](https://aistudio.google.com/apikey) | Translated to/from OpenAI and Anthropic formats |

## `fma.json` Configuration & Endpoints

Run `fma init` (or build one visually in the [Config Builder](https://aryanpatelx.github.io/free-model-aggregator/)) to generate `fma.json`:
- `models`: ordered array of `provider/model` IDs.
- `aliases`: named groups like `auto`, `fast`, `coding` (case-insensitive).
- `strategy`: `"order"` (default) or `"fastest"` (EWMA latency from `state.json`).
- `timeout`: request timeout in ms (`1000`–`300000`, default `30000`).
- `hedgeAfterMs`: speculative streaming fallback delay in ms (`0`–`300000`, default `0`/disabled).
- `failureThreshold`: consecutive retryable model failures before opening its circuit (positive integer, default `3`). Rate limits still cool down the entire provider immediately.
- `host` / `port`: bind address (default `127.0.0.1:4141`).
- `customProviders`: extra OpenAI-compatible endpoints (`llama.cpp`, `vLLM`, etc.) using `keyEnv` only — raw secret fields are rejected.

Flags: `--config <path>` (or `FMA_CONFIG_PATH`), `--host`, `--port`, `--models` (or `FMA_MODELS`), `--strategy order|fastest`, `--timeout <ms>`, `--hedge-after <ms>`, and `--token <secret>` (or `FMA_PROXY_TOKEN`). Binding to a non-loopback `--host` prints a warning unless `--token` is set.

Proxy endpoints:
- `GET /health` — host, models, provider flags (never secrets; `{ "ok": true }` when unauthenticated and `--token` is set).
- `GET /stats` — live request/failover counts, per-provider EWMA total latency (`ewma_ms`), first-token latency (`ttftMs`, `ttftSamples`), hedging counters, active cooldowns, and aggregate `circuits` counts (closed, open, halfOpen; provider and model keys, no prompts or secrets).

- `GET /v1/models` — configured model list (OpenAI or Anthropic shape).
- `POST /v1/chat/completions` — OpenAI chat completions (JSON or `stream: true` SSE).
- `POST /v1/messages` — Anthropic messages (JSON or `stream: true` SSE).
- `POST /v1/messages/count_tokens` — offline token estimator for Claude Code.

On cooldown expiry, one request probes the affected circuit; concurrent requests skip it. Successful probes reset it, while retryable probe failures reopen it with capped exponential backoff (60 seconds initial, 15 minutes max; a longer Retry-After still wins). Streaming recovery uses the same first-usable-chunk success boundary as failover. Circuit metadata survives a restart, but in-flight probe reservations are process-local. A cancelled speculative attempt releases its probe without treating cancellation as success or failure.

### Optional streaming hedging

`fma serve --hedge-after 5000` starts one speculative request to the next healthy
configured candidate if the primary has not emitted a complete, valid SSE event
within five seconds. A delay of `0` or at least the request timeout disables
speculation. The first valid event commits its stream; the other request is
aborted, and no fallback or hedge takes place after commitment. Requests with
tools, tool history, storage, background work, or multiple completions continue
using ordinary sequential failover.

This can send the same prompt to two configured providers and may consume both
providers' quotas before cancellation. It is off by default.

`/stats` adds `hedged` (speculative launches), `hedgeWins` (speculative
winners), and `hedgeAborts` (losers cancelled after a winner commits).
`failovers` counts ordinary sequential attempts. TTFT is an independent EWMA
of time from the winning upstream request's start to its first non-empty content,
reasoning, refusal, or tool-call delta; role-only and heartbeat events do not
count as tokens. Total response latency is measured through completion. Streams
without a recognized token do not contribute a TTFT sample.

### OpenCode config (`opencode.json`)

```json
{
  "provider": {
    "fma": {
      "npm": "@ai-sdk/openai-compatible",
      "options": { "baseURL": "http://127.0.0.1:4141/v1", "apiKey": "fma-local" },
      "models": { "auto": { "name": "FMA Auto Failover" } }
    }
  }
}
```

### One-Shot CLI & JavaScript API

```sh
fma --help
fma models ollama
fma models openrouter
fma models all
echo 'Explain the water cycle in two sentences.' | fma chat ollama/llama3.2
echo '{"messages":[{"role":"user","content":"Hello"}],"max_tokens":64}' | fma openai-to-anthropic example-model
```

```js
import { convertRequest } from 'free-model-aggregator';
import { catalog, createRouter } from 'free-model-aggregator/router';
import { discoverModels, providerStatus } from 'free-model-aggregator/adapters';
import { createStateStore } from 'free-model-aggregator/state';
import { runDoctor, formatDoctor } from 'free-model-aggregator/doctor';
import { createProxyRouter, createProxyServer } from 'free-model-aggregator/proxy';
import { loadConfig, validateConfig, buildInitConfig } from 'free-model-aggregator/config';
```

## Security & Privacy Model

- **Loopback-only default**: `fma serve` binds to `127.0.0.1` unless you explicitly pass `--host`.
- **Optional bearer auth**: `--token` / `FMA_PROXY_TOKEN` guards `/v1/*` and `/stats` with `crypto.timingSafeEqual`.
- **Zero secret echoing**: API keys and tokens are never printed in CLI output, `/health`, `/stats`, `fma doctor`, `state.json`, or error messages.
- **Hardened I/O**: `redirect: 'error'` on upstream requests, 4 MiB body cap (`413`), atomic `state.json` writes, prototype-pollution guards, raw-secret rejection in `fma.json`, and zero telemetry.
- **Offline workbench**: `docs/index.html` enforces `default-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'`.

## Contribute

[Follow the first contribution guide](CONTRIBUTING.md) or [browse starter issues](https://github.com/AryanPatelx/free-model-aggregator/issues?q=is%3Aissue%20is%3Aopen%20label%3A%22good%20first%20issue%22). Run checks locally with Node.js 24.13.0:

```sh
node --test
node build.mjs
node dist/cli.mjs --help
```

Edit source modules in the repo root and `lib/`; commit regenerated files in `dist/` and `docs/` with source changes.

## Contributor Credits

Thank you to everyone who has contributed fixes, tests, and documentation:

@airwaves913 · @AKSHAYKUMAR1505 · @amanpandey9096 · @Amritanshu355 · @AnkitPorwal04 · @Devesh-Yadav10 · @devoleve · @Ebencode-x · @Eljees · @EwertonLealBR · @hunkyukang · @IamWasee · @jinshanshan1237 · @k9ddo · @Mahdere2 · @MalcolmChen97 · @MancheelaNithinkumar · @memostudycode · @Navinkumar2001 · @ohi07 · @piyushkumarr16 · @prabhusatwika · @prascli · @sapeyasapeya-create · @Satyam810 · @semih-aydin · @senarais · @stefanraito · @syrah09 · @viftode4 · @xjfraga — plus `nightlab-agent` (automated)

If this project helps you, feel free to leave a star on GitHub.

## Maintenance & History

This MIT-licensed project started as an AI-assisted [make.fun entry](https://make.fun/bounty/free-model-aggregator-01) and continues with AI-assisted maintenance — patches are reviewed and tested with offline regression suites, and contributors are asked to disclose AI assistance in pull requests. The original contest harness in `main.ts` requires `MAKEFUN_PROMPT_FILE` and contest provider endpoints; the CLI, proxy, and browser workbench work independently.
