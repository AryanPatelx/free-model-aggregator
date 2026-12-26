import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { createStateStore } from './state.mjs';
import {
  PROVIDERS,
  parseModelId,
  providerChatUrl,
  providerHeaders,
  providerKey,
  providerStatus,
} from './adapters.mjs';

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const DEFAULT_COOLDOWN_MS = 60000;
const MIN_COOLDOWN_MS = 1000;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const VALID_STRATEGIES = new Set(['order', 'fastest']);

async function loadWire() {
  try {
    return await import('./wire.mjs');
  } catch (err) {
    if (err?.code !== 'ERR_MODULE_NOT_FOUND') throw err;
    return await import('./dist/wire.mjs');
  }
}

const {
  anthropicError,
  anthropicEventsFromOpenAI,
  anthropicModelList,
  anthropicToOpenAI,
  geminiSSEToOpenAI,
  geminiToOpenAIResponse,
  openAIError,
  openAIModelList,
  openAIToAnthropic,
  openAIToGeminiRequest,
  sseTextStream,
} = await loadWire();

function makeHttpError(message, status, code = null) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

function isSafeKey(key) {
  return typeof key === 'string' && key.length > 0 && !FORBIDDEN_KEYS.has(key);
}

function getCustomKey(provider, env) {
  if (!provider?.keyEnv || typeof provider.keyEnv !== 'string') return '';
  const value = env?.[provider.keyEnv];
  return typeof value === 'string' ? value.trim() : '';
}

function parseAnyModelId(fullId, customProviders) {
  let builtInErr;
  try {
    const parsed = parseModelId(fullId);
    return { ...parsed, provider: PROVIDERS[parsed.source], isCustom: false };
  } catch (err) {
    builtInErr = err;
  }

  if (typeof fullId === 'string' && customProviders && typeof customProviders === 'object') {
    const slash = fullId.indexOf('/');
    if (slash > 0) {
      const source = fullId.slice(0, slash);
      const model = fullId.slice(slash + 1);
      if (isSafeKey(source) && Object.hasOwn(customProviders, source)) {
        if (!model || /\s/.test(model)) {
          throw makeHttpError('Invalid model ID: model name must be non-empty with no whitespace.', 400, 'invalid_model');
        }
        const custom = customProviders[source];
        if (custom && typeof custom === 'object' && typeof custom.base === 'string' && custom.base.trim()) {
          const base = custom.base.trim().replace(/\/+$/, '');
          return {
            source,
            model,
            id: `${source}/${model}`,
            provider: {
              id: source,
              name: custom.name || source,
              base,
              wire: 'openai',
              local: Boolean(custom.local),
              keyEnv: typeof custom.keyEnv === 'string' && custom.keyEnv.trim() ? custom.keyEnv.trim() : null,
            },
            isCustom: true,
          };
        }
      }
    }
  }

  throw builtInErr;
}

function resolveChatUrl(entry, isStream) {
  if (entry.isCustom) return `${entry.provider.base}/chat/completions`;
  return providerChatUrl(entry.source, entry.model, isStream);
}

function resolveHeaders(entry, env) {
  if (!entry.isCustom) return providerHeaders(entry.source, env);
  const headers = { 'Content-Type': 'application/json' };
  const key = getCustomKey(entry.provider, env);
  if (key) headers.Authorization = `Bearer ${key}`;
  return headers;
}

function resolveProviderKey(entry, env) {
  return entry.isCustom ? getCustomKey(entry.provider, env) : providerKey(entry.source, env);
}

function redactSecrets(text, env, customProviders = {}, authToken = '') {
  let out = String(text ?? '');
  for (const id of Object.keys(PROVIDERS)) {
    const key = providerKey(id, env);
    if (key.length >= 4 && out.includes(key)) out = out.replaceAll(key, '[REDACTED]');
  }
  if (customProviders && typeof customProviders === 'object') {
    for (const id of Object.keys(customProviders)) {
      if (!isSafeKey(id)) continue;
      const key = getCustomKey(customProviders[id], env);
      if (key.length >= 4 && out.includes(key)) out = out.replaceAll(key, '[REDACTED]');
    }
  }
  if (typeof authToken === 'string' && authToken.length >= 4 && out.includes(authToken)) {
    out = out.replaceAll(authToken, '[REDACTED]');
  }
  return out;
}

function isCooling(store, blocked, source, id, nowMs) {
  if ((blocked.get(source) ?? 0) > nowMs) return true;
  if (store?.isCoolingDown?.(source)) return true;
  if (store?.isCoolingDown?.(id)) return true;
  return false;
}

function normalizeStatusCode(code) {
  return typeof code !== 'object' && /^[1-5]\d\d$/.test(code) ? Number(code) : 0;
}

function safeEqual(a, b) {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function extractAuthToken(req) {
  const auth = req.headers.authorization;
  if (typeof auth === 'string') {
    const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (m) return m[1].trim();
  }
  const apiKey = req.headers['x-api-key'];
  if (typeof apiKey === 'string' && apiKey.trim()) return apiKey.trim();
  return '';
}

function isAuthorized(req, authToken) {
  if (!authToken) return true;
  const candidate = extractAuthToken(req);
  if (!candidate) return false;
  return safeEqual(candidate, authToken);
}

function requestNeedsTools(payload) {
  if (Array.isArray(payload.tools) && payload.tools.length > 0) return true;
  const tc = payload.tool_choice;
  if (typeof tc === 'string') return tc.trim() !== '' && tc !== 'none';
  if (tc && typeof tc === 'object' && !Array.isArray(tc)) return tc.type !== 'none';
  return false;
}

function hasImageBlock(content) {
  if (!Array.isArray(content)) return false;
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'image_url' || part.type === 'image') return true;
    if (part.type === 'tool_result' && hasImageBlock(part.content)) return true;
  }
  return false;
}

