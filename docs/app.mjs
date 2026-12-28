import { convertRequest } from './convert.mjs';
import {
  anthropicToOpenAI,
  openAIToAnthropicRequest,
  anthropicSSEToOpenAI,
  geminiSSEToOpenAI,
} from './wire.mjs';
import { FREE_MODELS, FREE_MODELS_UPDATED, REGISTRY_PROVIDERS, FREE_OFFERS } from './free-models.mjs?v=20261228-28';

const $ = (id) => document.getElementById(id);
let currentBookPage = 'trials';

// Keep all original converter IDs intact
const [route, model, input, output, copy, status, target, sample, clear] =
  'route model input output copy status target sample clear'.split(' ').map($);

const copyCurlBtn = $('copy-curl');
const sampleToolsBtn = $('sample-tools');
const diffToggle = $('diff-toggle');
const diffPanel = $('diff-panel');
const diffSubtitle = $('diff-subtitle');
const diffSummary = $('diff-summary');
const diffNote = $('diff-note');
const diffTableWrap = $('diff-table-wrap');
const diffBody = $('diff-body');

// Tabs (strictly scoped to workbench .tablist so book-switcher Free Trials/Free API never collides)
const tabs = [...document.querySelectorAll('.tablist [role="tab"]')];
const panels = [...document.querySelectorAll('main > [role="tabpanel"]')];

function setHash(hash) {
  if (location.hash !== hash) history.replaceState(null, '', hash);
}

function activateTab(tab, moveFocus = false, updateHash = true) {
  for (const t of tabs) {
    const selected = t === tab;
    t.setAttribute('aria-selected', String(selected));
    t.tabIndex = selected ? 0 : -1;
    const panel = panels.find((p) => p.id === t.getAttribute('aria-controls'));
    if (panel) panel.hidden = !selected;
  }
  if (moveFocus) tab.focus();
  if (updateHash) {
    const panelId = tab.getAttribute('aria-controls');
    setHash(`#${panelId}`);
  }
}

for (const tab of tabs) {
  tab.addEventListener('click', () => activateTab(tab));
  tab.addEventListener('keydown', (event) => {
    const idx = tabs.indexOf(tab);
    let next = -1;
    if (event.key === 'ArrowRight') next = (idx + 1) % tabs.length;
    else if (event.key === 'ArrowLeft') next = (idx - 1 + tabs.length) % tabs.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = tabs.length - 1;
    if (next !== -1) {
      event.preventDefault();
      activateTab(tabs[next], true);
    }
  });
}

// Helpers
async function copyText(text, fallbackEl, statusEl, okMessage) {
  try {
    await navigator.clipboard.writeText(text);
    statusEl.className = 'status';
    statusEl.textContent = okMessage;
    return true;
  } catch {
    if (fallbackEl && typeof fallbackEl.select === 'function') fallbackEl.select();
    statusEl.className = 'status';
    statusEl.textContent = 'Press Ctrl+C or ⌘C to copy the selected text.';
    return false;
  }
}

function stableStringify(value) {
  if (value === undefined) return '-';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

function formatCell(value) {
  if (value === undefined) return '-';
  const raw = JSON.stringify(value, null, 2);
  return raw.length > 260 ? `${raw.slice(0, 257)}…` : raw;
}

function shellQuote(str) {
  return `'${String(str).replace(/'/g, "'\\''")}'`;
}

function makeBadge(label, variant) {
  const span = document.createElement('span');
  span.className = `badge badge-${variant}`;
  span.textContent = label;
  return span;
}

// Tab 1: Round-trip diff
function computeRoundTrip(parsed, currentRoute, targetModel) {
  if (currentRoute === 'openai-to-anthropic') {
    const mid = openAIToAnthropicRequest(parsed, targetModel);
    return {
      label: 'OpenAI → Anthropic → OpenAI',
      roundTrip: anthropicToOpenAI(mid, targetModel),
    };
  }
  if (currentRoute === 'anthropic-to-openai') {
    const mid = anthropicToOpenAI(parsed, targetModel);
    return {
      label: 'Anthropic → OpenAI → Anthropic',
      roundTrip: openAIToAnthropicRequest(mid, targetModel),
    };
  }
  return null;
}

function renderDiff(parsed) {
  diffBody.textContent = '';
  diffSummary.textContent = '';

  const currentRoute = route.value;
  if (currentRoute === 'openai-to-gemini') {
    diffSubtitle.textContent = 'OpenAI → Gemini';
    diffNote.hidden = false;
    diffNote.textContent =
      'Round-trip diff is available for OpenAI ↔ Anthropic routes. No reverse Gemini request converter is exported from wire.mjs yet.';
    diffTableWrap.hidden = true;
    return;
  }

  diffSubtitle.textContent =
    currentRoute === 'openai-to-anthropic'
      ? 'OpenAI → Anthropic → OpenAI'
      : 'Anthropic → OpenAI → Anthropic';

  if (!parsed) {
    diffNote.hidden = false;
    diffNote.textContent = 'Provide a valid JSON request above to inspect round-trip field changes.';
    diffTableWrap.hidden = true;
    return;
  }

  const targetModel = model.value.trim() || 'example-model';
  const result = computeRoundTrip(parsed, currentRoute, targetModel);
  if (!result) return;

  diffNote.hidden = true;
  diffTableWrap.hidden = false;

  const keys = [...new Set([...Object.keys(parsed), ...Object.keys(result.roundTrip)])];
  const counts = { preserved: 0, changed: 0, dropped: 0, added: 0 };

  for (const key of keys) {
    const hasIn = Object.hasOwn(parsed, key);
    const hasOut = Object.hasOwn(result.roundTrip, key);
    let fieldStatus = 'preserved';
    if (hasIn && !hasOut) fieldStatus = 'dropped';
    else if (!hasIn && hasOut) fieldStatus = 'added';
    else if (stableStringify(parsed[key]) !== stableStringify(result.roundTrip[key])) {
      fieldStatus = 'changed';
    }
    counts[fieldStatus] += 1;

    const tr = document.createElement('tr');
    const tdKey = document.createElement('td');
    tdKey.className = 'diff-key';
    tdKey.textContent = key;

    const tdIn = document.createElement('td');
    tdIn.className = 'diff-val';
    tdIn.textContent = hasIn ? formatCell(parsed[key]) : '-';

    const tdOut = document.createElement('td');
    tdOut.className = 'diff-val';
    tdOut.textContent = hasOut ? formatCell(result.roundTrip[key]) : '-';

    const tdStatus = document.createElement('td');
    tdStatus.append(makeBadge(fieldStatus, fieldStatus));

    tr.append(tdKey, tdIn, tdOut, tdStatus);
    diffBody.append(tr);
  }

  for (const kind of ['preserved', 'changed', 'dropped', 'added']) {
    if (counts[kind] > 0 || kind !== 'added') {
      diffSummary.append(makeBadge(`${counts[kind]} ${kind}`, kind));
    }
  }
}

let lastParsed = null;

function render() {
  output.value = '';
  status.className = 'status';
  lastParsed = null;

  const gemini = route.value === 'openai-to-gemini';
  target.hidden = gemini;

  try {
    if (!input.value.trim()) throw Error('Paste a JSON request or load an example.');
    const parsed = JSON.parse(input.value);
    const result = convertRequest(route.value, gemini ? 'gemini' : model.value, parsed);
    lastParsed = parsed;
    output.value = JSON.stringify(result, null, 2);
    status.textContent = gemini
      ? 'Converted locally. Gemini specifies the model in the endpoint URL.'
      : 'Converted locally. Check the fields before use.';
  } catch (e) {
    status.className = 'status bad';
    status.textContent =
      e instanceof SyntaxError ? 'Invalid JSON. Check quotes and commas.' : e.message;
  }

  copy.disabled = !output.value;
  copyCurlBtn.disabled = !lastParsed;
  renderDiff(lastParsed);
}

function example() {
  const system = 'Write short, plain answers.';
  const messages = [{ role: 'user', content: 'Why do leaves change color?' }];
  const data =
    route.value === 'anthropic-to-openai'
      ? { system, messages }
      : { messages: [{ role: 'system', content: system }, ...messages] };
  input.value = JSON.stringify({ ...data, max_tokens: 160, temperature: 0.3 }, null, 2);
  render();
}

function toolExample() {
  if (route.value === 'anthropic-to-openai') {
    input.value = JSON.stringify(
      {
        system: 'Use the weather tool when asked about weather.',
        messages: [
          { role: 'user', content: 'Weather in Tokyo?' },
          {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 'call_1',
                name: 'get_weather',
                input: { city: 'Tokyo' },
              },
            ],
          },
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'call_1',
                content: '22C, clear',
              },
            ],
          },
        ],
        tools: [
          {
            name: 'get_weather',
            description: 'Return current weather for a city.',
            input_schema: {
              type: 'object',
              properties: { city: { type: 'string' } },
              required: ['city'],
            },
          },
        ],
        tool_choice: { type: 'auto', disable_parallel_tool_use: true },
        max_tokens: 256,
        temperature: 0.2,
      },
      null,
      2,
    );
  } else {
    input.value = JSON.stringify(
      {
        messages: [
          { role: 'system', content: 'Use the weather tool when asked about weather.' },
          { role: 'user', content: 'Weather in Tokyo?' },
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'call_1',
                type: 'function',
                function: { name: 'get_weather', arguments: '{"city":"Tokyo"}' },
              },
            ],
          },
          { role: 'tool', tool_call_id: 'call_1', content: '22C, clear' },
        ],
        tools: [
          {
            type: 'function',
            function: {
              name: 'get_weather',
              description: 'Return current weather for a city.',
              parameters: {
                type: 'object',
                properties: { city: { type: 'string' } },
                required: ['city'],
              },
            },
          },
        ],
        tool_choice: 'auto',
        parallel_tool_calls: false,
        max_tokens: 256,
        temperature: 0.2,
        seed: 42,
      },
      null,
      2,
    );
  }
  render();
}

