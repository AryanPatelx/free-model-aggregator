// Zero-dependency config loader, validator, alias resolver, and init helper (pure ESM).
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { listProviderIds } from './adapters.mjs';

const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const FORBIDDEN_SECRET_KEYS = new Set(['apikey', 'api_key', 'token', 'secret', 'authorization']);
const ENV_NAME_RE = /^[A-Z][A-Z0-9_]*$/;
const PROVIDER_ID_RE = /^[a-z][a-z0-9_-]*$/;
const BUILTIN_PROVIDER_IDS = new Set(listProviderIds());
const VALID_STRATEGIES = new Set(['order', 'fastest']);
const MIN_TIMEOUT = 1000;
const MAX_TIMEOUT = 300000;
const DEFAULT_TIMEOUT = 30000;
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 4141;
const DEFAULT_STRATEGY = 'order';
const FAST_MODEL_RE = /^(groq|cerebras)\/|-(flash|mini|haiku|fast|instant|lite)(?:[:/-]|$)|(?:^|[/:_-])(flash|mini|haiku|fast|instant|lite)(?:[:/-]|$)/i;
const CODING_MODEL_RE = /(coder|codestral|deepseek|sonnet|code)(?:[:/-]|$)/i;

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function checkForbiddenKeys(value, path = 'config', seen = new Set()) {
  if (value === null || typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      checkForbiddenKeys(value[i], `${path}[${i}]`, seen);
    }
    return;
  }
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) {
      throw new Error(`Forbidden key "${key}" at ${path}.`);
    }
    if (FORBIDDEN_SECRET_KEYS.has(key.toLowerCase())) {
      throw new Error(
        `Forbidden secret field "${key}" at ${path}. Use keyEnv with an environment variable name instead.`
      );
    }
    checkForbiddenKeys(value[key], `${path}.${key}`, seen);
  }
}

