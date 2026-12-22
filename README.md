# Free Model Aggregator

Convert chat requests between OpenAI, Anthropic and Gemini formats offline. Compare models by context window, tool support and image input. For live text chat, choose Ollama or OpenRouter and specify fallback models in order.

**[Try the browser converter](https://aryanpatelx.github.io/free-model-aggregator/)** · [Release downloads](https://github.com/AryanPatelx/free-model-aggregator/releases) · [Open issues](https://github.com/AryanPatelx/free-model-aggregator/issues)

## Start with a local conversion

Use Node.js 24 or newer. No runtime dependencies or keys are needed for conversion. Install the release from GitHub with npm.

```sh
npm install -g https://github.com/AryanPatelx/free-model-aggregator/releases/download/v0.2.0/free-model-aggregator-0.2.0.tgz
echo '{"messages":[{"role":"user","content":"Hello"}],"max_tokens":64}' | fma openai-to-anthropic example-model
```

Other routes are `anthropic-to-openai` and `openai-to-gemini`. Supply a model name for each route. Gemini uses the model in its endpoint URL. Inspect the result before sending it. Unsupported fields can be omitted. Remote image URLs are rejected by the Gemini CLI. Gemini tool results use the preceding call's name by ID, falling back to the ID or `tool` when unmatched.

System and developer instructions are combined in input order for Anthropic and Gemini. Both need a conversation turn as well. The converter validates positive token limits and JSON tool arguments. Gemini seed and penalty support varies by model.

## Compare models and try text chat

```sh
fma models ollama
fma models openrouter
```

The first command reads your local Ollama catalog at 127.0.0.1:11434. The second reads the public OpenRouter catalog and lists explicit `:free` variants with zero listed input and output token prices. Check current limits, data policies and costs with the provider. A null capability means the catalog did not report it. Pass model IDs after the source to compare a subset.

```sh
echo 'Explain the water cycle in two sentences.' | fma chat ollama/llama3.2
```

For this example, run Ollama with llama3.2 installed. Use local models only if you want local processing. Ollama's configuration controls cloud access. For OpenRouter set `OPENROUTER_API_KEY` in your environment and choose an ID from the catalog. Keep credentials out of prompts and source control.

### Explicit failover

```sh
echo 'Suggest a project name.' | fma chat ollama/llama3.2 openrouter/OWNER/MODEL:free
```

Replace the placeholder with a listed ID. **Every selected fallback may receive the same prompt**, including after a timeout. Only add a remote fallback if you consent to sending that text off your machine. The first text answer without a provider error wins. A connection failure, timeout, HTTP 408, 429 or 5xx advances to the next eligible model. So does a successful response that breaks off or is not valid JSON, or that carries one of those codes as a provider error. Any other provider error stops the request. A 429 pauses that provider for Retry-After or 60 seconds by default. The cooldown lasts within a router instance. Authentication errors and content refusals stop the request. Chat supports plain text only.

### JavaScript

```js
import { convertRequest } from 'free-model-aggregator';
import { catalog, createRouter } from 'free-model-aggregator/router';

const input = { messages: [{ role: 'user', content: 'Hello' }] };
console.log(convertRequest('openai-to-gemini', 'example', input));
console.table(await catalog('openrouter'));
const chat = createRouter();
console.log(await chat(['ollama/llama3.2'], 'Name a moon of Mars.'));
```

## Contribute

[Follow the first contribution guide](CONTRIBUTING.md) or [browse starter issues](https://github.com/AryanPatelx/free-model-aggregator/issues?q=is%3Aissue%20is%3Aopen%20label%3A%22good%20first%20issue%22). Check open PRs for overlapping work. A sanitized failing example, a focused fix and a regression test are useful. Describe the behavior you verified and disclose AI assistance. Never include keys or private transcripts.

```sh
node --test
node build.mjs
node dist/cli.mjs --help
```

Edit source files in the root and lib. For reproducible builds, use Node 24.13.0 as in CI. The build regenerates dist and the conversion modules in docs using Node's experimental TypeScript stripping API. Commit regenerated files with source changes. Serve docs with a local HTTP server to test the demo. Offline tests use synthetic data.

## Project history

This MIT-licensed project started as an AI-assisted [make.fun entry](https://make.fun/bounty/free-model-aggregator-01). The original simulated server in main.ts requires the contest environment, including MAKEFUN_PROMPT_FILE and provider endpoints. The CLI and browser demo work independently.