let previous = route.value;
route.onchange = () => {
  if (previous.startsWith('anthropic') !== route.value.startsWith('anthropic')) {
    status.className = 'status bad';
    status.textContent = 'Input format changed. Load an example or edit the request.';
    output.value = '';
    lastParsed = null;
    copy.disabled = true;
    copyCurlBtn.disabled = true;
    target.hidden = route.value === 'openai-to-gemini';
    renderDiff(null);
  } else {
    render();
  }
  previous = route.value;
};

input.oninput = model.oninput = render;
sample.onclick = example;
sampleToolsBtn.onclick = toolExample;
clear.onclick = () => {
  input.value = '';
  render();
  input.focus();
};

copy.onclick = () => copyText(output.value, output, status, 'Copied JSON.');

copyCurlBtn.onclick = () => {
  if (!lastParsed) return;
  const endpoint = route.value.startsWith('anthropic')
    ? 'http://127.0.0.1:4141/v1/messages'
    : 'http://127.0.0.1:4141/v1/chat/completions';
  const cmd = [
    `curl ${endpoint}`,
    '  -H "Content-Type: application/json"',
    `  -d ${shellQuote(JSON.stringify(lastParsed))}`,
  ].join(' \\\n');
  copyText(cmd, output, status, `Copied curl command for ${endpoint}.`);
};

diffToggle.onclick = () => {
  const expanded = diffToggle.getAttribute('aria-expanded') === 'true';
  diffToggle.setAttribute('aria-expanded', String(!expanded));
  diffPanel.hidden = expanded;
};

example();

// Tab 2: SSE Stream Simulator
const sseFormat = $('sse-format');
const sseModel = $('sse-model');
const sseSampleText = $('sse-sample-text');
const sseSampleTool = $('sse-sample-tool');
const sseRun = $('sse-run');
const sseInput = $('sse-input');
const sseClear = $('sse-clear');
const sseCopy = $('sse-copy');
const sseSummary = $('sse-summary');
const sseCards = $('sse-cards');
const sseOutput = $('sse-output');
const sseStatus = $('sse-status');

const SSE_SAMPLES = {
  anthropic: {
    text: [
      'event: message_start',
      'data: {"type":"message_start","message":{"id":"msg_demo","usage":{"input_tokens":18,"output_tokens":0}}}',
      '',
      'event: content_block_start',
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Leaves turn "}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"gold and red as chlorophyll fades."}}',
      '',
      'event: content_block_stop',
      'data: {"type":"content_block_stop","index":0}',
      '',
      'event: message_delta',
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":12}}',
      '',
      'event: message_stop',
      'data: {"type":"message_stop"}',
    ].join('\n'),
    tool: [
      'event: message_start',
      'data: {"type":"message_start","message":{"id":"msg_tool","usage":{"input_tokens":42,"output_tokens":0}}}',
      '',
      'event: content_block_start',
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_01","name":"get_weather","input":{}}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"city\\":\\""}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"Tokyo\\"}"}}',
      '',
      'event: content_block_stop',
      'data: {"type":"content_block_stop","index":0}',
      '',
      'event: message_delta',
      'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":19}}',
      '',
      'event: message_stop',
      'data: {"type":"message_stop"}',
    ].join('\n'),
  },
  gemini: {
    text: [
      'data: {"candidates":[{"index":0,"content":{"role":"model","parts":[{"text":"Leaves turn "}]}}]}',
      '',
      'data: {"candidates":[{"index":0,"content":{"role":"model","parts":[{"text":"gold and red as chlorophyll fades."}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":18,"candidatesTokenCount":12,"totalTokenCount":30}}',
    ].join('\n'),
    tool: [
      'data: {"candidates":[{"index":0,"content":{"role":"model","parts":[{"functionCall":{"id":"call_tokyo","name":"get_weather","args":{"city":"Tokyo"}}}]}}]}',
      '',
      'data: {"candidates":[{"index":0,"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":42,"candidatesTokenCount":15,"totalTokenCount":57}}',
    ].join('\n'),
  },
};

function makeSSEStream(raw) {
  const normalized = raw.replace(/\r\n?/g, '\n');
  const payload = normalized.trim()
    ? normalized.endsWith('\n\n')
      ? normalized
      : `${normalized.replace(/\n*$/, '')}\n\n`
    : '';
  return new ReadableStream({
    start(controller) {
      if (payload) controller.enqueue(new TextEncoder().encode(payload));
      controller.close();
    },
  });
}

function renderChunkCard(frameText, index) {
  const line = frameText
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.startsWith('data:'));
  if (!line) return null;

  const dataStr = line.slice(5).trim();
  const card = document.createElement('div');
  card.className = 'chunk-card';

  const head = document.createElement('div');
  head.className = 'chunk-head';
  const idxEl = document.createElement('span');
  idxEl.className = 'chunk-index';
  idxEl.textContent = `#${index}`;
  head.append(idxEl);

  if (dataStr === '[DONE]') {
    head.append(makeBadge('[DONE]', 'done'));
    card.append(head);
    return { card, finish: null, usage: null, done: true };
  }

  let chunk;
  try {
    chunk = JSON.parse(dataStr);
  } catch {
    head.append(makeBadge('unparsed', 'dropped'));
    const body = document.createElement('div');
    body.className = 'chunk-body';
    body.textContent = dataStr;
    card.append(head, body);
    return { card, finish: null, usage: null, done: false };
  }

  const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : null;
  const delta = choice?.delta ?? {};
  const bodyLines = [];

  if (delta.role) {
    head.append(makeBadge(`role: ${delta.role}`, 'role'));
  }
  if (typeof delta.content === 'string' && delta.content !== '') {
    head.append(makeBadge('text', 'text'));
    bodyLines.push(delta.content);
  }
  if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
    head.append(makeBadge('tool_call', 'tool_call'));
    for (const tc of delta.tool_calls) {
      const fn = tc.function ?? {};
      const label = [
        `idx=${tc.index ?? 0}`,
        tc.id ? `id=${tc.id}` : '',
        fn.name ? `name=${fn.name}` : '',
      ]
        .filter(Boolean)
        .join(' ');
      const args = typeof fn.arguments === 'string' ? fn.arguments : '';
      bodyLines.push(args ? `${label}\nargs: ${args}` : label);
    }
  }
  if (choice?.finish_reason) {
    head.append(makeBadge(`finish: ${choice.finish_reason}`, 'finish'));
  }
  if (chunk.usage) {
    const u = chunk.usage;
    head.append(makeBadge('usage', 'usage'));
    bodyLines.push(
      `prompt=${u.prompt_tokens ?? 0} completion=${u.completion_tokens ?? 0} total=${u.total_tokens ?? 0}`,
    );
  }

  card.append(head);
  if (bodyLines.length > 0) {
    const body = document.createElement('div');
    body.className = 'chunk-body';
    body.textContent = bodyLines.join('\n');
    card.append(body);
  }

  return {
    card,
    finish: choice?.finish_reason ?? null,
    usage: chunk.usage ?? null,
    done: false,
  };
}

let simSeq = 0;

async function simulateSSE() {
  const runId = ++simSeq;
  sseCards.textContent = '';
  sseOutput.value = '';
  sseSummary.textContent = '';
  sseStatus.className = 'status';

  const raw = sseInput.value;
  if (!raw.trim()) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = 'Paste raw SSE frames on the left or load a synthetic sample.';
    sseCards.append(empty);
    sseCopy.disabled = true;
    sseStatus.textContent = 'Waiting for SSE input.';
    return;
  }

  const fmt = sseFormat.value;
  const modelName = sseModel.value.trim() || 'example-model';
  const converter = fmt === 'gemini' ? geminiSSEToOpenAI : anthropicSSEToOpenAI;

  try {
    let combined = '';
    for await (const chunk of converter(makeSSEStream(raw), modelName)) {
      if (runId !== simSeq) return;
      combined += chunk;
    }

    sseOutput.value = combined;
    sseCopy.disabled = !combined;

    const frames = combined.split('\n\n').filter((f) => f.trim());
    let chunkCount = 0;
    let finishReason = null;
    let lastUsage = null;
    let hasDone = false;

    for (const frame of frames) {
      const parsed = renderChunkCard(frame, chunkCount + 1);
      if (!parsed) continue;
      chunkCount += 1;
      if (parsed.finish) finishReason = parsed.finish;
      if (parsed.usage) lastUsage = parsed.usage;
      if (parsed.done) hasDone = true;
      sseCards.append(parsed.card);
    }

    if (chunkCount === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = 'No OpenAI SSE chunks emitted. Check frame formatting (blank line between events and JSON after data:).';
      sseCards.append(empty);
      sseStatus.className = 'status bad';
      sseStatus.textContent = 'No valid upstream SSE events found.';
      return;
    }

    const parts = [`${chunkCount} frame${chunkCount === 1 ? '' : 's'}`];
    if (finishReason) parts.push(`finish: ${finishReason}`);
    if (lastUsage) {
      parts.push(
        `tokens: ${lastUsage.prompt_tokens ?? 0} in / ${lastUsage.completion_tokens ?? 0} out (${lastUsage.total_tokens ?? 0} total)`,
      );
    }
    if (hasDone) parts.push('[DONE]');
    sseSummary.textContent = parts.join(' · ');
    sseStatus.textContent = `Simulated locally using ${fmt === 'gemini' ? 'geminiSSEToOpenAI' : 'anthropicSSEToOpenAI'}.`;
  } catch (e) {
    if (runId !== simSeq) return;
    sseStatus.className = 'status bad';
    sseStatus.textContent = e?.message || 'Failed to simulate SSE stream.';
  }
}