function requestNeedsVision(payload) {
  if (!Array.isArray(payload.messages)) return false;
  return payload.messages.some((msg) => msg && typeof msg === 'object' && hasImageBlock(msg.content));
}

function lookupEwma(latencyMap, id, source) {
  if (!latencyMap || typeof latencyMap !== 'object') return Infinity;
  const modelVal = Object.hasOwn(latencyMap, id) ? latencyMap[id]?.ewma : undefined;
  if (typeof modelVal === 'number' && Number.isFinite(modelVal)) return modelVal;
  const srcVal = Object.hasOwn(latencyMap, source) ? latencyMap[source]?.ewma : undefined;
  if (typeof srcVal === 'number' && Number.isFinite(srcVal)) return srcVal;
  return Infinity;
}

function sortByStrategy(plan, strategy, store) {
  if (strategy !== 'fastest' || plan.length <= 1) return plan;
  const latencyMap = store?.snapshot?.()?.latency;
  return [...plan].sort((a, b) => {
    const diff = lookupEwma(latencyMap, a.id, a.source) - lookupEwma(latencyMap, b.id, b.source);
    return Number.isNaN(diff) ? 0 : diff;
  });
}

// Classify only complete SSE events, not transport chunks. A role-only or
// terminal event is still a valid chunk; comments, usage-only and malformed
// data cannot win a hedge. A refusal is a valid terminal answer, not a retry.
function classifyStreamData(data, wire) {
  if (data === '[DONE]') return { empty: true };
  let obj;
  try { obj = JSON.parse(data); } catch { return null; }
  if (!obj || typeof obj !== 'object') return null;
  const choice = obj.choices?.[0];
  const error = obj.error || choice?.error || (choice?.finish_reason === 'error' ? {} : null);
  if (error) return { error };
  if (wire === 'gemini') {
    if (Array.isArray(obj.candidates) && obj.candidates.some((c) =>
      c?.content?.parts?.length > 0 || typeof c?.finishReason === 'string')) {
      const token = obj.candidates.some((c) => c?.content?.parts?.some((p) =>
        (typeof p?.text === 'string' && p.text.length > 0) || p?.functionCall));
      return { valid: true, token };
    }
    if (obj.promptFeedback?.blockReason) return { valid: true };
  } else if (Array.isArray(obj.choices) && obj.choices.some((c) =>
    (c?.delta && typeof c.delta === 'object' && !Array.isArray(c.delta)) || typeof c?.finish_reason === 'string')) {
    const token = obj.choices.some((c) => {
      const delta = c?.delta;
      return [delta?.content, delta?.refusal, delta?.reasoning_content].some((v) =>
        typeof v === 'string' && v.length > 0) || delta?.tool_calls?.length > 0 || !!delta?.function_call;
    });
    return { valid: true, token };
  }
  return null;
}

// Parse incrementally across transport boundaries, including split UTF-8
// and CRLF. Observe the first token independently of role/finish-only frames.
function streamProbe(wire, onToken) {
  const decoder = new TextDecoder();
  let pending = '';
  let data = [];
  let skipLF = false;
  let sawToken = false;
  const inspect = (result) => {
    if (result?.token && !sawToken) {
      sawToken = true;
      onToken();
    }
    return result;
  };
  return (value) => {
    let decoded = decoder.decode(value, { stream: true });
    if (skipLF && decoded.length) {
      if (decoded.startsWith('\n')) decoded = decoded.slice(1);
      skipLF = false;
    }
    pending += decoded;
    // A few providers return an ordinary JSON error even for streaming.
    if (pending.trimStart().startsWith('{')) {
      const parsed = classifyStreamData(pending.trim(), wire);
      if (parsed?.error) return parsed;
    }
    let first = null;
    for (;;) {
      const end = pending.search(/[\r\n]/);
      if (end === -1) return first;
      const cr = pending[end] === '\r';
      const skip = cr && pending[end + 1] === '\n' ? 2 : 1;
      skipLF = cr && end === pending.length - 1;
      const line = pending.slice(0, end);
      pending = pending.slice(end + skip);
      if (line === '') {
        const result = data.length ? classifyStreamData(data.join('\n'), wire) : null;
        data = [];
        if (result) {
          first ??= result;
          // Once a terminating/error event precedes any valid answer,
          // a later chunk cannot turn that arm into a winner.
          if (first.empty || first.error) return first;
          inspect(result);
        }
      } else if (line === 'data' || line.startsWith('data:')) {
        data.push(line.slice(5).replace(/^ /, ''));
      }
    }
  };
}

function cancelReader(reader, reason) {
  if (!reader) return;
  // cancel() resolves any pending read. Never wait for the provider's
  // cancellation promise before returning the winning response.
  void reader.cancel(reason).catch(() => {});
  try { reader.releaseLock(); } catch {}
}

// Replays exactly the bytes buffered while probing, then pipes the winning
// stream. No speculative bytes are ever written to the client.
function prependChunks(chunks, reader, onComplete, onAbort, onChunk) {
  let index = 0;
  const release = () => {
    try { reader.releaseLock(); } catch {}
  };
  return new ReadableStream({
    async pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(chunks[index++]);
        return;
      }
      try {
        const { value, done } = await reader.read();
        if (done) {
          release();
          onComplete();
          controller.close();
        } else if (value?.length) {
          onChunk(value);
          controller.enqueue(value);
        }
      } catch (error) {
        release();
        onAbort();
        controller.error(error);
      }
    },
    cancel(reason) {
      onAbort();
      cancelReader(reader, reason);
    },
  });
}