function normalizeStringList(values, label, { allowEmpty = true } = {}) {
  if (!Array.isArray(values)) {
    throw new Error(`${label} must be an array of strings.`);
  }
  const out = [];
  const seen = new Set();
  for (const item of values) {
    if (typeof item !== 'string') {
      throw new Error(`${label} entries must be non-empty strings.`);
    }
    const trimmed = item.trim();
    if (!trimmed) {
      throw new Error(`${label} entries must be non-empty strings.`);
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  if (!allowEmpty && out.length === 0) {
    throw new Error(`${label} must be a non-empty array of strings.`);
  }
  return out;
}

function hasRawUserinfo(rawUrl) {
  const afterScheme = rawUrl.slice(rawUrl.indexOf('://') + 3);
  const stop = afterScheme.search(/[/?#]/);
  const authority = stop === -1 ? afterScheme : afterScheme.slice(0, stop);
  return authority.includes('@');
}

function normalizeBaseUrl(rawBase, id) {
  if (typeof rawBase !== 'string' || !rawBase.trim()) {
    throw new Error(`Custom provider "${id}" base must be a non-empty URL string.`);
  }
  const trimmed = rawBase.trim();
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Custom provider "${id}" has invalid base URL.`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Custom provider "${id}" base URL must use http: or https:.`);
  }
  if (parsed.username || parsed.password || hasRawUserinfo(trimmed)) {
    throw new Error(`Custom provider "${id}" base URL must not contain embedded credentials.`);
  }
  if (parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) {
    throw new Error(`Custom provider "${id}" must use https: for non-loopback hosts.`);
  }
  return {
    base: parsed.href.replace(/\/+$/, ''),
    hostname: parsed.hostname,
  };
}

export function isLoopbackHost(host) {
  if (typeof host !== 'string') return false;
  const h = host.trim().toLowerCase();
  if (h === 'localhost' || h === '::1' || h === '[::1]') return true;
  const parts = h.split('.');
  if (parts.length !== 4 || parts[0] !== '127') return false;
  return parts.every((p) => /^(0|[1-9]\d*)$/.test(p) && Number(p) <= 255);
}

export function validateConfig(raw) {
  if (!isPlainObject(raw)) {
    throw new Error('Config must be a JSON object.');
  }
  checkForbiddenKeys(raw);

  const models = raw.models === undefined ? [] : normalizeStringList(raw.models, 'models');

  const aliases = {};
  if (raw.aliases !== undefined) {
    if (!isPlainObject(raw.aliases)) {
      throw new Error('aliases must be an object mapping alias names to non-empty string arrays.');
    }
    for (const key of Object.keys(raw.aliases)) {
      const trimmedKey = key.trim();
      if (!trimmedKey || FORBIDDEN_PROTO_KEYS.has(trimmedKey)) {
        throw new Error(`Invalid alias name "${key}".`);
      }
      if (Object.hasOwn(aliases, trimmedKey)) {
        throw new Error(`Duplicate alias name "${trimmedKey}".`);
      }
      aliases[trimmedKey] = normalizeStringList(raw.aliases[key], `aliases.${trimmedKey}`, {
        allowEmpty: false,
      });
    }
  }

  const strategy = raw.strategy === undefined ? DEFAULT_STRATEGY : raw.strategy;
  if (typeof strategy !== 'string' || !VALID_STRATEGIES.has(strategy)) {
    throw new Error('strategy must be "order" or "fastest".');
  }

  const timeout = raw.timeout === undefined ? DEFAULT_TIMEOUT : raw.timeout;
  if (typeof timeout !== 'number' || !Number.isInteger(timeout) || timeout < MIN_TIMEOUT || timeout > MAX_TIMEOUT) {
    throw new Error(`timeout must be an integer between ${MIN_TIMEOUT} and ${MAX_TIMEOUT}.`);
  }

  const hedgeAfterMs = raw.hedgeAfterMs === undefined ? 0 : raw.hedgeAfterMs;
  if (!Number.isInteger(hedgeAfterMs) || hedgeAfterMs < 0 || hedgeAfterMs > MAX_TIMEOUT) {
    throw new Error(`hedgeAfterMs must be an integer between 0 and ${MAX_TIMEOUT}.`);
  }

  if (raw.failureThreshold !== undefined &&
      (!Number.isSafeInteger(raw.failureThreshold) || raw.failureThreshold < 1)) {
    throw new Error('failureThreshold must be a positive integer.');
  }

  const host = raw.host === undefined ? DEFAULT_HOST : (typeof raw.host === 'string' ? raw.host.trim() : '');
  if (!host) {
    throw new Error('host must be a non-empty string.');
  }

  const port = raw.port === undefined ? DEFAULT_PORT : raw.port;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('port must be an integer between 0 and 65535.');
  }

  const customProviders = {};
  if (raw.customProviders !== undefined) {
    if (!isPlainObject(raw.customProviders)) {
      throw new Error('customProviders must be an object.');
    }
    for (const id of Object.keys(raw.customProviders)) {
      if (!PROVIDER_ID_RE.test(id)) {
        throw new Error(`Invalid custom provider ID "${id}". Use lowercase letters, digits, "_" or "-".`);
      }
      if (BUILTIN_PROVIDER_IDS.has(id)) {
        throw new Error(`Custom provider "${id}" cannot shadow built-in provider.`);
      }
      const entry = raw.customProviders[id];
      if (!isPlainObject(entry)) {
        throw new Error(`Custom provider "${id}" must be an object.`);
      }
      if (entry.id !== undefined && entry.id !== id) {
        throw new Error(`Custom provider "${id}" has mismatched id "${entry.id}".`);
      }
      const name = entry.name === undefined ? id : (typeof entry.name === 'string' ? entry.name.trim() : '');
      if (!name) {
        throw new Error(`Custom provider "${id}" name must be a non-empty string.`);
      }
      const wire = entry.wire === undefined ? 'openai' : entry.wire;
      if (wire !== 'openai') {
        throw new Error(`Custom provider "${id}" wire must be "openai".`);
      }
      const { base, hostname } = normalizeBaseUrl(entry.base, id);
      if (entry.local !== undefined && typeof entry.local !== 'boolean') {
        throw new Error(`Custom provider "${id}" local must be a boolean.`);
      }
      const local = entry.local ?? isLoopbackHost(hostname);
      let keyEnv = null;
      if (entry.keyEnv !== undefined && entry.keyEnv !== null) {
        if (typeof entry.keyEnv !== 'string' || !ENV_NAME_RE.test(entry.keyEnv)) {
          throw new Error(`Custom provider "${id}" keyEnv must match /^[A-Z][A-Z0-9_]*$/.`);
        }
        keyEnv = entry.keyEnv;
      }
      customProviders[id] = { id, name, base, wire: 'openai', local, keyEnv };
    }
  }

  return { models, aliases, strategy, timeout, hedgeAfterMs, host, port, customProviders,
    ...(raw.failureThreshold === undefined ? {} : { failureThreshold: raw.failureThreshold }) };
}

export function resolveConfigPath({ explicit, cwd = process.cwd(), env = process.env } = {}) {
  const exp = typeof explicit === 'string' ? explicit.trim() : '';
  if (exp) return exp;
  const fromEnv = typeof env?.FMA_CONFIG_PATH === 'string' ? env.FMA_CONFIG_PATH.trim() : '';
  if (fromEnv) return fromEnv;
  const candidate = join(cwd, 'fma.json');
  return existsSync(candidate) ? candidate : null;
}

export function loadConfig(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new Error('Config path must be a non-empty string.');
  }
  let text;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new Error(`Failed to read config "${filePath}": ${err?.message ?? err}`, { cause: err });
  }
  let parsed;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (err) {
    throw new Error(`Invalid JSON in config "${filePath}": ${err?.message ?? err}`, { cause: err });
  }
  try {
    return validateConfig(parsed);
  } catch (err) {
    throw new Error(`Invalid config "${filePath}": ${err?.message ?? err}`, { cause: err });
  }
}