function loadSSESample(kind) {
  sseInput.value = SSE_SAMPLES[sseFormat.value][kind];
  simulateSSE();
}

sseFormat.onchange = () => loadSSESample('text');
sseSampleText.onclick = () => loadSSESample('text');
sseSampleTool.onclick = () => loadSSESample('tool');
sseRun.onclick = simulateSSE;
sseInput.oninput = simulateSSE;
sseModel.oninput = simulateSSE;
sseClear.onclick = () => {
  sseInput.value = '';
  simulateSSE();
  sseInput.focus();
};
sseCopy.onclick = () => copyText(sseOutput.value, sseOutput, sseStatus, 'Copied OpenAI SSE output.');

loadSSESample('text');

// Tab 3: Quickstart snippet copy buttons
const qsStatus = $('qs-status');
for (const btn of document.querySelectorAll('[data-copy-target]')) {
  btn.addEventListener('click', async () => {
    const codeEl = $(btn.getAttribute('data-copy-target'));
    if (!codeEl) return;
    const copied = await copyText(codeEl.textContent, null, qsStatus, 'Copied snippet.');
    if (copied) {
      const prev = btn.textContent;
      btn.textContent = 'Copied';
      setTimeout(() => {
        btn.textContent = prev;
      }, 1400);
    }
  });
}

// Tab: Free Models Catalog + Interactive fma.json Config Builder (strictly offline)
const CURATED_MODELS = [
  { id: 'freepi/deepseek-v4.1-flash', provider: 'freepi', name: 'FreePi: DeepSeek V4.1 Flash (live-verified)', context: 1000000, tools: true, vision: false },
  { id: 'freepi/glm-5.3', provider: 'freepi', name: 'FreePi: GLM 5.3 (reported unlimited)', context: 1048576, tools: true, vision: false },
  { id: 'nvidia/moonshotai/kimi-k3.1-pro', provider: 'nvidia', name: 'NVIDIA NIM: Kimi K3.1 Pro (free credits)', context: 131072, tools: true, vision: false },
  { id: 'nvidia/nvidia/nemotron-3-ultra-550b-a55b', provider: 'nvidia', name: 'NVIDIA NIM: Nemotron 3 Ultra 550B', context: 131072, tools: true, vision: false },
  { id: 'cloudflare-workers-ai/@cf/meta/llama-3.3-70b-instruct-fp8-fast', provider: 'cloudflare-workers-ai', name: 'Cloudflare Workers AI: Llama 3.3 70B', context: 131072, tools: true, vision: false },
  { id: 'ollama/qwen2.5-coder:7b', provider: 'ollama', name: 'Ollama: Qwen 2.5 Coder 7B (local)', context: 32768, tools: true, vision: false },
  { id: 'ollama/llama3.2', provider: 'ollama', name: 'Ollama: Llama 3.2 (local)', context: 131072, tools: true, vision: false },
  { id: 'lmstudio/local-model', provider: 'lmstudio', name: 'LM Studio: Loaded local model', context: null, tools: null, vision: null },
  { id: 'groq/llama-3.3-70b-versatile', provider: 'groq', name: 'Groq: Llama 3.3 70B Versatile', context: 131072, tools: true, vision: false },
  { id: 'cerebras/llama-3.3-70b', provider: 'cerebras', name: 'Cerebras: Llama 3.3 70B ($5 trial)', context: 131072, tools: true, vision: false },
  { id: 'gemini/gemini-2.5-flash', provider: 'gemini', name: 'Gemini: 2.5 Flash', context: 1048576, tools: true, vision: true },
];

function modelRank(m) {
  const s = `${m.id} ${m.name}`.toLowerCase();
  if (/deepseek-v4\.1-flash|deepseek.*flash/.test(s)) return 100;
  if (/deepseek/.test(s)) return 98;
  if (/glm-5\.3/.test(s) && m.provider === 'freepi') return 96;
  if (/glm-5\.3/.test(s)) return 94;
  if (/glm-latest/.test(s)) return 92;
  if (/kimi-k3\.1-pro|kimi/.test(s)) return 90;
  if (/gemini-2\.5-flash/.test(s)) return 88;
  if (/gemma-4-31b/.test(s)) return 84;
  if (/gemma-4-26b/.test(s)) return 82;
  if (/llama-3\.3-70b/.test(s)) return 80;
  if (/gpt-4o-mini/.test(s)) return 76;
  if (/mistral-small/.test(s)) return 72;
  if (/intellect-4/.test(s)) return 68;
  if (/qwen2\.5-coder/.test(s)) return 64;
  if (/llama3\.2/.test(s)) return 55;
  if (/lmstudio/.test(s)) return 50;
  return 10;
}

const isLowPriorityModel = (m) => /nemotron|particle-ai|lfm-3-1\.7b|flint|scaledown/i.test(`${m.id} ${m.name}`);

const ALL_CATALOG = [...FREE_MODELS, ...CURATED_MODELS].sort((a, b) => modelRank(b) - modelRank(a) || (b.context ?? 0) - (a.context ?? 0));
const DEFAULT_CFG_MODELS = [
  'ollama/qwen2.5-coder:7b',
  ...(FREE_MODELS.slice(0, 2).map((m) => m.id)),
  'groq/llama-3.3-70b-versatile',
  'gemini/gemini-2.5-flash',
];

const fmMeta = $('fm-meta');
const fmSearch = $('fm-search');
const fmProvider = $('fm-provider');
const fmTools = $('fm-tools');
const fmVision = $('fm-vision');
const fmViewTable = $('fm-view-table');
const fmViewCards = $('fm-view-cards');
const fmTableWrap = $('fm-table-wrap');
const fmTbody = $('fm-tbody');
const fmStatus = $('fm-status');
const fmGrid = $('fm-grid');
let fmViewMode = 'table';

const statOffers = $('stat-offers');
const statModels = $('stat-models');
const statProviders = $('stat-providers');
const statNoCard = $('stat-nocard');

const cfgStrategy = $('cfg-strategy');
const cfgPort = $('cfg-port');
const cfgProviders = $('cfg-providers');
const cfgModels = $('cfg-models');
const cfgOutput = $('cfg-output');
const cfgCmd = $('cfg-cmd');
const cfgStatus = $('cfg-status');
const cfgCopy = $('cfg-copy');
const cfgCopyCmd = $('cfg-copy-cmd');
const cfgDownload = $('cfg-download');
const cfgReset = $('cfg-reset');

const offersGrid = $('offers-grid');
const endpointsGrid = $('endpoints-grid');
const providersBody = $('providers-body');

function offerStampText(o) {
  const raw = String(o.badge || o.credit || 'FREE').trim();
  const map = {
    '1 MO': '1 MONTH',
    '6 MO': '6 MONTHS',
    '$30/MO': '$30 / MONTH',
    '$5/MO': '$5 / MONTH',
    '$3/MO': '$3 / MONTH',
    '50 RPD': '50 REQ / DAY',
    '100 RPD': '100 REQ / DAY',
    '200 RPD': '200 REQ / DAY',
    '100/DAY': '100 REQ / DAY',
    '20/DAY': '20 REQ / DAY',
    '2K/DAY': '2K REQ / DAY',
    '1K/MO': '1K REQ / MO',
    '300K/MO': '300K / MONTH',
    '10K NEURONS': '10K NEURONS / DAY',
    '200M TOK': '200M TOKENS',
    '50B TOK': '50B TOKENS',
    '17M TOK': '17M TOKENS',
    '1M TOK': '1M TOKENS',
    '1M CR': '1M CREDITS',
    '500K/MODEL': '500K / MODEL',
    '$400/30D': '$400 / 30 DAYS',
    'INR100': '₹100',
    'EUR20': '€20',
    'CNY80': '¥80',
  };
  if (map[raw]) return map[raw];
  return raw;
}

let offerCardSeq = 0;

function expiryBadgeText(o) {
  if (!o.expires || !/^\d{4}-\d{2}-\d{2}$/.test(o.expires)) return null;
  const now = new Date();
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const end = Date.parse(`${o.expires}T00:00:00Z`);
  if (!Number.isFinite(end)) return null;
  const ms = end + 86400000 - Date.now();
  if (ms < 0) return null;
  const days = Math.ceil((end - today) / 86400000);
  const label = new Date(end).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  if (days <= 0) return `Ends ${label} · last day`;
  return `Ends ${label} · ${days} day${days === 1 ? '' : 's'} left`;
}

function claimSteps(o) {
  const steps = [];
  steps.push(o.relay
    ? 'Open the relay site with the button below. This is a community reseller, not the model provider.'
    : 'Open the official offer page with the button below.');
  steps.push(o.cardRequired
    ? 'Sign up. A payment card is required to verify or unlock this offer.'
    : 'Sign up. No credit card is needed for this offer.');
  if (o.category === 'endpoint') {
    steps.push('Create an API key in the provider dashboard.');
    steps.push('Copy the API key and base URL into your app or fma.json. Never commit the key.');
  } else if (o.category === 'oss-grant') {
    steps.push('Apply with your open source project details and wait for approval.');
  } else {
    steps.push('Claim or activate the credit or trial on your account.');
  }
  if (o.relay) steps.push('Do not send sensitive code, private prompts, or other API keys through this relay.');
  const expiryText = expiryBadgeText(o);
  if (expiryText) steps.push(`Watch the expiry: this offer ends ${o.expires} (${expiryText.toLowerCase()}).`);
  else if (o.duration && o.duration !== o.verified) steps.push(`Watch the duration or reset cycle: ${o.duration}.`);
  return steps;
}