// A translator may stop at [DONE] before the raw stream reaches EOF, or
// hold its generator in a pending read when the consumer cancels. In both
// cases release the underlying winner rather than waiting for its timeout.
function translatedStream(stream, finish, abort) {
  const reader = stream.getReader();
  return new ReadableStream({
    async pull(controller) {
      try {
        const { value, done } = await reader.read();
        if (done) {
          reader.releaseLock();
          finish();
          controller.close();
        } else {
          controller.enqueue(value);
        }
      } catch (error) {
        cancelReader(reader);
        abort();
        controller.error(error);
      }
    },
    cancel(reason) {
      abort();
      cancelReader(reader, reason);
    },
  });
}

function canHedge(payload, needsTools) {
  // Only read-like plain inference requests. Tool invocation/results and
  // provider-specific mutable request extensions are deliberately excluded.
  if (needsTools || payload.functions?.length || payload.function_call != null ||
      payload.store === true || payload.background === true ||
      payload.n > 1 || payload.previous_response_id != null) return false;
  return Array.isArray(payload.messages) && payload.messages.every((msg) =>
    msg && ['system', 'developer', 'user', 'assistant'].includes(msg.role) &&
    !msg.tool_calls?.length && !msg.function_call &&
    (!Array.isArray(msg.content) || !msg.content.some((part) =>
      ['tool_use', 'tool_result'].includes(part?.type))));
}

function countContentChars(value) {
  if (typeof value === 'string') return value.length;
  if (Array.isArray(value)) {
    let total = 0;
    for (const block of value) {
      if (typeof block === 'string') total += block.length;
      else if (block && typeof block === 'object') {
        if (typeof block.text === 'string') total += block.text.length;
        else total += JSON.stringify(block).length;
      }
    }
    return total;
  }
  if (value && typeof value === 'object') return JSON.stringify(value).length;
  return 0;
}

function estimateInputTokens(body) {
  let chars = countContentChars(body.system);
  if (Array.isArray(body.messages)) {
    for (const msg of body.messages) {
      if (!msg || typeof msg !== 'object') continue;
      chars += countContentChars(msg.content);
      if (msg.tool_calls) chars += JSON.stringify(msg.tool_calls).length;
    }
  }
  if (Array.isArray(body.tools) && body.tools.length > 0) {
    chars += JSON.stringify(body.tools).length;
  }
  return Math.ceil(chars / 4);
}

/** Parse a Retry-After header (integer seconds or HTTP date) into cooldown ms. */
export function parseRetryAfter(headerValue, nowMs = Date.now()) {
  if (headerValue === null || headerValue === undefined) return DEFAULT_COOLDOWN_MS;
  const raw = String(headerValue).trim();
  if (raw === '') return DEFAULT_COOLDOWN_MS;
  if (/^\d+$/.test(raw)) {
    const ms = Number(raw) * 1000;
    return Number.isFinite(ms) ? Math.max(ms, MIN_COOLDOWN_MS) : DEFAULT_COOLDOWN_MS;
  }
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_COOLDOWN_MS;
  return Math.max(parsed - nowMs, MIN_COOLDOWN_MS);
}

/** Build a canonical OpenAI Chat Completions request body for the target upstream model. */
function toCanonicalRequest(payload, model, clientApi, isStream) {
  const base = clientApi === 'anthropic'
    ? anthropicToOpenAI(payload, model)
    : { ...payload, model };

  if (isStream) {
    base.stream = true;
    base.stream_options = base.stream_options && typeof base.stream_options === 'object'
      ? { ...base.stream_options, include_usage: true }
      : { include_usage: true };
  } else {
    base.stream = false;
    delete base.stream_options;
  }
  return base;
}

