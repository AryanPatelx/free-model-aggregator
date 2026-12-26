import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { listProviderIds } from './adapters.mjs';
import {
  buildInitConfig,
  isLoopbackHost,
  loadConfig,
  resolveAlias,
  resolveConfigPath,
  validateConfig,
} from './config.mjs';

test('isLoopbackHost accepts localhost, IPv6 loopback, and 127.x.x.x IPv4', () => {
  for (const host of ['127.0.0.1', '127.0.0.2', '127.255.255.254', 'localhost', 'LOCALHOST', '::1', '[::1]']) {
    assert.equal(isLoopbackHost(host), true, `expected loopback: ${host}`);
  }
  for (const host of ['0.0.0.0', '192.168.1.1', '127.0.0.256', '127.01.0.1', '127.0.0', 'example.com', '', null]) {
    assert.equal(isLoopbackHost(host), false, `expected non-loopback: ${host}`);
  }
});

test('validateConfig applies defaults and normalizes models', () => {
  const cfg = validateConfig({});
  assert.deepEqual(cfg, {
    models: [],
    aliases: {},
    strategy: 'order',
    timeout: 30000,
    hedgeAfterMs: 0,
    host: '127.0.0.1',
    port: 4141,
    customProviders: {},
  });

  const norm = validateConfig({
    models: ['  ollama/qwen2.5:7b ', 'groq/llama-3.3-70b-versatile', 'ollama/qwen2.5:7b'],
    strategy: 'fastest',
    timeout: 15000,
    host: ' 127.0.0.1 ',
    port: 0,
  });
  assert.deepEqual(norm.models, ['ollama/qwen2.5:7b', 'groq/llama-3.3-70b-versatile']);
  assert.equal(norm.strategy, 'fastest');
  assert.equal(norm.timeout, 15000);
  assert.equal(norm.host, '127.0.0.1');
  assert.equal(norm.port, 0);
});

test('validateConfig validates strategy, timeout, host, port, and models', () => {
  assert.throws(() => validateConfig(null), /JSON object/);
  assert.throws(() => validateConfig([]), /JSON object/);
  assert.throws(() => validateConfig({ models: 'ollama/a' }), /array/);
  assert.throws(() => validateConfig({ models: ['   '] }), /non-empty/);
  assert.throws(() => validateConfig({ strategy: 'random' }), /strategy/);
  assert.throws(() => validateConfig({ timeout: 999 }), /timeout/);
  assert.throws(() => validateConfig({ timeout: 300001 }), /timeout/);
  assert.throws(() => validateConfig({ timeout: 1500.5 }), /timeout/);
  assert.throws(() => validateConfig({ host: '  ' }), /host/);
  assert.throws(() => validateConfig({ port: -1 }), /port/);
  assert.throws(() => validateConfig({ port: 65536 }), /port/);
  assert.throws(() => validateConfig({ port: 41.4 }), /port/);
});

test('validateConfig and resolveAlias reject prototype pollution and normalize aliases', () => {
  const polluted = JSON.parse('{"aliases":{"__proto__":["ollama/a"]}}');
  assert.throws(() => validateConfig(polluted), /Forbidden key/);

  const ctorPolluted = JSON.parse('{"aliases":{"constructor":["ollama/a"]}}');
  assert.throws(() => validateConfig(ctorPolluted), /Forbidden key/);

  const protoPolluted = JSON.parse('{"prototype":{"x":1}}');
  assert.throws(() => validateConfig(protoPolluted), /Forbidden key/);

  assert.throws(() => validateConfig({ aliases: { empty: [] } }), /non-empty/);
  assert.throws(() => validateConfig({ aliases: { bad: [''] } }), /non-empty/);

  const cfg = validateConfig({
    aliases: {
      Auto: ['  ollama/a ', 'groq/b', 'ollama/a'],
      fast: ['groq/b'],
    },
  });
  assert.deepEqual(cfg.aliases.Auto, ['ollama/a', 'groq/b']);

  const hitExact = resolveAlias('Auto', cfg);
  assert.deepEqual(hitExact, ['ollama/a', 'groq/b']);
  hitExact.push('mutated');
  assert.deepEqual(cfg.aliases.Auto, ['ollama/a', 'groq/b']);

  assert.deepEqual(resolveAlias('auto', cfg), ['ollama/a', 'groq/b']);
  assert.deepEqual(resolveAlias('FAST', cfg), ['groq/b']);
  assert.equal(resolveAlias('__proto__', cfg), null);
  assert.equal(resolveAlias('constructor', cfg), null);
  assert.equal(resolveAlias('missing', cfg), null);
});