const ICON_HUES = [262, 222, 190, 160, 24, 340, 200, 280];
function buildOfferIcon(o) {
  const tile = document.createElement('span');
  tile.className = 'offer-icon';
  tile.setAttribute('aria-hidden', 'true');
  let hash = 0;
  for (const ch of o.provider) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  tile.style.background = `linear-gradient(140deg, hsl(${ICON_HUES[hash % ICON_HUES.length]} 72% 52%), hsl(${(ICON_HUES[hash % ICON_HUES.length] + 42) % 360} 72% 42%))`;
  tile.textContent = (o.provider.replace(/[^A-Za-z0-9]/g, '')[0] || 'F').toUpperCase();
  try {
    const host = new URL(o.url).hostname;
    const img = document.createElement('img');
    img.alt = '';
    img.loading = 'lazy';
    img.referrerPolicy = 'no-referrer';
    img.src = `https://www.google.com/s2/favicons?domain=${encodeURIComponent(host)}&sz=128`;
    img.addEventListener('load', () => {
      if (img.naturalWidth > 8) { tile.textContent = ''; tile.style.background = '#f4f4f8'; tile.append(img); }
    });
    img.addEventListener('error', () => {
      const fb = document.createElement('img');
      fb.alt = ''; fb.loading = 'lazy'; fb.referrerPolicy = 'no-referrer';
      fb.src = `https://icons.duckduckgo.com/ip3/${encodeURIComponent(host)}.ico`;
      fb.addEventListener('load', () => { if (fb.naturalWidth > 8) { tile.textContent = ''; tile.style.background = '#f4f4f8'; tile.append(fb); } });
    });
  } catch { /* letter tile fallback */ }
  return tile;
}

function buildOfferCard(o) {
  const row = document.createElement('article');
  row.className = 'linear-row offer-card';

  const top = document.createElement('div');
  top.className = 'row-main-grid';

  const dot = buildOfferIcon(o);

  const body = document.createElement('div');
  body.className = 'row-body';

  const topLine = document.createElement('div');
  topLine.className = 'row-title-line';

  const h = document.createElement('h3');
  h.textContent = o.provider;
  topLine.append(h);

  if (o.duration && o.duration !== o.verified) {
    const dur = document.createElement('span');
    dur.className = 'row-meta-inline';
    dur.textContent = o.duration;
    topLine.append(dur);
  }

  const p = document.createElement('p');
  p.className = 'row-summary';
  p.textContent = o.summary;
  body.append(topLine, p);

  const right = document.createElement('div');
  right.className = 'row-right';

  const expiryText = expiryBadgeText(o);
  if (expiryText) {
    const expiryBadge = document.createElement('span');
    expiryBadge.className = 'row-pill pill-expiry';
    expiryBadge.textContent = expiryText;
    expiryBadge.title = `Offer ends ${o.expires}`;
    expiryBadge.dataset.expires = o.expires;
    right.append(expiryBadge);
  }

  if (o.relay) {
    const relayBadge = document.createElement('span');
    relayBadge.className = 'row-pill pill-relay';
    relayBadge.textContent = '⚠ Relay';
    relayBadge.title = 'Community reseller relay - do not send sensitive code, API keys, or private prompts';
    right.append(relayBadge);
  }

  if (typeof o.cardRequired === 'boolean') {
    const cardBadge = document.createElement('span');
    cardBadge.className = o.cardRequired ? 'row-pill pill-card' : 'row-pill pill-nocard';
    cardBadge.textContent = o.cardRequired ? 'Card' : 'No card';
    right.append(cardBadge);
  }

  const priceBlock = document.createElement('span');
  priceBlock.className = 'price-block';
  const stamp = document.createElement('span');
  stamp.className = 'offer-stamp';
  stamp.textContent = offerStampText(o);
  const zero = document.createElement('span');
  zero.className = 'price-zero';
  zero.textContent = '$0 to claim';
  priceBlock.append(stamp, zero);
  right.append(priceBlock);

  const a = document.createElement('a');
  a.href = o.url;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  a.className = 'get-btn';
  a.textContent = 'Get';
  a.setAttribute('aria-label', `Get ${o.provider} free offer`);
  a.addEventListener('click', (e) => e.stopPropagation());
  right.append(a);

  const chev = document.createElement('button');
  chev.type = 'button';
  chev.className = 'row-chev row-toggle';
  chev.setAttribute('aria-expanded', 'false');
  chev.setAttribute('aria-label', `Show details for ${o.provider}`);
  chev.textContent = '▾';
  right.append(chev);

  top.append(dot, body, right);

  const details = document.createElement('div');
  details.className = 'row-details';
  details.id = `offer-details-${++offerCardSeq}`;
  details.hidden = true;
  chev.setAttribute('aria-controls', details.id);

  const fullText = document.createElement('p');
  fullText.className = 'row-details-text';
  fullText.textContent = o.summary;

  const metaGrid = document.createElement('div');
  metaGrid.className = 'row-details-meta';

  const mkItem = (label, val) => {
    const d = document.createElement('div');
    const k = document.createElement('span');
    k.className = 'detail-k';
    k.textContent = label;
    const v = document.createElement('strong');
    v.className = 'detail-v';
    v.textContent = val;
    d.append(k, v);
    return d;
  };

  metaGrid.append(
    mkItem('What you get', o.credit || o.badge || 'Free tier'),
    mkItem('Card required?', o.cardRequired ? 'Yes (to verify / unlock)' : 'No credit card needed'),
    mkItem('Duration / Reset', o.duration && o.duration !== o.verified ? o.duration : 'Check official page'),
    mkItem('Last verified', o.verified || FREE_MODELS_UPDATED)
  );

  const dActions = document.createElement('div');
  dActions.className = 'row-details-actions';
  const openBtn = document.createElement('a');
  openBtn.href = o.url;
  openBtn.target = '_blank';
  openBtn.rel = 'noopener noreferrer';
  openBtn.className = 'btn-sm btn-primary';
  openBtn.textContent = o.relay
    ? 'Open relay site ↗'
    : o.category === 'endpoint' ? 'Open provider & get key ↗' : 'Open official offer ↗';
  openBtn.addEventListener('click', (e) => e.stopPropagation());
  dActions.append(openBtn);

  const stepsTitle = document.createElement('h4');
  stepsTitle.className = 'claim-steps-title';
  stepsTitle.textContent = 'How to claim';
  const stepsList = document.createElement('ol');
  stepsList.className = 'claim-steps';
  for (const step of claimSteps(o)) {
    const li = document.createElement('li');
    li.textContent = step;
    stepsList.append(li);
  }
  details.append(fullText, metaGrid, stepsTitle, stepsList, dActions);
  row.append(top, details);

  const toggle = () => {
    const open = chev.getAttribute('aria-expanded') === 'true';
    chev.setAttribute('aria-expanded', String(!open));
    chev.setAttribute('aria-label', `${open ? 'Show' : 'Hide'} details for ${o.provider}`);
    row.classList.toggle('expanded', !open);
    details.hidden = open;
  };
  chev.addEventListener('click', (e) => {
    e.stopPropagation();
    toggle();
  });
  row.addEventListener('click', (e) => {
    if (e.target.closest('a, button')) return;
    toggle();
  });

  return row;
}

const embedCopyBtn = $('embed-copy');
if (embedCopyBtn) {
  embedCopyBtn.addEventListener('click', async () => {
    const snippet = $('embed-snippet')?.textContent?.trim() || '';
    const statusEl = $('embed-status');
    try {
      await navigator.clipboard.writeText(snippet);
      embedCopyBtn.textContent = 'Copied';
      if (statusEl) statusEl.textContent = 'Badge markdown copied.';
      setTimeout(() => { embedCopyBtn.textContent = 'Copy markdown'; }, 1400);
    } catch {
      if (statusEl) statusEl.textContent = 'Copy failed. Select the snippet text and press Ctrl+C.';
    }
  });
}

const heroCopyBtn = $('hero-copy-cmd');
if (heroCopyBtn) {
  heroCopyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText('npx free-model-aggregator serve');
      heroCopyBtn.textContent = 'Copied';
      setTimeout(() => { heroCopyBtn.textContent = 'Copy'; }, 1400);
    } catch { /* ignore */ }
  });
}

const REDUCED_MOTION = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