/** Create a streaming + tool-calling + vision multi-provider failover router. */
export function createProxyRouter({
  request = fetch,
  env = process.env,
  store = null,
  timeout = 30000,
  hedgeAfterMs = 0,
  now = Date.now,
  strategy = 'order',
  capabilities = {},
  customProviders = {},
  authToken = '',
  failureThreshold = 3,
  breakerCooldownMs = DEFAULT_COOLDOWN_MS,
  breakerMaxCooldownMs = 15 * 60 * 1000,
} = {}) {
  if (!VALID_STRATEGIES.has(strategy)) {
    throw new Error(`Invalid strategy: expected "order" or "fastest".`);
  }
  if (!Number.isInteger(hedgeAfterMs) || hedgeAfterMs < 0 || hedgeAfterMs > 300000) {
    throw new Error('hedgeAfterMs must be an integer between 0 and 300000.');
  }
  if (!Number.isSafeInteger(failureThreshold) || failureThreshold < 1 ||
      !Number.isFinite(breakerCooldownMs) || breakerCooldownMs < MIN_COOLDOWN_MS ||
      !Number.isFinite(breakerMaxCooldownMs) || breakerMaxCooldownMs < breakerCooldownMs) {
    throw new Error('Invalid circuit breaker configuration.');
  }
  const breaker = store?.acquireCircuit ? store : createStateStore({ now });
  const breakerOptions = { threshold: failureThreshold, baseMs: breakerCooldownMs, maxMs: breakerMaxCooldownMs };
  const circuitKeys = new Set();
  const blocked = new Map();
  const startedAtMs = now();
  const counters = {
    requests: 0,
    succeeded: 0,
    failed: 0,
    failovers: 0,
    hedged: 0,
    hedgeWins: 0,
    hedgeAborts: 0,
    byProvider: new Map(),
  };

  const ensureProviderStat = (source) => {
    let entry = counters.byProvider.get(source);
    if (!entry) {
      entry = { requests: 0, succeeded: 0, failed: 0 };
      counters.byProvider.set(source, entry);
    }
    return entry;
  };

  const redact = (text) => redactSecrets(text, env, customProviders, authToken);

  function getStats(configuredSources = [], configuredModels = []) {
    const snap = store?.snapshot?.() ?? {};
    const latency = snap.latency && typeof snap.latency === 'object' ? snap.latency : {};
    const ttft = snap.ttft && typeof snap.ttft === 'object' ? snap.ttft : {};
    const cooldowns = snap.cooldowns && typeof snap.cooldowns === 'object' ? snap.cooldowns : {};
    const nowMs = now();
    const sources = new Set([
      ...configuredSources,
      ...counters.byProvider.keys(),
      ...Object.keys(cooldowns),
    ]);
    const by_provider = {};
    for (const source of sources) {
      const stat = counters.byProvider.get(source) ?? { requests: 0, succeeded: 0, failed: 0 };
      const lat = Object.hasOwn(latency, source) ? latency[source] : null;
      by_provider[source] = {
        requests: stat.requests,
        succeeded: stat.succeeded,
        failed: stat.failed,
        cooled_down: isCooling(store, blocked, source, source, nowMs),
        ewma_ms: typeof lat?.ewma === 'number' && Number.isFinite(lat.ewma) ? lat.ewma : null,
        samples: typeof lat?.samples === 'number' && Number.isFinite(lat.samples) ? lat.samples : 0,
        ttftMs: Object.hasOwn(ttft, source) ? ttft[source]?.ewma ?? null : null,
        ttftSamples: Object.hasOwn(ttft, source) ? ttft[source]?.samples ?? 0 : 0,
      };
    }
    const circuits = { closed: 0, open: 0, halfOpen: 0 };
    for (const key of new Set([...configuredSources, ...configuredModels, ...circuitKeys].filter(isSafeKey))) {
      circuits[breaker.circuitStatus(key)]++;
    }
    return {
      circuits,
      uptime_ms: Math.max(0, nowMs - startedAtMs),
      strategy,
      requests: counters.requests,
      succeeded: counters.succeeded,
      failed: counters.failed,
      failovers: counters.failovers,
      hedged: counters.hedged,
      hedgeWins: counters.hedgeWins,
      hedgeAborts: counters.hedgeAborts,
      by_provider,
      active_cooldowns: cooldowns,
    };
  }

  async function route(
    models,
    payload,
    { clientApi = 'openai', clientModel = '', stream = false, signal } = {},
  ) {
    counters.requests += 1;
    try {
      if (!Array.isArray(models) || models.length === 0) {
        throw makeHttpError('Provide at least one model ID.', 400, 'no_models');
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw makeHttpError('Expected a JSON object request payload.', 400, 'invalid_request');
      }
      if (clientApi !== 'openai' && clientApi !== 'anthropic') {
        throw makeHttpError(`Unsupported client API: ${clientApi}`, 400, 'invalid_client_api');
      }

      const parsedPlan = [...new Set(models)].map((rawId) => {
        let parsed;
        try {
          parsed = parseAnyModelId(rawId, customProviders);
        } catch (err) {
          throw makeHttpError(err?.message || 'Invalid model ID.', 400, 'invalid_model');
        }
        if (!parsed.provider.local && !resolveProviderKey(parsed, env)) {
          throw makeHttpError(
            `Missing API key for ${parsed.source} (${parsed.provider.keyEnv}).`,
            400,
            'missing_api_key',
          );
        }
        return parsed;
      });

      const needsTools = requestNeedsTools(payload);
      const needsVision = requestNeedsVision(payload);
      const capablePlan = parsedPlan.filter((entry) => {
        const cap = capabilities && Object.hasOwn(capabilities, entry.id) ? capabilities[entry.id] : null;
        if (needsTools && cap?.tools === false) return false;
        if (needsVision && cap?.vision === false) return false;
        return true;
      });
      if (capablePlan.length === 0) {
        throw makeHttpError(
          'No configured model supports the requested capabilities.',
          400,
          'no_capable_model',
        );
      }

      const plan = sortByStrategy(capablePlan, strategy, store);
      for (const { source, id } of plan) {
        circuitKeys.add(source);
        circuitKeys.add(id);
      }
      const isStream = Boolean(stream || payload.stream === true);
      const attempts = [];
      let triedUpstream = false;

      const circuitAttempt = (source, id, sourcePermit, modelPermit) => {
        const retryFailure = (reason, retryHeader = null) => {
          const retryAfterMs = retryHeader == null ? 0 : parseRetryAfter(retryHeader, now());
          breaker.failCircuit(modelPermit, { ...breakerOptions, retryAfterMs });
          if (sourcePermit.probe) breaker.failCircuit(sourcePermit, { ...breakerOptions, retryAfterMs });
          store?.recordError?.(id, reason);
          store?.flush?.();
        };
        const succeed = () => {
          breaker.succeedCircuit(modelPermit);
          breaker.succeedCircuit(sourcePermit);
        };
        const handleRefusal = (source, id, kind, status, retryAfterHeader) => {
          const reason = `${source}${kind}${status || 'without a valid code'}`;
          if (status === 429) {
            const retryAfterMs = parseRetryAfter(retryAfterHeader, now());
            breaker.failCircuit(sourcePermit, { ...breakerOptions, retryAfterMs, rateLimit: true, reason });
            if (modelPermit.probe) breaker.failCircuit(modelPermit, { ...breakerOptions, retryAfterMs });
            if (breaker !== store) {
              // Preserve the historical cooldown API for injected legacy stores.
              blocked.set(source, Math.max(now() + retryAfterMs, blocked.get(source) ?? 0));
              store?.recordCooldown?.(source, retryAfterMs, reason);
            }
            store?.recordError?.(id, reason);
            store?.flush?.();
            attempts.push(reason);
            return;
          }
          if (status === 408 || status >= 500) {
            retryFailure(reason, retryAfterHeader);
            attempts.push(reason);
            return;
          }
          throw makeHttpError(
            redact(reason),
            status >= 400 && status < 600 ? status : 502,
            status === 401 || status === 403 ? 'authentication_error' : 'upstream_error',
          );
        };

        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          breaker.releaseCircuit(modelPermit);
          breaker.releaseCircuit(sourcePermit);
        };
        return { retryFailure, succeed, handleRefusal, release };
      };
      // Acquire only for a candidate actually selected for launch.
      const reserveCandidate = (entry) => {
        const { source, id } = entry;
        if (isCooling(store, blocked, source, id, now())) {
          attempts.push(`${source} cooling down`);
          return null;
        }
        const sourcePermit = breaker.acquireCircuit(source);
        if (!sourcePermit) {
          attempts.push(`${source} circuit unavailable`);
          return null;
        }
        const modelPermit = breaker.acquireCircuit(id);
        if (!modelPermit) {
          breaker.releaseCircuit(sourcePermit);
          attempts.push(`${source} circuit unavailable`);
          return null;
        }
        return circuitAttempt(source, id, sourcePermit, modelPermit);
      };

      if (isStream) {
        // This queue is shared by both attempts, so the speculative candidate
        // cannot be retried later and cooldowns are checked at launch time.
        let nextIndex = 0;
        const nextCandidate = () => {
          while (nextIndex < plan.length) {
            const entry = plan[nextIndex++];
            const circuit = reserveCandidate(entry);
            if (circuit) return { entry, circuit };
          }
          return null;
        };
        const hasCandidate = () => plan.slice(nextIndex).some((entry) =>
          !isCooling(store, blocked, entry.source, entry.id, now()));
        const startAttempt = ({ entry, circuit }, speculative = false) => {
          const { retryFailure, handleRefusal } = circuit;
          const { source, model, id, provider } = entry;
          const pStat = ensureProviderStat(source);
          pStat.requests += 1;
          if (triedUpstream && !speculative) counters.failovers += 1;
          triedUpstream = true;
          const controller = new AbortController();
          const reqSignal = AbortSignal.any([
            controller.signal, AbortSignal.timeout(timeout), ...(signal ? [signal] : []),
          ]);
          const startedAt = performance.now();
          let reader;
          const releaseOnAbort = () => cancelReader(reader);
          reqSignal.addEventListener('abort', releaseOnAbort, { once: true });
          const cleanup = () => reqSignal.removeEventListener('abort', releaseOnAbort);
          const attempt = { controller, entry, pStat, circuit, outcome: null };
          const failure = (reason) => {
            pStat.failed += 1;
            retryFailure(reason);
            attempts.push(`${source} ${reason}`);
            return { kind: 'failed' };
          };
          const run = async () => {
            try {
              const canonical = toCanonicalRequest(payload, model, clientApi, true);
              const upstreamBody = provider.wire === 'gemini'
                ? openAIToGeminiRequest(canonical, model)
                : canonical;
              // Abort promptly even if a request adapter returns a late response.
              // The late response must not leave an unconsumed body.
              const responsePromise = Promise.resolve(request(resolveChatUrl(entry, true), {
                method: 'POST', redirect: 'error', headers: resolveHeaders(entry, env),
                body: JSON.stringify(upstreamBody), signal: reqSignal,
              })).then((res) => {
                if (reqSignal.aborted) void res.body?.cancel?.().catch(() => {});
                return res;
              });
              let removeAbort;
              const aborted = new Promise((_, reject) => {
                const abort = () => reject(reqSignal.reason);
                if (reqSignal.aborted) abort();
                else reqSignal.addEventListener('abort', abort, { once: true });
                removeAbort = () => reqSignal.removeEventListener('abort', abort);
              });
              let res;
              try { res = await Promise.race([responsePromise, aborted]); }
              finally { removeAbort(); }
              reqSignal.throwIfAborted();
              if (!res.ok) {
                pStat.failed += 1;
                void res.body?.cancel?.().catch(() => {});
                handleRefusal(source, id, ' HTTP ', res.status, res.headers?.get?.('retry-after'));
                return { kind: 'failed' };
              }
              if (!res.body) return failure('unreadable answer');

              reader = res.body.getReader();
              let ttft = null;
              let onCommittedToken = null;
              const probe = streamProbe(provider.wire, () => {
                ttft = performance.now() - startedAt;
                onCommittedToken?.(ttft);
              });
              const chunks = [];
              let bufferedBytes = 0;
              for (;;) {
                const { done, value } = await reader.read();
                reqSignal.throwIfAborted();
                if (done) return failure('empty stream');
                if (!value?.length) continue;
                chunks.push(value);
                bufferedBytes += value.byteLength;
                const immediate = probe(value);
                if (immediate?.empty) return failure('empty stream');
                if (immediate?.error) {
                  pStat.failed += 1;
                  const status = normalizeStatusCode(immediate.error.code);
                  if (status === 0 || status === 408 || status >= 500) {
                    const reason = `${source} stream error ${status || 'before content'}`;
                    retryFailure(reason, res.headers?.get?.('retry-after'));
                    attempts.push(reason);
                  } else {
                    handleRefusal(source, id, ' error ', status, res.headers?.get?.('retry-after'));
                  }
                  return { kind: 'failed' };
                }
                if (immediate?.valid) {
                  return {
                    kind: 'ready', reader, chunks, startedAt,
                    recordToken: (callback) => {
                      onCommittedToken = callback;
                      if (ttft !== null) callback(ttft);
                    },
                    onChunk: (chunk) => {
                      // Keep the optional token probe bounded even if a
                      // committed stream never emits a recognizable token.
                      bufferedBytes += chunk.byteLength;
                      if (ttft === null && bufferedBytes <= MAX_BODY_BYTES) probe(chunk);
                    },
                    cleanup, aborted: () => reqSignal.aborted,
                    abort: () => controller.abort(),
                  };
                }
                if (bufferedBytes > MAX_BODY_BYTES) return failure('unreadable answer');
              }
            } catch (error) {
              if (controller.signal.aborted) return { kind: 'cancelled' };
              if (signal?.aborted) return { kind: 'fatal', error: makeHttpError('Request aborted.', 499, 'aborted') };
              if (error?.code === 'authentication_error' || error?.code === 'upstream_error') return { kind: 'fatal', error };
              return failure('network failure');
            }
          };
          attempt.promise = run().then((outcome) => {
            if (outcome.kind !== 'ready' || controller.signal.aborted || signal?.aborted) {
              circuit.release();
              cleanup();
              cancelReader(reader);
            }
            attempt.outcome = outcome;
            return { attempt, outcome };
          });
          return attempt;
        };
        const stopAttempt = (attempt, countHedgeAbort = false) => {
          if (!attempt || (attempt.outcome && attempt.outcome.kind !== 'ready')) return;
          if (countHedgeAbort) counters.hedgeAborts += 1;
          attempt.controller.abort();
          attempt.circuit.release();
        };
        const commit = ({ attempt, outcome }) => {
          const { source, model, id, provider } = attempt.entry;
          const outModel = clientModel || id;
          attempt.circuit.succeed();
          attempt.circuit.release();
          store?.flush?.();
          outcome.recordToken((ttft) => {
            store?.recordTtft?.(id, ttft);
            store?.recordTtft?.(source, ttft);
            store?.flush?.();
          });
          attempt.pStat.succeeded += 1;
          counters.succeeded += 1;
          let finished = false;
          let rawEnded = false;
          const finish = () => {
            if (finished || outcome.aborted()) return;
            finished = true;
            // Keep the abort listener until a translated stream is done:
            // finish() can be reached before its source reader is exhausted.
            const elapsed = Math.max(0, performance.now() - outcome.startedAt);
            store?.recordLatency?.(id, elapsed);
            store?.recordLatency?.(source, elapsed);
            store?.flush?.();
          };
          const abort = () => {
            outcome.abort();
            outcome.cleanup();
          };
          const replayStream = prependChunks(outcome.chunks, outcome.reader, () => {
            rawEnded = true;
            finish();
            outcome.cleanup();
          }, abort, outcome.onChunk);
          const openAIStream = provider.wire === 'gemini'
            ? sseTextStream(geminiSSEToOpenAI(replayStream, outModel))
            : replayStream;
          const outStream = clientApi === 'anthropic'
            ? sseTextStream(anthropicEventsFromOpenAI(openAIStream, outModel))
            : openAIStream;
          return {
            source, model, wire: provider.wire, status: 200,
            stream: outStream === replayStream ? replayStream : translatedStream(outStream, () => {
              finish();
              if (!rawEnded) abort();
            }, abort),
            attempts,
          };
        };

        // At most one speculative attempt per client request. Remaining
        // candidates, if both attempts fail, use ordinary sequential failover.
        let mayHedge = hedgeAfterMs > 0 && hedgeAfterMs < timeout && canHedge(payload, needsTools);
        for (let entry; (entry = nextCandidate());) {
          if (signal?.aborted) {
            entry.circuit.release();
            throw makeHttpError('Request aborted.', 499, 'aborted');
          }
          const primary = startAttempt(entry);
          let first;
          let secondary;
          if (mayHedge && hasCandidate()) {
            let timer;
            try {
              first = await Promise.race([
                primary.promise,
                new Promise((resolve) => { timer = setTimeout(() => resolve(null), hedgeAfterMs); }),
              ]);
            } finally { clearTimeout(timer); }
            if (!first) {
              const backup = nextCandidate();
              if (backup && !signal?.aborted) {
                mayHedge = false;
                counters.hedged += 1;
                secondary = startAttempt(backup, true);
              } else if (backup) backup.circuit.release();
            }
          }
          first ??= secondary
            ? await Promise.race([primary.promise, secondary.promise])
            : await primary.promise;
          const other = first.attempt === primary ? secondary : primary;
          if (signal?.aborted) {
            stopAttempt(primary);
            stopAttempt(secondary);
            throw makeHttpError('Request aborted.', 499, 'aborted');
          }
          if (first.outcome.kind === 'fatal') {
            stopAttempt(other);
            throw first.outcome.error;
          }
          if (first.outcome.kind === 'ready') {
            if (secondary) {
              if (first.attempt === secondary) counters.hedgeWins += 1;
              stopAttempt(other, true);
            }
            return commit(first);
          }
          if (secondary) {
            // A retryable failure in one arm must not discard the live arm.
            const last = await other.promise;
            if (signal?.aborted) {
              stopAttempt(other);
              throw makeHttpError('Request aborted.', 499, 'aborted');
            }
            if (last.outcome.kind === 'fatal') throw last.outcome.error;
            if (last.outcome.kind === 'ready') {
              if (last.attempt === secondary) counters.hedgeWins += 1;
              return commit(last);
            }
          }
        }
        throw makeHttpError(
          redact(`No model answered: ${attempts.join(', ')}`),
          502,
          'all_providers_failed',
        );
      }

      for (const entry of plan) {
        const { source, model, id, provider } = entry;
        const circuit = reserveCandidate(entry);
        if (!circuit) continue;
        const { retryFailure, succeed, handleRefusal, release } = circuit;

        try {
          const pStat = ensureProviderStat(source);
          pStat.requests += 1;
          if (triedUpstream) counters.failovers += 1;
          triedUpstream = true;

          const canonical = toCanonicalRequest(payload, model, clientApi, isStream);
          const upstreamBody = provider.wire === 'gemini'
            ? openAIToGeminiRequest(canonical, model)
            : canonical;
          const url = resolveChatUrl(entry, isStream);
          const headers = resolveHeaders(entry, env);
          const reqSignal = signal
            ? AbortSignal.any([signal, AbortSignal.timeout(timeout)])
            : AbortSignal.timeout(timeout);

          const startedAt = performance.now();
          let res;
          try {
            res = await request(url, {
              method: 'POST',
              redirect: 'error',
              headers,
              body: JSON.stringify(upstreamBody),
              signal: reqSignal,
            });
          } catch {
            pStat.failed += 1;
            if (signal?.aborted) throw makeHttpError('Request aborted.', 499, 'aborted');
            retryFailure('network failure');
            attempts.push(`${source} network failure`);
            continue;
          }

          if (!res.ok) {
            pStat.failed += 1;
            void res.body?.cancel?.().catch(() => {});
            handleRefusal(source, id, ' HTTP ', res.status, res.headers?.get?.('retry-after'));
            continue;
          }

          const outModel = clientModel || id;

          let data;
          try {
            data = await res.json();
          } catch {
            pStat.failed += 1;
            if (signal?.aborted) throw makeHttpError('Request aborted.', 499, 'aborted');
            retryFailure('unreadable answer');
            attempts.push(`${source} unreadable answer`);
            continue;
          }

          let openAIResp;
          if (provider.wire === 'gemini') {
            if (data?.error) {
              pStat.failed += 1;
              const status = normalizeStatusCode(data.error.code);
              handleRefusal(source, id, ' error ', status, res.headers?.get?.('retry-after'));
              continue;
            }
            openAIResp = geminiToOpenAIResponse(data, outModel);
            if (openAIResp?.choices?.[0]?.finish_reason === 'content_filter') {
              pStat.failed += 1;
              throw makeHttpError('Provider declined the request.', 422, 'content_filter');
            }
          } else {
            const choice = data?.choices?.[0];
            if (choice?.message?.refusal || choice?.finish_reason === 'content_filter') {
              pStat.failed += 1;
              throw makeHttpError('Provider declined the request.', 422, 'content_filter');
            }
            const error = data?.error || choice?.error || (choice?.finish_reason === 'error' && {});
            if (error) {
              pStat.failed += 1;
              const status = normalizeStatusCode(error.code);
              handleRefusal(source, id, ' error ', status, res.headers?.get?.('retry-after'));
              continue;
            }
            openAIResp = data;
          }

          const elapsed = Math.max(0, performance.now() - startedAt);
          store?.recordLatency?.(id, elapsed);
          store?.recordLatency?.(source, elapsed);
          succeed();
          store?.flush?.();
          pStat.succeeded += 1;
          counters.succeeded += 1;

          const body = clientApi === 'anthropic'
            ? openAIToAnthropic(openAIResp, outModel)
            : openAIResp;

          return { source, model, wire: provider.wire, status: 200, body, attempts };
        } finally {
          release();
        }
      }

      throw makeHttpError(
        redact(`No model answered: ${attempts.join(', ')}`),
        502,
        'all_providers_failed',
      );
    } catch (err) {
      counters.failed += 1;
      throw err;
    }
  }

  route.stats = getStats;
  return route;
}