export function resolveAlias(modelName, config) {
  if (typeof modelName !== 'string') return null;
  const key = modelName.trim();
  if (!key || FORBIDDEN_PROTO_KEYS.has(key)) return null;
  const aliases = config?.aliases;
  if (!isPlainObject(aliases)) return null;
  if (Object.hasOwn(aliases, key) && Array.isArray(aliases[key])) {
    return [...aliases[key]];
  }
  const lower = key.toLowerCase();
  if (FORBIDDEN_PROTO_KEYS.has(lower)) return null;
  for (const name of Object.keys(aliases)) {
    if (!FORBIDDEN_PROTO_KEYS.has(name) && name.toLowerCase() === lower && Array.isArray(aliases[name])) {
      return [...aliases[name]];
    }
  }
  return null;
}

export function buildInitConfig({
  models = [],
  host = DEFAULT_HOST,
  port = DEFAULT_PORT,
  strategy = DEFAULT_STRATEGY,
  aliases = {},
  env = process.env,
} = {}) {
  void env;
  const cleanModels = normalizeStringList(models, 'models');
  const seedAliases = isPlainObject(aliases) ? { ...aliases } : aliases;
  if (isPlainObject(seedAliases) && cleanModels.length > 0) {
    if (!Object.hasOwn(seedAliases, 'auto')) {
      seedAliases.auto = [...cleanModels];
    }
    if (!Object.hasOwn(seedAliases, 'fast')) {
      const fast = cleanModels.filter((m) => FAST_MODEL_RE.test(m));
      if (fast.length > 0) seedAliases.fast = fast;
    }
    if (!Object.hasOwn(seedAliases, 'coding')) {
      const coding = cleanModels.filter((m) => CODING_MODEL_RE.test(m));
      if (coding.length > 0) seedAliases.coding = coding;
    }
  }

  const config = validateConfig({
    models: cleanModels,
    aliases: seedAliases,
    strategy,
    timeout: DEFAULT_TIMEOUT,
    hedgeAfterMs: 0,
    host,
    port,
    customProviders: {},
  });

  const urlHost = config.host.includes(':') && !config.host.startsWith('[') ? `[${config.host}]` : config.host;
  const baseUrl = `http://${urlHost}:${config.port}`;
  const openaiBaseUrl = `${baseUrl}/v1`;
  const defaultModel = Object.hasOwn(config.aliases, 'auto') ? 'auto' : (config.models[0] ?? 'auto');

  const snippets = {
    curl: `curl ${openaiBaseUrl}/chat/completions \\
  -H "Content-Type: application/json" \\
  -d '${JSON.stringify({ model: defaultModel, messages: [{ role: 'user', content: 'Hello' }] })}'`,
    cursor: `OpenAI API Base URL: ${openaiBaseUrl}
API Key: fma-local
Model: ${defaultModel}`,
    cline: JSON.stringify(
      {
        apiProvider: 'openai',
        openAiBaseUrl: openaiBaseUrl,
        openAiApiKey: 'fma-local',
        openAiModelId: defaultModel,
      },
      null,
      2
    ),
    opencode: JSON.stringify(
      {
        provider: {
          fma: {
            npm: '@ai-sdk/openai-compatible',
            name: 'Free Model Aggregator',
            options: { baseURL: openaiBaseUrl, apiKey: 'fma-local' },
            models: { [defaultModel]: { name: defaultModel } },
          },
        },
        model: `fma/${defaultModel}`,
      },
      null,
      2
    ),
    claudeCode: `ANTHROPIC_BASE_URL=${baseUrl} ANTHROPIC_API_KEY=fma-local ANTHROPIC_MODEL=${defaultModel} claude`,
  };

  return { config, snippets };
}