// Theme switcher (dark default, zero transition smear per better-motion)
const SUN_ICON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>';
const MOON_ICON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>';
const themeToggle = $('theme-toggle');
function applyTheme(next) {
  document.documentElement.classList.add('theme-switching');
  document.documentElement.setAttribute('data-theme', next);
  if (themeToggle) {
    themeToggle.innerHTML = next === 'light' ? MOON_ICON : SUN_ICON;
    themeToggle.setAttribute('aria-label', next === 'light' ? 'Switch to dark theme' : 'Switch to light theme');
    themeToggle.setAttribute('title', next === 'light' ? 'Switch to dark theme' : 'Switch to light theme');
  }
  try { localStorage.setItem('fma-theme', next); } catch { /* ignore */ }
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      document.documentElement.classList.remove('theme-switching');
    });
  });
}
applyTheme(document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light');
if (themeToggle) {
  themeToggle.addEventListener('click', () => {
    const isLight = document.documentElement.getAttribute('data-theme') !== 'dark';
    applyTheme(isLight ? 'dark' : 'light');
  });
}

// Minimal subtle entrance (no cursor glow / no 3D tilt)
function attachCardMotion() {}

// Show exact stat numbers immediately on first paint (no misleading mid-animation values)
function countUpStat(el, target) {
  if (!el) return;
  if (REDUCED_MOTION || !Number.isFinite(target)) { el.textContent = String(target); return; }
  const start = performance.now();
  const tick = (now) => {
    const p = Math.min(1, (now - start) / 900);
    el.textContent = String(Math.round(target * (1 - Math.pow(1 - p, 3))));
    if (p < 1) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

const ENDPOINT_TOP_ORDER = [
  'FreePi',
  'OpenRouter',
  'AgentRouter',
  'AnyRouter (anyrouter.top)',
  'AIHubMix',
  'FreeModel',
  'BlockRun',
  'Vaaya',
  'Kilo Code Gateway',
  'Requesty',
  'io.net Intelligence',
  'Google Gemini API / AI Studio',
  'NVIDIA NIM (build.nvidia.com)',
  'Cloudflare Workers AI',
  'Groq',
  'Z.AI (Zhipu GLM)',
  'cheapllm.shop',
  'FreeInference (Harvard SEAS)',
  'AMD Radeon Cloud Token Factory',
  'TokenRouter (PaleBlueDot)',
];

function endpointRank(o) {
  const idx = ENDPOINT_TOP_ORDER.indexOf(o.provider);
  if (idx !== -1) return idx;
  if (o.relay) return 50;
  return 100;
}

const DEAL_OFFERS = FREE_OFFERS.filter((item) => item.category !== 'endpoint');
const ENDPOINT_OFFERS = FREE_OFFERS
  .filter((item) => item.category === 'endpoint')
  .sort((a, b) => endpointRank(a) - endpointRank(b));
const BEST_PICKS_RE = /^(Modal|Google Colab|Kiro|AWS Quick|Nebius|Crusoe|Sarvam|Google Cloud|Oracle Cloud|Claude for Open Source|Codex for Open Source)/i;
const CODING_RE = /(deepseek|glm|kimi|qwen|claude|codex|copilot|cody|devin|zed)/i;

function matchesDealFilter(o, filter) {
  if (filter === 'all') return true;
  if (filter === 'api') return o.category === 'endpoint';
  if (filter === 'trials') return o.category !== 'endpoint';
  if (filter === 'nocard') return o.cardRequired === false;
  if (filter === 'relay') return o.relay === true;
  if (filter === 'expiring') { const d = daysUntilExpiry(o); return d !== null && d >= 0 && d <= 30; }
  if (filter === 'best') return BEST_PICKS_RE.test(o.provider);
  if (filter === 'coding') return CODING_RE.test(`${o.provider} ${o.summary}`);
  if (filter === 'official') return !o.relay;
  return o.category === filter;
}

const offerSearchEl = $('offer-search');
const offerCountEl = $('offer-result-count');
const endpointSearchEl = $('endpoint-search');
const endpointCountEl = $('endpoint-result-count');
let activeDealFilter = 'all';

function updateSidebarCounts() {
  for (const btn of document.querySelectorAll('[data-offer-filter]')) {
    const f = btn.dataset.offerFilter || 'all';
    const baseLabel = btn.dataset.label || btn.textContent.trim();
    btn.dataset.label = baseLabel;
    const count = FREE_OFFERS.filter((o) => matchesDealFilter(o, f)).length;
    btn.replaceChildren();
    const t = document.createElement('span');
    t.textContent = baseLabel;
    const c = document.createElement('span');
    c.className = 'chip-count';
    c.textContent = String(count);
    btn.append(t, c);
  }
}


const dealSortEl = $('deal-sort');
const endpointSortEl = $('endpoint-sort');

function daysUntilExpiry(o) {
  if (!o.expires || !/^\d{4}-\d{2}-\d{2}$/.test(o.expires)) return null;
  const now = new Date();
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const end = Date.parse(`${o.expires}T00:00:00Z`);
  if (!Number.isFinite(end)) return null;
  return Math.round((end - today) / 86400000);
}

function parseScaledNumber(numText, suffix) {
  const n = parseFloat(String(numText).replace(/,/g, ''));
  if (!Number.isFinite(n)) return 0;
  const mult = { k: 1e3, m: 1e6, b: 1e9 }[String(suffix || '').toLowerCase()] || 1;
  return n * mult;
}

// Best-effort dollar value of an offer for "Best value" sorting.
// Cash credits rank by face value; token/request quotas rank below cash
// on a log scale so a 200M-token quota never outranks a $200K credit.
function offerValueScore(o) {
  const text = `${o.badge || ''} ${o.credit || ''}`;
  let best = 0;
  for (const m of text.matchAll(/\$\s?([\d,.]+)\s?([kKmMbB])?/g)) {
    best = Math.max(best, parseScaledNumber(m[1], m[2]));
  }
  const fx = [[/CNY\s?([\d,.]+)/i, 0.14], [/¥\s?([\d,.]+)/, 0.14], [/EUR\s?([\d,.]+)/i, 1.08], [/€\s?([\d,.]+)/, 1.08], [/INR\s?([\d,.]+)/i, 0.012], [/₹\s?([\d,.]+)/, 0.012]];
  for (const [re, rate] of fx) {
    const m = text.match(re);
    if (m) best = Math.max(best, parseScaledNumber(m[1]) * rate);
  }
  if (best > 0) return 1000 + best;
  let quota = 0;
  for (const m of text.matchAll(/([\d,.]+)\s?([kKmMbB])?\s?(tok|tokens|credits|cr|neurons|req|rpd|\/day|\/mo)/gi)) {
    quota = Math.max(quota, parseScaledNumber(m[1], m[2]));
  }
  if (quota > 0) return Math.log10(quota + 1) * 10;
  return 0;
}

function sortOffers(list, mode) {
  const indexed = list.map((o, i) => [o, i]);
  const byIndex = (a, b) => a[1] - b[1];
  if (mode === 'value') {
    indexed.sort((a, b) => offerValueScore(b[0]) - offerValueScore(a[0]) || byIndex(a, b));
  } else if (mode === 'expiring') {
    indexed.sort((a, b) => {
      const da = daysUntilExpiry(a[0]);
      const db = daysUntilExpiry(b[0]);
      if (da === null && db === null) return byIndex(a, b);
      if (da === null) return 1;
      if (db === null) return -1;
      return da - db || byIndex(a, b);
    });
  } else if (mode === 'verified') {
    indexed.sort((a, b) => String(b[0].verified || '').localeCompare(String(a[0].verified || '')) || byIndex(a, b));
  } else if (mode === 'nocard') {
    indexed.sort((a, b) => Number(a[0].cardRequired === true) - Number(b[0].cardRequired === true) || byIndex(a, b));
  } else if (mode === 'name') {
    indexed.sort((a, b) => a[0].provider.localeCompare(b[0].provider) || byIndex(a, b));
  }
  return indexed.map(([o]) => o);
}

function jumpToOffer(o) {
  if (offerSearchEl) offerSearchEl.value = o.provider;
  renderDeals('all', true);
  const card = [...offersGrid.querySelectorAll('.offer-card')].find(
    (c) => c.querySelector('h3')?.textContent === o.provider
  );
  if (card) {
    const toggle = card.querySelector('.row-toggle');
    if (toggle && toggle.getAttribute('aria-expanded') !== 'true') toggle.click();
    card.scrollIntoView({ behavior: REDUCED_MOTION ? 'auto' : 'smooth', block: 'center' });
  }
}

function renderFreshStrip() {
  const strip = $('fresh-strip');
  if (!strip) return;
  const expiring = FREE_OFFERS
    .filter((o) => { const d = daysUntilExpiry(o); return d !== null && d >= 0 && d <= 14; })
    .sort((a, b) => daysUntilExpiry(a) - daysUntilExpiry(b));
  const recent = [...FREE_OFFERS]
    .sort((a, b) => String(b.verified || '').localeCompare(String(a.verified || '')))
    .slice(0, 6);
  strip.replaceChildren();
  const addGroup = (title, offers, chipText) => {
    if (!offers.length) return;
    const group = document.createElement('div');
    group.className = 'fresh-group';
    const h = document.createElement('h2');
    h.className = 'fresh-title';
    h.textContent = title;
    const chips = document.createElement('div');
    chips.className = 'fresh-chips';
    for (const o of offers) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'fresh-chip';
      chip.textContent = chipText(o);
      chip.title = `${o.provider}: ${offerStampText(o)}`;
      chip.addEventListener('click', () => jumpToOffer(o));
      chips.append(chip);
    }
    group.append(h, chips);
    strip.append(group);
  };
  addGroup('Expiring soon', expiring, (o) => `${o.provider} · ${expiryBadgeText(o)}`);
  addGroup('Recently verified', recent, (o) => `${o.provider} · ${o.verified || ''}`);
  strip.hidden = strip.children.length === 0;
}

let catalogShown = 24;
function renderDeals(filter = activeDealFilter, keepShown = false) {
  if (!offersGrid) return;
  if (!keepShown && filter !== activeDealFilter) catalogShown = 24;
  activeDealFilter = filter;
  const q = (offerSearchEl?.value || '').trim().toLowerCase();
  offersGrid.replaceChildren();
  const list = sortOffers(FREE_OFFERS.filter((o) => {
    if (!matchesDealFilter(o, filter)) return false;
    if (!q) return true;
    return `${o.provider} ${o.summary} ${o.badge || ''} ${o.credit || ''}`.toLowerCase().includes(q);
  }), dealSortEl?.value || 'value');
  if (offerCountEl) offerCountEl.textContent = `${list.length} shown`;
  const headCount = $('catalog-count');
  if (headCount) headCount.textContent = `· ${FREE_OFFERS.length}`;
  const showMore = $('show-more');
  if (list.length === 0) {
    if (showMore) showMore.hidden = true;
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    const msg = document.createElement('p');
    msg.textContent = 'No offers match your search or filter.';
    const reset = document.createElement('button');
    reset.type = 'button';
    reset.className = 'empty-reset-btn';
    reset.textContent = 'Clear search & filters';
    reset.addEventListener('click', () => {
      if (offerSearchEl) offerSearchEl.value = '';
      for (const b of document.querySelectorAll('[data-offer-filter]')) {
        b.setAttribute('aria-pressed', String(b.dataset.offerFilter === 'all'));
      }
      renderDeals('all');
    });
    empty.append(msg, reset);
    offersGrid.append(empty);
    return;
  }
  list.slice(0, catalogShown).forEach((o, idx) => {
    const c = buildOfferCard(o);
    attachCardMotion(c);
    if (!REDUCED_MOTION && idx < 10) {
      c.classList.add('card-enter');
      c.style.animationDelay = `${Math.min(idx * 30, 260)}ms`;
    }
    offersGrid.append(c);
  });
  if (showMore) {
    const remaining = list.length - catalogShown;
    showMore.hidden = remaining <= 0;
    if (remaining > 0) showMore.textContent = `Show ${remaining} more`;
  }
}

function renderEndpoints() {
  if (!endpointsGrid) return;
  const q = (endpointSearchEl?.value || '').trim().toLowerCase();
  endpointsGrid.replaceChildren();
  const list = sortOffers(ENDPOINT_OFFERS.filter((o) => {
    if (!q) return true;
    return `${o.provider} ${o.summary} ${o.badge || ''} ${o.credit || ''}`.toLowerCase().includes(q);
  }), endpointSortEl?.value || 'curated');
  if (endpointCountEl) endpointCountEl.textContent = `${list.length} shown`;
  if (list.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    const msg = document.createElement('p');
    msg.textContent = 'No free API endpoints match your search.';
    const reset = document.createElement('button');
    reset.type = 'button';
    reset.className = 'empty-reset-btn';
    reset.textContent = 'Clear search';
    reset.addEventListener('click', () => {
      if (endpointSearchEl) endpointSearchEl.value = '';
      renderEndpoints();
    });
    empty.append(msg, reset);
    endpointsGrid.append(empty);
    return;
  }
  list.forEach((o, idx) => {
    const c = buildOfferCard(o);
    attachCardMotion(c);
    if (!REDUCED_MOTION && idx < 10) {
      c.classList.add('card-enter');
      c.style.animationDelay = `${Math.min(idx * 30, 260)}ms`;
    }
    endpointsGrid.append(c);
  });
}

updateSidebarCounts();
const relayCountNote = $('relay-count-note');
if (relayCountNote) {
  const trialRelays = DEAL_OFFERS.filter((o) => o.relay).length;
  const apiRelays = ENDPOINT_OFFERS.filter((o) => o.relay).length;
  relayCountNote.textContent = `${trialRelays + apiRelays} relays are labeled with an amber warning. Relays are community resellers, not official providers. Never send sensitive code or keys through them.`;
}
renderFreshStrip();
renderDeals('all');
renderEndpoints();
if (dealSortEl) dealSortEl.addEventListener('change', () => renderDeals(activeDealFilter));
if (endpointSortEl) endpointSortEl.addEventListener('change', renderEndpoints);

if (offerSearchEl) offerSearchEl.addEventListener('input', () => { catalogShown = 24; renderDeals(activeDealFilter, true); });
if (endpointSearchEl) endpointSearchEl.addEventListener('input', renderEndpoints);

// '/' shortcut focuses active search bar
document.addEventListener('keydown', (e) => {
  if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return;
  const tag = (e.target && e.target.tagName) ? e.target.tagName.toLowerCase() : '';
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
  const target = offerSearchEl;
  if (target) {
    e.preventDefault();
    target.focus();
  }
});

for (const btn of document.querySelectorAll('[data-offer-filter]')) {
  btn.addEventListener('click', () => {
    const f = btn.dataset.offerFilter || 'all';
    for (const b of document.querySelectorAll('[data-offer-filter]')) {
      b.setAttribute('aria-pressed', String(b === btn));
    }
    catalogShown = 24;
    renderDeals(f, true);
  });
}

const ACTIVE_PROVIDERS = REGISTRY_PROVIDERS.filter((p) => p.id !== 'mistral' && p.id !== 'github-models');
countUpStat(statOffers, FREE_OFFERS.length);
countUpStat(statModels, ENDPOINT_OFFERS.length);
countUpStat(statNoCard, DEAL_OFFERS.filter((o) => o.cardRequired === false).length);
// Provider count comes from data.json counts (79); embedded fallback stays until it loads.
fetch('data.json').then((r) => r.ok ? r.json() : null).then((d) => {
  if (d?.counts?.providers) countUpStat(statProviders, d.counts.providers);
  if (d?.counts?.offers) {
    const live = $('hero-live');
    if (live) live.textContent = `${d.counts.offers} verified offers · updated daily · MIT`;
  }
}).catch(() => {});

// Book-page switcher (Free Trials <-> Free API) with page-turn animation + traveling indicator
const bookSwitcher = document.querySelector('.book-switcher');
const bookBtnTrials = $('book-btn-trials');
const bookBtnApi = $('book-btn-api');
const pageTrials = $('page-trials');
const pageApi = $('page-api');
currentBookPage = 'trials';

function openBookPage(target, updateHash = true) {
  if (!pageTrials || !pageApi || !bookBtnTrials || !bookBtnApi) return;
  if (updateHash) setHash(`#page-${target}`);
  if (target === currentBookPage) return;
  const goingRight = target === 'api';
  currentBookPage = target;
  if (bookSwitcher) bookSwitcher.setAttribute('data-active', target);

  // Ensure main workbench tab is visible
  const mainTab = $('tab-models');
  if (mainTab && mainTab.getAttribute('aria-selected') !== 'true') mainTab.click();

  bookBtnTrials.classList.toggle('active', target === 'trials');
  bookBtnTrials.setAttribute('aria-selected', String(target === 'trials'));
  bookBtnApi.classList.toggle('active', target === 'api');
  bookBtnApi.setAttribute('aria-selected', String(target === 'api'));

  const showEl = target === 'trials' ? pageTrials : pageApi;
  const hideEl = target === 'trials' ? pageApi : pageTrials;
  hideEl.hidden = true;
  hideEl.classList.remove('flip-in-right', 'flip-in-left');

  showEl.hidden = false;
  showEl.classList.remove('flip-in-right', 'flip-in-left');
  void showEl.offsetWidth;
  showEl.classList.add(goingRight ? 'flip-in-right' : 'flip-in-left');
}

if (bookBtnTrials && bookBtnApi) {
  bookBtnTrials.addEventListener('click', () => openBookPage('trials'));
  bookBtnApi.addEventListener('click', () => openBookPage('api'));
}
for (const link of document.querySelectorAll('[data-open-page]')) {
  link.addEventListener('click', (e) => {
    e.preventDefault();
    openBookPage(link.dataset.openPage);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });
}

function applyHashRoute() {
  const hash = location.hash;
  if (hash === '#page-api' || hash === '#page-trials') {
    const modelsTab = $('tab-models');
    if (modelsTab && modelsTab.getAttribute('aria-selected') !== 'true') activateTab(modelsTab, false, false);
    openBookPage(hash === '#page-api' ? 'api' : 'trials', false);
  } else if (hash.startsWith('#panel-')) {
    const tab = tabs.find((t) => t.getAttribute('aria-controls') === hash.slice(1));
    if (tab) activateTab(tab, false, false);
  }
}
window.addEventListener('hashchange', applyHashRoute);
applyHashRoute();

if (providersBody) {
  for (const p of ACTIVE_PROVIDERS) {
    const tr = document.createElement('tr');
    const tdName = document.createElement('td');
    const link = document.createElement('a');
    link.href = p.signupUrl;
    link.textContent = `${p.name} ↗`;
    tdName.append(link);

    const tdType = document.createElement('td');
    tdType.textContent = p.type === 'local' ? 'Local' : 'Cloud';

    const tdWire = document.createElement('td');
    const wireCode = document.createElement('code');
    wireCode.textContent = p.wire;
    tdWire.append(wireCode);

    const tdKey = document.createElement('td');
    if (p.keyEnv) {
      const kc = document.createElement('code');
      kc.textContent = p.keyEnv;
      tdKey.append(kc);
    } else {
      tdKey.textContent = 'None';
    }

    const tdNotes = document.createElement('td');
    tdNotes.textContent = p.notes;

    tr.append(tdName, tdType, tdWire, tdKey, tdNotes);
    providersBody.append(tr);
  }
}

const compareNote = $('compare-note');
if (compareNote) {
  compareNote.textContent = `${ALL_CATALOG.length} curated models across 9 providers, strongest first. The ${ENDPOINT_OFFERS.length} Free API offers above count endpoints, not individual models, so the totals differ.`;
}

if (fmMeta) {
  fmMeta.textContent = `Updated ${FREE_MODELS_UPDATED} · ${FREE_OFFERS.length} active offers · ${FREE_MODELS.length} OpenRouter :free models tracked.`;
}

function fmtCtx(n) {
  if (!Number.isFinite(n) || n <= 0) return 'ctx varies';
  if (n >= 1000000) return `${Math.round(n / 100000) / 10}M ctx`;
  return `${Math.round(n / 1000)}K ctx`;
}

function getSelectedCfgModels() {
  return [...new Set(cfgModels.value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean))];
}

function renderConfig() {
  const models = getSelectedCfgModels();
  const strategy = cfgStrategy.value === 'order' ? 'order' : 'fastest';
  const rawPort = Number(cfgPort.value.trim());
  const portValid = cfgPort.value.trim() !== '' && Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535;
  const port = portValid ? rawPort : 4141;
  cfgPort.setAttribute('aria-invalid', String(!portValid));
  if (!portValid) {
    cfgStatus.className = 'status bad';
    cfgStatus.textContent = `Invalid port "${cfgPort.value.trim()}". Enter a number from 1 to 65535. Using 4141 in the generated config until fixed.`;
  } else if (cfgStatus.textContent.startsWith('Invalid port')) {
    cfgStatus.className = 'status';
    cfgStatus.textContent = '';
  }
  const aliases = {};
  if (models.length) {
    aliases.auto = models;
    aliases.fast = models.slice(0, 2);
    const coding = models.filter((id) => /coder|glm|llama|gemini|intellect|qwen/i.test(id));
    if (coding.length) aliases.coding = coding;
  }
  const config = { host: '127.0.0.1', port, strategy, timeout: 30000, models, aliases };
  cfgOutput.value = JSON.stringify(config, null, 2);
  cfgCmd.textContent = `fma serve --config fma.json --strategy ${strategy}${port !== 4141 ? ` --port ${port}` : ''}`;

  syncAddButtons(models);
  cfgProviders.replaceChildren();
  for (const id of models) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn-sm';
    btn.textContent = `${id} ×`;
    btn.title = `Remove ${id}`;
    btn.addEventListener('click', () => {
      cfgModels.value = getSelectedCfgModels().filter((m) => m !== id).join('\n');
      renderConfig();
    });
    cfgProviders.append(btn);
  }
}