test('validateConfig rejects raw secret fields anywhere in config or customProviders', () => {
  for (const field of ['apiKey', 'api_key', 'token', 'secret', 'authorization', 'API_KEY', 'Authorization']) {
    assert.throws(() => validateConfig({ [field]: 'sk-live-123' }), /keyEnv/);
    assert.throws(
      () =>
        validateConfig({
          customProviders: {
            myllm: { base: 'https://api.example.com/v1', [field]: 'sk-live-123' },
          },
        }),
      /keyEnv/
    );
  }
});

test('validateConfig validates customProviders (loopback/https, creds, keyEnv, built-in shadowing)', () => {
  const cfg = validateConfig({
    customProviders: {
      localbox: { name: 'Local Box', base: 'http://127.0.0.1:8080/v1/' },
      remote_vllm: { base: 'https://llm.example.com/v1///', keyEnv: 'MY_VLLM_KEY' },
      ipv6box: { base: 'http://[::1]:9000/v1/' },
    },
  });

  assert.deepEqual(cfg.customProviders.localbox, {
    id: 'localbox',
    name: 'Local Box',
    base: 'http://127.0.0.1:8080/v1',
    wire: 'openai',
    local: true,
    keyEnv: null,
  });
  assert.deepEqual(cfg.customProviders.remote_vllm, {
    id: 'remote_vllm',
    name: 'remote_vllm',
    base: 'https://llm.example.com/v1',
    wire: 'openai',
    local: false,
    keyEnv: 'MY_VLLM_KEY',
  });
  assert.equal(cfg.customProviders.ipv6box.local, true);

  // Built-in provider shadowing rejected
  for (const id of listProviderIds()) {
    assert.throws(
      () => validateConfig({ customProviders: { [id]: { base: 'https://api.example.com/v1' } } }),
      /shadow built-in/
    );
  }

  // Embedded credentials rejected
  for (const badBase of [
    'https://user:pass@api.example.com/v1',
    'https://user@api.example.com/v1',
    'https://:pass@api.example.com/v1',
    'https://@api.example.com/v1',
  ]) {
    assert.throws(
      () => validateConfig({ customProviders: { custom: { base: badBase } } }),
      /embedded credentials/
    );
  }

  // Non-loopback HTTP and non-HTTP schemes rejected
  assert.throws(
    () => validateConfig({ customProviders: { custom: { base: 'http://api.example.com/v1' } } }),
    /https:/
  );
  assert.throws(
    () => validateConfig({ customProviders: { custom: { base: 'ftp://api.example.com/v1' } } }),
    /http: or https:/
  );

  // Wire and keyEnv validation
  assert.throws(
    () => validateConfig({ customProviders: { custom: { base: 'https://api.example.com/v1', wire: 'gemini' } } }),
    /openai/
  );
  for (const badKeyEnv of ['lower_key', '1KEY', 'BAD-KEY', '']) {
    assert.throws(
      () => validateConfig({ customProviders: { custom: { base: 'https://api.example.com/v1', keyEnv: badKeyEnv } } }),
      /keyEnv/
    );
  }

  // Mismatched id and bad provider id format
  assert.throws(
    () => validateConfig({ customProviders: { custom: { id: 'other', base: 'https://api.example.com/v1' } } }),
    /mismatched id/
  );
  assert.throws(
    () => validateConfig({ customProviders: { 'Bad/Id': { base: 'https://api.example.com/v1' } } }),
    /Invalid custom provider ID/
  );
});