function buildServedModels(modelIds) {
  return modelIds.map((id) => {
    const slash = id.indexOf('/');
    const provider = slash === -1 ? 'unknown' : id.slice(0, slash);
    const name = slash === -1 ? id : id.slice(slash + 1);
    return { id, provider, display_name: name || id };
  });
}

function lookupAlias(name, aliases) {
  if (!aliases || typeof aliases !== 'object') return null;
  let list = null;
  if (isSafeKey(name) && Object.hasOwn(aliases, name)) {
    list = aliases[name];
  } else {
    const lower = name.toLowerCase();
    const match = Object.keys(aliases).find(
      (key) => isSafeKey(key) && key.toLowerCase() === lower,
    );
    if (match) {
      list = aliases[match];
    }
  }
  if (!Array.isArray(list)) return null;
  const cleaned = [...new Set(list.filter((m) => typeof m === 'string' && m.trim() !== '').map((m) => m.trim()))];
  return cleaned.length > 0 ? cleaned : null;
}

function selectModels(clientModel, configured, aliases = {}, customProviders = {}) {
  const requested = typeof clientModel === 'string' ? clientModel.trim() : '';
  if (requested) {
    const aliased = lookupAlias(requested, aliases);
    if (aliased) {
      return [...new Set([...aliased, ...configured])];
    }
    if (requested.toLowerCase() !== 'auto') {
      try {
        const parsed = parseAnyModelId(requested, customProviders);
        return [parsed.id, ...configured.filter((m) => m !== parsed.id)];
      } catch {
        // Unknown alias: fall through to configured model list order.
      }
    }
  }
  return [...configured];
}