function syncAddButtons(models = getSelectedCfgModels()) {
  for (const btn of document.querySelectorAll('[data-add-model]')) {
    const added = models.includes(btn.dataset.addModel);
    btn.classList.toggle('added', added);
    btn.textContent = added ? '✓' : '+';
    btn.setAttribute('aria-pressed', String(added));
    btn.title = added ? 'Added to fma.json Config Builder' : 'Add to fma.json Config Builder';
  }
}

function addModelToConfig(id) {
  const current = getSelectedCfgModels();
  if (current.includes(id)) {
    fmStatus.className = 'status';
    fmStatus.textContent = `${id} is already in your fma.json list.`;
    return;
  }
  cfgModels.value = [...current, id].join('\n');
  renderConfig();
  fmStatus.className = 'status';
  fmStatus.textContent = `Added ${id} to Config Builder.`;
}

const PROVIDER_MAP = Object.fromEntries(REGISTRY_PROVIDERS.map((p) => [p.id, p]));

const FREE_TYPE_LABELS = {
  openrouter: { label: 'Free API Tier (:free)', note: 'Zero-cost rate-limited API slug. Needs a free OpenRouter key.' },
  freepi: { label: 'Free Endpoint', note: 'Anthropic-compatible endpoint (works in Claude Code). Check current limits on freepi.ai.' },
  nvidia: { label: 'Free Credits', note: 'Free developer trial API credits on build.nvidia.com. Speed varies by model.' },
  'cloudflare-workers-ai': { label: '10K Neurons / Day', note: 'Daily free neuron allowance via OpenAI-compatible endpoint.' },
  groq: { label: '100 req/day · 200K TPD', note: 'Chat free limits reduced Dec 2026: 10 RPM, 100 RPD, 200K TPD/model.' },
  cerebras: { label: '$5 Trial Credit (Card)', note: '$5 credit for 30 days. Verified payment method required; no permanent free tier.' },
  gemini: { label: 'Free API Tier', note: 'Free API key tier via Google AI Studio (check RPM/RPD limits).' },
  ollama: { label: '100% Local · Unlimited', note: 'Runs on your own PC with no API key or rate limits.' },
  lmstudio: { label: '100% Local · Unlimited', note: 'Runs on your own PC via LM Studio GUI server.' },
};

