# Changelog

All notable changes to `free-model-aggregator` are documented here.

## [0.5.0] - 2026-12-27

### Added
- **Opt-in streaming hedging & separate TTFT EWMA (PR #120, `@xjfraga`)**: `hedgeAfterMs` launches a speculative backup stream when the primary stalls before emitting its first valid chunk, commits whichever arm yields first, aborts the loser cleanly, and tracks TTFT separately from total latency in `state.json` and `GET /stats`.
- **Half-open circuit breaker with per-provider probe recovery (PR #121, `@AKSHAYKUMAR1505`)**: optional `failureThreshold` trips open circuits with exponential backoff, isolates per-model failures while limiting recovery probes to one in-flight probe per provider, and persists circuit recovery safely across restarts.
- **Gemini structured output schema preservation (PR #108, `@nightlab-agent`)**: carries `response_format` JSON schemas through the Gemini wire converter or rejects unsupported schemas explicitly instead of silently dropping constraints.
- **Daily-updated live directory (`https://freemodelsapi.pages.dev/`) & public JSON API (`/data.json`)**: tracks 101 verified free AI offers across 71 providers (`57` trials/credits + `44` free APIs) with honest `Official` vs `Relay` trust labels, live expiry countdowns, search/sort controls, and light/dark responsive layouts.
- **Community standards**: added `SECURITY.md` and `CODE_OF_CONDUCT.md`.

## [0.4.0] - 2026-12-25

### Added
- **Config file & setup command (`fma.json`, `fma init`, `--config <path>`)**: supports `models`, `aliases`, `strategy`, `timeout`, `host`, `port`, and `customProviders` using `keyEnv` (raw secret fields are rejected); `fma init` writes a starter `fma.json` with ready-to-paste client snippets.
- **Latency-aware routing (`--strategy order|fastest`)**: `fastest` orders candidate models by EWMA latency persisted in `state.json`.
- **Proxy authentication (`--token <secret>` / `FMA_PROXY_TOKEN`)**: optional token protection for `fma serve`, plus a warning when binding to a non-loopback `--host`.
- **`POST /v1/messages/count_tokens`**: offline token estimator endpoint for Claude Code compatibility.
- **`GET /stats`**: live request counts, failover counts, EWMA latency, and active cooldowns with zero prompts or secrets.
- **Capability-aware & pre-first-chunk SSE failover**: accounts for `tools` / `vision` requirements and fails over to the next candidate if a streaming upstream errors before emitting its first chunk.
- **npm publish workflow (`.github/workflows/publish.yml`)**: publishes on `v*` tags and `workflow_dispatch` with OIDC provenance (`id-token: write`) and optional `NPM_TOKEN` secret fallback.

### Fixes
- **Mid-stream Gemini errors (PR #93, `@prascli`)**: report Gemini stream errors (including on the first stream event) instead of completing normally.
- **Gemini catalog pagination (PR #94, `@MancheelaNithinkumar`)**: follow pagination tokens when discovering Gemini models in `lib/providers.ts`.

### Changed
- Documentation updated for `v0.4.0` (`npx free-model-aggregator` and GitHub release `.tgz` fallback), new proxy/config features, and contributor credits (`@prascli`).

## v0.3.0 — 2026-12-24

### Added
- **Multi-provider adapter registry (`adapters.mjs`, export `./adapters`)** supporting 7 opt-in providers: Ollama (local), LM Studio (local), OpenRouter (strictly `:free` with numeric zero pricing), Groq, Cerebras, Mistral, and Gemini.
  - Excludes Ollama `:cloud` / `-cloud` models during discovery and validation.
  - Uses `redirect: 'error'` and rejects malformed catalogs without leaking credentials.
- **Persistent cooldown & EWMA latency cache (`state.mjs`, export `./state`)** stored locally under `FMA_STATE_PATH` or the OS cache directory (`XDG_CACHE_HOME` / `LOCALAPPDATA` / `~/.cache/free-model-aggregator/state.json`).
  - Atomic writes, corrupt JSON recovery, monotonic cooldown updates, expired cooldown pruning, and zero prompt or API-key storage.
- **Diagnostics helper & CLI (`doctor.mjs`, export `./doctor`, `fma doctor [source ...]`)** checking provider configuration, reachability, model counts, latency, and active cooldowns without printing secrets.
- **Streaming local proxy & failover router (`proxy.mjs`, export `./proxy`, `fma serve`)** exposing:
  - `GET /health` (no secrets)
  - `GET /v1/models` (OpenAI list shape, Anthropic list shape when `x-api-key` is present)
  - `POST /v1/chat/completions` (OpenAI wire, SSE streaming, tool calling, vision)
  - `POST /v1/messages` (Anthropic wire, SSE streaming, translated across OpenAI and Gemini upstreams)
  - Default loopback bind (`127.0.0.1:4141`), 4 MiB request body cap (`413` on overflow), `Retry-After` cooldown persistence, and clean `SIGINT`/`SIGTERM` shutdown.
- **`fma models <source|all> [model ...]`** extended to discover models across all 7 providers while preserving `ollama` and `openrouter` output.
- **Upgraded offline browser playground (`docs/`)** with three tabs: Request Converter & Round-Trip Diff (plus Copy as `curl`), SSE Stream Simulator, and Local Proxy Quickstart — keeping the strict `connect-src 'none'` Content-Security-Policy.
- **Community fixes included since v0.2.0**:
  - SSE CRLF normalization across split reads and UTF-8 boundaries, plus reader-cancel cleanup.
  - Tool-call safety: reject duplicate tool-call IDs, keep parallel streamed tool calls on distinct OpenAI indices, reject nested images inside Anthropic tool results, reject missing/unknown/duplicate tool results in `openai-to-anthropic`, preserve `tool_choice: "none"` and `disable_parallel_tool_use`, preserve provider-supplied Gemini functionCall IDs, finish Gemini function calls as `tool_calls`.
  - Gemini prompt-block preservation, positive `candidateCount` preservation, consistent usage totals (`total_tokens`) across JSON and streamed responses, case-insensitive inline image data URLs, and omitting non-finite sampling parameters.
  - Model & catalog hardening: validate/trim target model in `convertRequest`, accept numeric zero strings in OpenRouter pricing, exclude Ollama cloud models from local catalog, handle malformed catalog/capability metadata and normalize invalid context lengths to `null`.
  - Fallback hardening: preserve cooldown and fallback when body cleanup fails, and fall back when HTTP 200 answers break off or carry a retryable provider error.

### Changed
- `package.json` bumped to `0.3.0` with new exports `./adapters`, `./state`, `./doctor`, and `./proxy`.
- `build.mjs` copies `adapters.mjs`, `state.mjs`, `doctor.mjs`, and `proxy.mjs` into `dist/` alongside `router.mjs` and `cli.mjs`.

## v0.2.0 — 2026-12-21

### Added
- CI workflow testing pull requests and releases on Node.js 24.13.0.
- Community wire and converter fixes: Gemini `seed` and penalty controls, `developer` role mapping, stopping OpenAI SSE translation after `[DONE]`, preserving unknown catalog prices, validating legacy `max_tokens`, rejecting malformed tool arguments and system/developer-only requests, and preserving refusal text and stop reasons in Anthropic responses.

## v0.1.0 — 2026-12-21

### Added
- Initial release with offline chat request conversion (`openai-to-anthropic`, `openai-to-gemini`, `anthropic-to-openai`), browser converter demo (`docs/`), local/free model catalogs (`ollama`, `openrouter`), and explicit opt-in text chat failover (`fma chat`).