test('resolveConfigPath respects explicit, env, cwd fma.json, and null fallback', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fma-config-'));
  try {
    assert.equal(resolveConfigPath({ cwd: dir, env: {} }), null);
    assert.equal(resolveConfigPath({ explicit: '/x/y.json', cwd: dir, env: { FMA_CONFIG_PATH: '/env.json' } }), '/x/y.json');
    assert.equal(resolveConfigPath({ cwd: dir, env: { FMA_CONFIG_PATH: '/env.json' } }), '/env.json');

    const localCfg = join(dir, 'fma.json');
    writeFileSync(localCfg, '{}', 'utf8');
    assert.equal(resolveConfigPath({ cwd: dir, env: {} }), localCfg);
    assert.equal(resolveConfigPath({ cwd: dir, env: { FMA_CONFIG_PATH: '/env.json' } }), '/env.json');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loadConfig strips BOM and reports contextual errors for missing, invalid JSON, and bad schema', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fma-load-'));
  try {
    const bomPath = join(dir, 'bom.json');
    writeFileSync(bomPath, '\uFEFF{"models":["ollama/llama3.2:3b"],"port":4242}', 'utf8');
    const cfg = loadConfig(bomPath);
    assert.deepEqual(cfg.models, ['ollama/llama3.2:3b']);
    assert.equal(cfg.port, 4242);

    const badJsonPath = join(dir, 'bad.json');
    writeFileSync(badJsonPath, '{broken', 'utf8');
    assert.throws(() => loadConfig(badJsonPath), /Invalid JSON.*bad\.json/);

    const badSchemaPath = join(dir, 'schema.json');
    writeFileSync(badSchemaPath, '{"apiKey":"sk-secret"}', 'utf8');
    assert.throws(() => loadConfig(badSchemaPath), /Invalid config.*schema\.json.*keyEnv/);

    const missingPath = join(dir, 'missing.json');
    assert.throws(() => loadConfig(missingPath), /Failed to read config.*missing\.json/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('buildInitConfig creates clean config, sensible aliases, snippets, and never embeds secrets', () => {
  const secretVal = 'sk-super-secret-value-999';
  const { config, snippets } = buildInitConfig({
    models: ['groq/llama-3.3-70b-versatile', 'openrouter/qwen/qwen3-coder:free', 'ollama/llama3.2:3b'],
    host: '::1',
    port: 4141,
    strategy: 'fastest',
    env: {
      GROQ_API_KEY: secretVal,
      OPENROUTER_API_KEY: secretVal,
      FMA_PROXY_TOKEN: secretVal,
    },
  });

  assert.equal(config.strategy, 'fastest');
  assert.equal(config.host, '::1');
  assert.deepEqual(config.aliases.auto, [
    'groq/llama-3.3-70b-versatile',
    'openrouter/qwen/qwen3-coder:free',
    'ollama/llama3.2:3b',
  ]);
  assert.deepEqual(config.aliases.fast, ['groq/llama-3.3-70b-versatile']);
  assert.deepEqual(config.aliases.coding, ['openrouter/qwen/qwen3-coder:free']);

  for (const name of ['curl', 'cursor', 'cline', 'opencode', 'claudeCode']) {
    assert.equal(typeof snippets[name], 'string');
    assert.match(snippets[name], /\[::1\]:4141/);
  }
  assert.equal(JSON.stringify({ config, snippets }).includes(secretVal), false);

  // Respects user-provided aliases and empty models
  const minimal = buildInitConfig({ models: [], aliases: { custom: ['ollama/a'] } });
  assert.deepEqual(minimal.config.aliases, { custom: ['ollama/a'] });
  assert.match(minimal.snippets.claudeCode, /ANTHROPIC_BASE_URL=http:\/\/127\.0\.0\.1:4141/);
});

test('hedgeAfterMs is opt-in and accepts only an integer delay from 0 through 300000', () => {
  assert.equal(validateConfig({}).hedgeAfterMs, 0);
  assert.equal(validateConfig({ hedgeAfterMs: 0 }).hedgeAfterMs, 0);
  assert.equal(validateConfig({ hedgeAfterMs: 1 }).hedgeAfterMs, 1);
  assert.equal(validateConfig({ hedgeAfterMs: 300000 }).hedgeAfterMs, 300000);
  for (const hedgeAfterMs of [-1, 1.5, 300001, '10', null]) {
    assert.throws(() => validateConfig({ hedgeAfterMs }), /hedgeAfterMs/);
  }
});

test('optional failureThreshold is validated and forwarded by config', () => {
  assert.equal(validateConfig({ failureThreshold: 5 }).failureThreshold, 5);
  assert.equal(validateConfig({}).failureThreshold, undefined);
  for (const invalid of [0, -1, 1.5, '3', null, Infinity]) {
    assert.throws(() => validateConfig({ failureThreshold: invalid }), /failureThreshold/);
  }
});