function modelDirectUrl(m) {
  if (m.provider === 'openrouter') {
    const slug = m.id.replace(/^openrouter\//, '').replace(/:free$/, '');
    return `https://openrouter.ai/${slug}`;
  }
  return PROVIDER_MAP[m.provider]?.signupUrl || 'https://github.com/AryanPatelx/free-model-aggregator';
}

function modelTierLabel(m) {
  const txt = `${m.id} ${m.name}`.toLowerCase();
  if (/ultra|550b|405b|70b|glm-5\.3|glm-latest|intellect-4|particle-1/.test(txt)) return 'Large / High-capability';
  if (/coder|toolcall|code/.test(txt)) return 'Coding / Tools';
  if (/vl|vision|omni|gemma 4 31b|gemma 4 26b/.test(txt)) return 'Multimodal';
  if (/flash|lightning|mini|1\.7b|7b|small|llama3\.2/.test(txt)) return 'Fast / Lightweight';
  return 'General';
}

let compareSort = { key: null, dir: 1 };
for (const btn of document.querySelectorAll('[data-compare-sort]')) {
  btn.addEventListener('click', () => {
    const key = btn.dataset.compareSort;
    if (compareSort.key === key) compareSort.dir *= -1;
    else compareSort = { key, dir: key === 'context' ? -1 : 1 };
    for (const b of document.querySelectorAll('[data-compare-sort]')) {
      const th = b.closest('th');
      if (th) th.setAttribute('aria-sort', b === btn ? (compareSort.dir === 1 ? 'ascending' : 'descending') : 'none');
      b.textContent = b.textContent.replace(/ [▲▼]$/, '') + (b === btn ? (compareSort.dir === 1 ? ' ▲' : ' ▼') : '');
    }
    renderCatalog();
  });
}

function renderCatalog() {
  const q = fmSearch.value.trim().toLowerCase();
  const prov = fmProvider.value;
  const needTools = fmTools.getAttribute('aria-pressed') === 'true';
  const needVision = fmVision.getAttribute('aria-pressed') === 'true';

  const matches = ALL_CATALOG.filter((m) => {
    if (prov !== 'all' && m.provider !== prov) return false;
    if (needTools && m.tools !== true) return false;
    if (needVision && m.vision !== true) return false;
    if (q && !`${m.id} ${m.name} ${m.provider}`.toLowerCase().includes(q)) return false;
    return true;
  });

  if (compareSort.key) {
    const keyOf = (m) => compareSort.key === 'context'
      ? (m.context ?? 0)
      : compareSort.key === 'provider'
        ? (PROVIDER_MAP[m.provider]?.name || m.provider).toLowerCase()
        : m.name.toLowerCase();
    matches.sort((a, b) => {
      const ka = keyOf(a);
      const kb = keyOf(b);
      const cmp = typeof ka === 'number' ? ka - kb : String(ka).localeCompare(String(kb));
      return cmp * compareSort.dir;
    });
  }

  fmGrid.replaceChildren();
  if (fmTbody) fmTbody.replaceChildren();
  if (fmTableWrap) {
    fmTableWrap.hidden = fmViewMode !== 'table';
    fmTableWrap.inert = fmViewMode !== 'table';
    fmTableWrap.setAttribute('aria-hidden', String(fmViewMode !== 'table'));
  }
  fmGrid.hidden = fmViewMode !== 'cards';
  fmGrid.inert = fmViewMode !== 'cards';
  fmGrid.setAttribute('aria-hidden', String(fmViewMode !== 'cards'));

  if (!matches.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = 'No models match those filters.';
    fmGrid.append(empty);
    if (fmTbody) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 7;
      td.textContent = 'No models match those filters.';
      tr.append(td);
      fmTbody.append(tr);
    }
    fmStatus.textContent = '0 models shown.';
    return;
  }

  for (const m of matches) {
    const meta = FREE_TYPE_LABELS[m.provider] || { label: 'Free Tier', note: 'Check current pricing and limits on the provider site.' };
    const provInfo = PROVIDER_MAP[m.provider];

    if (fmTbody) {
      const tr = document.createElement('tr');
      const tdProv = document.createElement('td');
      tdProv.textContent = provInfo?.name || m.provider;

      const tdModel = document.createElement('td');
      const mLink = document.createElement('a');
      mLink.href = modelDirectUrl(m);
      mLink.target = '_blank';
      mLink.rel = 'noopener noreferrer';
      mLink.style.fontWeight = '700';
      mLink.textContent = m.name;
      const mSub = document.createElement('div');
      mSub.className = 'muted';
      mSub.style.fontSize = '11px';
      mSub.style.fontFamily = 'var(--font-mono)';
      mSub.textContent = m.id;
      tdModel.append(mLink, mSub);

      const tdFree = document.createElement('td');
      const fb = document.createElement('span');
      fb.className = 'badge badge-ok';
      fb.textContent = meta.label;
      tdFree.append(fb);

      const tdCtx = document.createElement('td');
      tdCtx.textContent = fmtCtx(m.context).replace(' ctx', '');

      const tdCaps = document.createElement('td');
      const capWrap = document.createElement('div');
      capWrap.className = 'badge-row';
      const tb = document.createElement('span');
      tb.className = 'badge badge-info';
      tb.textContent = modelTierLabel(m);
      capWrap.append(tb);
      if (m.tools) {
        const b = document.createElement('span');
        b.className = 'badge';
        b.textContent = 'tools';
        capWrap.append(b);
      }
      if (m.vision) {
        const b = document.createElement('span');
        b.className = 'badge';
        b.textContent = 'vision';
        capWrap.append(b);
      }
      tdCaps.append(capWrap);

      const tdWire = document.createElement('td');
      const wc = document.createElement('code');
      wc.textContent = provInfo?.wire || 'openai';
      tdWire.append(wc);

      const tdAct = document.createElement('td');
      const actWrap = document.createElement('div');
      actWrap.className = 'tbl-actions';
      const oA = document.createElement('a');
      oA.href = modelDirectUrl(m);
      oA.target = '_blank';
      oA.rel = 'noopener noreferrer';
      oA.className = 'btn-sm btn-primary';
      oA.textContent = 'Open ↗';
      const cB = document.createElement('button');
      cB.type = 'button';
      cB.className = 'btn-sm';
      cB.textContent = 'Copy';
      cB.addEventListener('click', () => copyText(m.id, null, fmStatus, `Copied ${m.id}.`));
      const aB = document.createElement('button');
      aB.type = 'button';
      aB.className = 'btn-sm';
      aB.title = 'Add to fma.json Config Builder';
      aB.dataset.addModel = m.id;
      aB.setAttribute('aria-pressed', 'false');
      aB.textContent = '+';
      aB.addEventListener('click', () => addModelToConfig(m.id));
      actWrap.append(oA, cB, aB);
      tdAct.append(actWrap);

      tr.append(tdProv, tdModel, tdFree, tdCtx, tdCaps, tdWire, tdAct);
      fmTbody.append(tr);
    }

    const card = document.createElement('article');
    card.className = 'model-card';

    const topBadges = document.createElement('div');
    topBadges.className = 'badge-row';
    const freeBadge = document.createElement('span');
    freeBadge.className = 'badge badge-ok';
    freeBadge.textContent = meta.label;
    const tierBadge = document.createElement('span');
    tierBadge.className = 'badge badge-info';
    tierBadge.textContent = modelTierLabel(m);
    topBadges.append(freeBadge, tierBadge);

    const title = document.createElement('h3');
    title.textContent = m.name;

    const desc = document.createElement('p');
    desc.className = 'muted';
    desc.style.margin = '0';
    desc.style.fontSize = '12.5px';
    desc.textContent = `${meta.note} Listed ${FREE_MODELS_UPDATED}.`;

    const idEl = document.createElement('div');
    idEl.className = 'model-id';
    idEl.textContent = m.id;

    const badges = document.createElement('div');
    badges.className = 'badge-row';
    const ctx = document.createElement('span');
    ctx.className = 'badge';
    ctx.textContent = fmtCtx(m.context);
    badges.append(ctx);

    if (provInfo?.wire) {
      const wb = document.createElement('span');
      wb.className = 'badge';
      wb.textContent = `${provInfo.wire} API`;
      badges.append(wb);
    }
    if (m.tools === true) {
      const b = document.createElement('span');
      b.className = 'badge';
      b.textContent = 'tools';
      badges.append(b);
    }
    if (m.vision === true) {
      const b = document.createElement('span');
      b.className = 'badge';
      b.textContent = 'vision';
      badges.append(b);
    }

    const actions = document.createElement('div');
    actions.className = 'model-actions';

    const openLink = document.createElement('a');
    openLink.href = modelDirectUrl(m);
    openLink.target = '_blank';
    openLink.rel = 'noopener noreferrer';
    openLink.className = 'btn-sm btn-primary';
    openLink.style.flex = '1 1 0';
    openLink.textContent = 'Open site ↗';

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'btn-sm';
    copyBtn.textContent = 'Copy ID';
    copyBtn.addEventListener('click', () => copyText(m.id, null, fmStatus, `Copied ${m.id}.`));

    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'btn-sm';
    addBtn.style.flex = '0 0 auto';
    addBtn.title = 'Add to fma.json Config Builder';
    addBtn.dataset.addModel = m.id;
    addBtn.setAttribute('aria-pressed', 'false');
    addBtn.textContent = '+';
    addBtn.addEventListener('click', () => addModelToConfig(m.id));

    actions.append(openLink, copyBtn, addBtn);
    card.append(topBadges, title, desc, idEl, badges, actions);
    fmGrid.append(card);
  }
  syncAddButtons();
  fmStatus.className = 'status';
  fmStatus.textContent = `Showing ${matches.length} of ${ALL_CATALOG.length} models · Updated ${FREE_MODELS_UPDATED}.`;
}