async function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > maxBytes) {
    req.resume();
    throw makeHttpError('Request body too large.', 413, 'payload_too_large');
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      throw makeHttpError('Request body too large.', 413, 'payload_too_large');
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) {
    throw makeHttpError('Expected a JSON request body.', 400, 'invalid_json');
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw makeHttpError('Invalid JSON request body.', 400, 'invalid_json');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw makeHttpError('Expected a JSON object request body.', 400, 'invalid_json');
  }
  return parsed;
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function sendError(res, err, clientApi, env, customProviders = {}, authToken = '') {
  const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 600
    ? err.status
    : 500;
  const code = typeof err?.code === 'string' ? err.code : 'proxy_error';
  const message = redactSecrets(err?.message || 'Internal proxy error.', env, customProviders, authToken);
  const payload = clientApi === 'anthropic'
    ? anthropicError(code, message)
    : openAIError(message, code, code);
  const headers = status === 413 ? { Connection: 'close' } : {};
  if (!res.headersSent) sendJson(res, status, payload, headers);
  else res.end();
}

/** Create the local loopback HTTP proxy server (`fma serve`). */
export function createProxyServer({
  host = '127.0.0.1',
  port = 4141,
  models = [],
  request = fetch,
  env = process.env,
  store = null,
  timeout = 30000,
  hedgeAfterMs = 0,
  now = Date.now,
  strategy = 'order',
  aliases = {},
  capabilities = {},
  customProviders = {},
  authToken = '',
  failureThreshold = 3,
  breakerCooldownMs = DEFAULT_COOLDOWN_MS,
  breakerMaxCooldownMs = 15 * 60 * 1000,
} = {}) {
  const token = typeof authToken === 'string' ? authToken : '';
  const configuredModels = [...new Set(models.filter((m) => typeof m === 'string' && m.trim() !== '').map((m) => m.trim()))];
  const configuredSources = [...new Set(configuredModels.map((m) => {
    const slash = m.indexOf('/');
    return slash > 0 ? m.slice(0, slash) : '';
  }).filter(Boolean))];
  const servedModels = buildServedModels(configuredModels);
  const route = createProxyRouter({
    request,
    env,
    store,
    timeout,
    hedgeAfterMs,
    now,
    strategy,
    capabilities,
    customProviders,
    authToken: token,
    failureThreshold,
    breakerCooldownMs,
    breakerMaxCooldownMs,
  });
  let boundUrl = `http://${host}:${port}`;

  const server = createServer(async (req, res) => {
    const method = req.method || 'GET';
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const isAnthropicHeader = req.headers['x-api-key'] !== undefined;
    const defaultClientApi = isAnthropicHeader ? 'anthropic' : 'openai';
    const authed = isAuthorized(req, token);

    if (method === 'GET' && url.pathname === '/health') {
      if (token && !authed) {
        sendJson(res, 200, { ok: true });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        host,
        models: configuredModels,
        providers: providerStatus(env),
      });
      return;
    }

    if (token && (url.pathname === '/stats' || url.pathname.startsWith('/v1/'))) {
      if (!authed) {
        sendError(
          res,
          makeHttpError('Unauthorized.', 401, 'authentication_error'),
          defaultClientApi,
          env,
          customProviders,
          token,
        );
        return;
      }
    }

    if (method === 'GET' && url.pathname === '/stats') {
      sendJson(res, 200, route.stats(configuredSources, configuredModels));
      return;
    }

    if (method === 'GET' && url.pathname === '/v1/models') {
      const list = isAnthropicHeader
        ? anthropicModelList(servedModels)
        : openAIModelList(servedModels);
      sendJson(res, 200, list);
      return;
    }

    if (method === 'POST' && url.pathname === '/v1/messages/count_tokens') {
      try {
        const body = await readJsonBody(req);
        sendJson(res, 200, { input_tokens: estimateInputTokens(body) });
      } catch (err) {
        sendError(res, err, 'anthropic', env, customProviders, token);
      }
      return;
    }

    const isChat = method === 'POST' && url.pathname === '/v1/chat/completions';
    const isMessages = method === 'POST' && url.pathname === '/v1/messages';

    if (!isChat && !isMessages) {
      sendError(
        res,
        makeHttpError(`Not found: ${method} ${url.pathname}`, 404, 'not_found'),
        defaultClientApi,
        env,
        customProviders,
        token,
      );
      return;
    }

    const clientApi = isMessages ? 'anthropic' : 'openai';
    const controller = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.on('close', onClose);

    try {
      const body = await readJsonBody(req);
      const clientModel = typeof body.model === 'string' ? body.model : '';
      const selected = selectModels(clientModel, configuredModels, aliases, customProviders);
      const isStream = body.stream === true;
      const result = await route(selected, body, {
        clientApi,
        clientModel,
        stream: isStream,
        signal: controller.signal,
      });

      const metaHeaders = {
        'X-FMA-Provider': result.source,
        'X-FMA-Model': result.model,
      };

      if (!isStream) {
        sendJson(res, 200, result.body, metaHeaders);
        return;
      }

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        ...metaHeaders,
      });

      const reader = result.stream.getReader();
      try {
        for (;;) {
          if (controller.signal.aborted || res.destroyed) {
            await reader.cancel().catch(() => {});
            break;
          }
          const { value, done } = await reader.read();
          if (done) break;
          if (value && value.length > 0) res.write(value);
        }
      } finally {
        reader.releaseLock();
      }
      if (!res.writableEnded) res.end();
    } catch (err) {
      sendError(res, err, clientApi, env, customProviders, token);
    } finally {
      res.off('close', onClose);
    }
  });

  async function listen() {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve();
      });
    });
    const addr = server.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : port;
    const actualHost = typeof addr === 'object' && addr ? addr.address : host;
    const displayHost = actualHost.includes(':') ? `[${actualHost}]` : actualHost;
    boundUrl = `http://${displayHost}:${actualPort}`;
    return { host: actualHost, port: actualPort, url: boundUrl };
  }

  async function close() {
    store?.flush?.();
    if (!server.listening) return;
    server.closeAllConnections?.();
    await new Promise((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }

  return {
    server,
    listen,
    close,
    get url() {
      return boundUrl;
    },
  };
}