if (fmGrid && cfgModels) {
  cfgModels.value = DEFAULT_CFG_MODELS.join('\n');
  renderConfig();
  renderCatalog();

  fmSearch.addEventListener('input', renderCatalog);
  fmProvider.addEventListener('change', renderCatalog);
  for (const chip of [fmTools, fmVision]) {
    chip.addEventListener('click', () => {
      const next = chip.getAttribute('aria-pressed') !== 'true';
      chip.setAttribute('aria-pressed', String(next));
      renderCatalog();
    });
  }
  if (fmViewTable && fmViewCards) {
    fmViewTable.addEventListener('click', () => {
      fmViewMode = 'table';
      fmViewTable.setAttribute('aria-pressed', 'true');
      fmViewCards.setAttribute('aria-pressed', 'false');
      renderCatalog();
    });
    fmViewCards.addEventListener('click', () => {
      fmViewMode = 'cards';
      fmViewCards.setAttribute('aria-pressed', 'true');
      fmViewTable.setAttribute('aria-pressed', 'false');
      renderCatalog();
    });
  }

  cfgStrategy.addEventListener('change', renderConfig);
  cfgPort.addEventListener('input', renderConfig);
  cfgModels.addEventListener('input', renderConfig);
  cfgReset.addEventListener('click', () => {
    cfgModels.value = DEFAULT_CFG_MODELS.join('\n');
    cfgStrategy.value = 'fastest';
    cfgPort.value = '4141';
    renderConfig();
    cfgStatus.className = 'status';
    cfgStatus.textContent = 'Reset to default models.';
  });
  cfgCopy.addEventListener('click', () => copyText(cfgOutput.value, cfgOutput, cfgStatus, 'Copied fma.json.'));
  cfgCopyCmd.addEventListener('click', () => copyText(cfgCmd.textContent, null, cfgStatus, 'Copied serve command.'));
  cfgDownload.addEventListener('click', () => {
    const blob = new Blob([cfgOutput.value + '\n'], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'fma.json';
    a.click();
    URL.revokeObjectURL(url);
    cfgStatus.className = 'status';
    cfgStatus.textContent = 'Downloaded fma.json.';
  });
}

// 3-way intent switcher in hero (Free Trials | Free API Keys | Free Models)
const intentButtons = [...document.querySelectorAll('.intent-btn[data-jump]')];
for (const btn of intentButtons) {
  btn.addEventListener('click', () => {
    for (const b of intentButtons) b.classList.toggle('active', b === btn);
    const modelsTab = $('tab-models');
    if (modelsTab) activateTab(modelsTab);
    const target = document.querySelector(btn.getAttribute('data-jump'));
    if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
}

// Live expiry countdown tick (right-corner pill, same design)
setInterval(() => {
  document.querySelectorAll('.pill-expiry[data-expires]').forEach((el) => {
    const t = expiryBadgeText({ expires: el.dataset.expires });
    if (t) el.textContent = t;
  });
}, 60000);

// ---- Redesign additions: show-more, big ones carousel, calculator, star count ----
const showMoreBtn = $('show-more');
if (showMoreBtn) showMoreBtn.addEventListener('click', () => { catalogShown += 40; renderDeals(activeDealFilter, true); });

function dollarValue(o) {
  const m = `${o.badge || ''}`.match(/\$\s?([\d,.]+)\s?([kKmM])?/);
  if (!m) return 0;
  return parseScaledNumber(m[1], m[2]);
}
const bigOnesEl = $('big-ones');
if (bigOnesEl) {
  const big = [...FREE_OFFERS].filter((o) => dollarValue(o) >= 200)
    .sort((a, b) => dollarValue(b) - dollarValue(a)).slice(0, 10);
  for (const o of big) {
    const card = document.createElement('article');
    card.className = 'big-card';
    const h = document.createElement('h3'); h.textContent = o.provider;
    const p = document.createElement('p'); p.textContent = o.summary;
    const price = document.createElement('div'); price.className = 'big-price';
    const was = document.createElement('s'); was.textContent = offerStampText(o);
    const zero = document.createElement('span'); zero.className = 'zero'; zero.textContent = '$0';
    price.append(was, zero);
    const get = document.createElement('a');
    get.className = 'get-btn'; get.href = o.url; get.target = '_blank'; get.rel = 'noopener noreferrer';
    get.textContent = 'Get'; get.setAttribute('aria-label', `Get ${o.provider} free offer`);
    card.append(buildOfferIcon(o), h, p, price, get);
    bigOnesEl.append(card);
  }
}
const calcChipsEl = $('calc-chips');
const calcAmountEl = $('calc-amount');
if (calcChipsEl && calcAmountEl) {
  const picks = [...FREE_OFFERS].filter((o) => dollarValue(o) >= 100 && dollarValue(o) <= 5000)
    .sort((a, b) => dollarValue(b) - dollarValue(a)).slice(0, 12);
  let total = 0;
  const fmt = (n) => '$' + Math.round(n).toLocaleString('en-US');
  const animateTotal = () => {
    if (REDUCED_MOTION) { calcAmountEl.textContent = fmt(total); return; }
    const from = Number(calcAmountEl.dataset.value || 0);
    const start = performance.now();
    const tick = (now) => {
      const p = Math.min(1, (now - start) / 550);
      calcAmountEl.textContent = fmt(from + (total - from) * (1 - Math.pow(1 - p, 3)));
      if (p < 1) requestAnimationFrame(tick);
    };
    calcAmountEl.dataset.value = String(total);
    requestAnimationFrame(tick);
  };
  for (const o of picks) {
    const chip = document.createElement('button');
    chip.type = 'button'; chip.className = 'calc-chip'; chip.setAttribute('aria-pressed', 'false');
    chip.textContent = `${o.provider} · ${fmt(dollarValue(o))}`;
    chip.addEventListener('click', () => {
      const on = chip.getAttribute('aria-pressed') === 'true';
      chip.setAttribute('aria-pressed', String(!on));
      total += on ? -dollarValue(o) : dollarValue(o);
      animateTotal();
    });
    calcChipsEl.append(chip);
  }
}
fetch('https://api.github.com/repos/AryanPatelx/free-model-aggregator')
  .then((r) => r.ok ? r.json() : null)
  .then((d) => {
    const el = $('star-count');
    if (el && Number.isFinite(d?.stargazers_count)) el.textContent = String(d.stargazers_count);
  }).catch(() => {});
const starNote = $('star-note');
if (starNote) {
  const onScroll = () => starNote.classList.toggle('gone', window.scrollY > 140);
  window.addEventListener('scroll', onScroll, { passive: true });
  onScroll();
}
