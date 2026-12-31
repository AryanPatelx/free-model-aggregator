import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProxyRouter, createProxyServer, parseRetryAfter } from './proxy.mjs';
import { createStateStore } from './state.mjs';

function sseResponse(frames) {
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const frame of frames) controller.enqueue(enc.encode(frame));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

function withTempStore(fn, now = Date.now) {
  const dir = mkdtempSync(join(tmpdir(), 'fma-proxy-test-'));
  const filePath = join(dir, 'state.json');
  const store = createStateStore({ path: filePath, now });
  return Promise.resolve()
    .then(() => fn({ store, filePath }))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

async function withServer(options, fn) {
  const proxy = createProxyServer({ host: '127.0.0.1', port: 0, ...options });
  const info = await proxy.listen();
  try {
    return await fn({ proxy, ...info });
  } finally {
    await proxy.close();
  }
}

test('parseRetryAfter handles seconds, HTTP dates, minimums, and defaults', () => {
  const base = 1_700_000_000_000;
  assert.equal(parseRetryAfter('12', base), 12000);
  assert.equal(parseRetryAfter('0', base), 1000);
  assert.equal(parseRetryAfter(' 5 ', base), 5000);
  const futureDate = new Date(base + 15000).toUTCString();
  assert.equal(parseRetryAfter(futureDate, base), 15000);
  const pastDate = new Date(base - 5000).toUTCString();
  assert.equal(parseRetryAfter(pastDate, base), 1000);
  assert.equal(parseRetryAfter(null, base), 60000);
  assert.equal(parseRetryAfter('', base), 60000);
  assert.equal(parseRetryAfter('not-a-date', base), 60000);
});

test('GET /health never leaks secret keys', async () => {
  const env = {
    OPENROUTER_API_KEY: 'sk-or-super-secret-value-12345',
    GEMINI_API_KEY: 'AIzaSy-super-secret-gemini-67890',
  };
  await withServer(
    { models: ['ollama/llama3', 'openrouter/meta-llama/llama-3:free'], env },
    async ({ url }) => {
      const res = await fetch(`${url}/health`);
      assert.equal(res.status, 200);
      const raw = await res.text();
      assert.equal(raw.includes(env.OPENROUTER_API_KEY), false);
      assert.equal(raw.includes(env.GEMINI_API_KEY), false);
      const body = JSON.parse(raw);
      assert.equal(body.ok, true);
      assert.equal(body.host, '127.0.0.1');
      assert.deepEqual(body.models, ['ollama/llama3', 'openrouter/meta-llama/llama-3:free']);
      const or = body.providers.find((p) => p.id === 'openrouter');
      const gm = body.providers.find((p) => p.id === 'gemini');
      assert.equal(or.configured, true);
      assert.equal(gm.configured, true);
    },
  );
});

test('GET /v1/models returns OpenAI shape and Anthropic shape with x-api-key', async () => {
  const models = ['ollama/llama3', 'gemini/gemini-2.5-flash'];
  await withServer({ models }, async ({ url }) => {
    const oai = await fetch(`${url}/v1/models`);
    assert.equal(oai.status, 200);
    const oaiBody = await oai.json();
    assert.equal(oaiBody.object, 'list');
    assert.deepEqual(oaiBody.data.map((m) => m.id), models);

    const ant = await fetch(`${url}/v1/models`, { headers: { 'x-api-key': 'local-dummy' } });
    assert.equal(ant.status, 200);
    const antBody = await ant.json();
    assert.equal(antBody.has_more, false);
    assert.deepEqual(antBody.data.map((m) => m.type), ['model', 'model']);
    assert.deepEqual(antBody.data.map((m) => m.id), models);
  });
});

test('POST /v1/chat/completions preserves tools and image_url vision parts', async () => {
  let captured;
  const payload = {
    model: 'auto',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Describe and check weather' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
        ],
      },
    ],
    tools: [
      {
        type: 'function',
        function: {
          name: 'get_weather',
          description: 'Get weather',
          parameters: { type: 'object', properties: { city: { type: 'string' } } },
        },
      },
    ],
    tool_choice: 'auto',
    parallel_tool_calls: false,
    temperature: 0.2,
    max_tokens: 128,
  };

  await withServer(
    {
      models: ['ollama/llava'],
      request: async (reqUrl, init) => {
        captured = { url: reqUrl, body: JSON.parse(init.body) };
        return Response.json({
          id: 'chatcmpl-1',
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'call_1',
                    type: 'function',
                    function: { name: 'get_weather', arguments: '{"city":"Paris"}' },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
          usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
        });
      },
    },
    async ({ url }) => {
      const res = await fetch(`${url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('x-fma-provider'), 'ollama');
      const data = await res.json();
      assert.equal(data.choices[0].message.tool_calls[0].function.name, 'get_weather');
      assert.deepEqual(captured.body.tools, payload.tools);
      assert.equal(captured.body.tool_choice, 'auto');
      assert.equal(captured.body.parallel_tool_calls, false);
      assert.deepEqual(captured.body.messages[0].content[1], payload.messages[0].content[1]);
      assert.equal(captured.body.model, 'llava');
    },
  );
});

test('POST /v1/chat/completions stream: true emits SSE chunks ending with [DONE]', async () => {
  let capturedBody;
  await withServer(
    {
      models: ['ollama/llama3'],
      request: async (_url, init) => {
        capturedBody = JSON.parse(init.body);
        return sseResponse([
          'data: {"id":"1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"Hi "},"finish_reason":null}]}\n\n',
          'data: {"id":"1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"there"},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ]);
      },
    },
    async ({ url }) => {
      const res = await fetch(`${url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'auto', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') || '', /text\/event-stream/);
      const text = await res.text();
      assert.equal(capturedBody.stream, true);
      assert.deepEqual(capturedBody.stream_options, { include_usage: true });
      assert.ok(text.includes('Hi '));
      assert.ok(text.includes('there'));
      assert.ok(text.includes('data: [DONE]'));
    },
  );
});

test('429 failover with Retry-After falls back and persists cooldown in store', async () => {
  const fixedNow = 1_700_000_000_000;
  await withTempStore(async ({ store, filePath }) => {
    const calls = [];
    const env = { GROQ_API_KEY: 'gsk_secret_test_key' };
    await withServer(
      {
        models: ['ollama/llama3', 'groq/llama-3.1-8b-instant'],
        env,
        store,
        request: async (reqUrl) => {
          calls.push(reqUrl);
          if (reqUrl.includes('127.0.0.1:11434')) {
            return new Response('rate limited', {
              status: 429,
              headers: { 'Retry-After': '45' },
            });
          }
          return Response.json({
            id: 'chatcmpl-groq',
            object: 'chat.completion',
            choices: [{ index: 0, message: { role: 'assistant', content: 'from groq' }, finish_reason: 'stop' }],
          });
        },
      },
      async ({ url }) => {
        const res = await fetch(`${url}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'hi' }] }),
        });
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.choices[0].message.content, 'from groq');
        assert.equal(res.headers.get('x-fma-provider'), 'groq');
        assert.equal(calls.length, 2);
        assert.equal(store.isCoolingDown('ollama'), true);
        assert.equal(store.cooldownUntil('ollama'), fixedNow + 45000);

        const saved = JSON.parse(readFileSync(filePath, 'utf8'));
        assert.equal(saved.cooldowns.ollama.until, fixedNow + 45000);
        assert.equal(JSON.stringify(saved).includes(env.GROQ_API_KEY), false);

        // Second call skips cooling-down ollama directly.
        const res2 = await fetch(`${url}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'again' }] }),
        });
        assert.equal(res2.status, 200);
        assert.equal(calls.length, 3);
        assert.ok(calls[2].includes('api.groq.com'));
      },
    );
  }, () => fixedNow);
});

test('POST /v1/chat/completions routes to Gemini upstream wire (JSON and SSE)', async () => {
  const env = { GEMINI_API_KEY: 'AIza-test-key' };
  const calls = [];
  await withServer(
    {
      models: ['gemini/gemini-2.5-flash'],
      env,
      request: async (reqUrl, init) => {
        calls.push({ url: reqUrl, headers: init.headers, body: JSON.parse(init.body) });
        if (reqUrl.includes('streamGenerateContent')) {
          return sseResponse([
            'data: {"candidates":[{"content":{"parts":[{"thought":true,"text":"fixture hidden thought"},{"text":"Hello "}]}}]}\n\n',
            'data: {"candidates":[{"content":{"parts":[{"text":"Gemini"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":5,"candidatesTokenCount":2,"totalTokenCount":7}}\n\n',
          ]);
        }
        return Response.json({
          responseId: 'resp-1',
          candidates: [
            {
              content: { parts: [{ thought: true, text: 'fixture hidden thought' }, { text: 'Gemini JSON reply' }] },
              finishReason: 'STOP',
            },
          ],
          usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 3, totalTokenCount: 7 },
        });
      },
    },
    async ({ url }) => {
      const jsonRes = await fetch(`${url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'gemini/gemini-2.5-flash',
          messages: [{ role: 'user', content: 'ping' }],
        }),
      });
      assert.equal(jsonRes.status, 200);
      const jsonBody = await jsonRes.json();
      assert.equal(jsonBody.object, 'chat.completion');
      assert.equal(jsonBody.choices[0].message.content, 'Gemini JSON reply');
      assert.equal(jsonBody.usage.total_tokens, 7);
      assert.equal(calls[0].headers['x-goog-api-key'], env.GEMINI_API_KEY);
      assert.ok(calls[0].url.includes(':generateContent'));
      assert.deepEqual(calls[0].body.contents[0].parts, [{ text: 'ping' }]);

      const sseRes = await fetch(`${url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'auto',
          stream: true,
          messages: [{ role: 'user', content: 'stream' }],
        }),
      });
      assert.equal(sseRes.status, 200);
      const sseText = await sseRes.text();
      assert.ok(calls[1].url.includes(':streamGenerateContent?alt=sse'));
      assert.ok(!sseText.includes('fixture hidden thought'));
      assert.ok(sseText.includes('"content":"Hello "'));
      assert.ok(sseText.includes('"content":"Gemini"'));
      assert.ok(sseText.includes('"total_tokens":7'));
      assert.ok(sseText.includes('data: [DONE]'));
    },
  );
});

test('POST /v1/messages converts Anthropic client to OpenAI/Gemini upstream and back (JSON + SSE)', async () => {
  const env = { GEMINI_API_KEY: 'AIza-test-anthropic' };
  await withServer(
    {
      models: ['ollama/llama3', 'gemini/gemini-2.5-flash'],
      env,
      request: async (reqUrl) => {
        if (reqUrl.includes('generativelanguage.googleapis.com')) {
          if (reqUrl.includes('streamGenerateContent')) {
            return sseResponse([
              'data: {"candidates":[{"content":{"parts":[{"thought":true,"text":"fixture hidden thought"},{"text":"Streamed "}]}}]}\n\n',
              'data: {"candidates":[{"content":{"parts":[{"text":"answer"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":8,"candidatesTokenCount":2,"totalTokenCount":10}}\n\n',
            ]);
          }
          return Response.json({
            responseId: 'g-1',
            candidates: [{ content: { parts: [{ thought: true, text: 'fixture hidden thought' }, { text: 'From Gemini' }] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 6, candidatesTokenCount: 2, totalTokenCount: 8 },
          });
        }
        return Response.json({
          id: 'oai-1',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'From Ollama' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
        });
      },
    },
    async ({ url }) => {
      // Non-streaming Anthropic -> OpenAI wire
      const r1 = await fetch(`${url}/v1/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': 'dummy' },
        body: JSON.stringify({
          model: 'auto',
          max_tokens: 64,
          system: 'Be brief',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });
      assert.equal(r1.status, 200);
      const b1 = await r1.json();
      assert.equal(b1.type, 'message');
      assert.equal(b1.role, 'assistant');
      assert.equal(b1.content[0].text, 'From Ollama');
      assert.equal(b1.stop_reason, 'end_turn');
      assert.deepEqual(b1.usage, { input_tokens: 5, output_tokens: 3 });

      // Non-streaming Anthropic -> Gemini wire
      const r2 = await fetch(`${url}/v1/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': 'dummy' },
        body: JSON.stringify({
          model: 'gemini/gemini-2.5-flash',
          max_tokens: 64,
          messages: [{ role: 'user', content: 'hi gemini' }],
        }),
      });
      assert.equal(r2.status, 200);
      const b2 = await r2.json();
      assert.equal(b2.content[0].text, 'From Gemini');
      assert.equal(b2.model, 'gemini/gemini-2.5-flash');

      // Streaming Anthropic -> Gemini wire -> Anthropic SSE events
      const r3 = await fetch(`${url}/v1/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': 'dummy' },
        body: JSON.stringify({
          model: 'gemini/gemini-2.5-flash',
          stream: true,
          max_tokens: 64,
          messages: [{ role: 'user', content: 'stream gemini' }],
        }),
      });
      assert.equal(r3.status, 200);
      const sse = await r3.text();
      assert.ok(sse.includes('event: message_start'));
      assert.ok(sse.includes('event: content_block_delta'));
      assert.ok(!sse.includes('fixture hidden thought'));
      assert.ok(sse.includes('Streamed '));
      assert.ok(sse.includes('answer'));
      assert.ok(sse.includes('event: message_delta'));
      assert.ok(sse.includes('event: message_stop'));
    },
  );
});

test('rejects oversized body (413), invalid JSON (400), 401 without secret leak, content_filter, and unknown routes (404)', async () => {
  const secret = 'gsk_ultra_secret_never_leak_99999';
  const env = { GROQ_API_KEY: secret };
  let calls = 0;

  await withServer(
    {
      models: ['groq/llama-3.1-8b-instant', 'ollama/llama3'],
      env,
      request: async () => {
        calls += 1;
        return new Response(`Unauthorized: ${secret}`, { status: 401 });
      },
    },
    async ({ url }) => {
      const tooBig = await fetch(`${url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'x'.repeat(4 * 1024 * 1024 + 100) }] }),
      });
      assert.equal(tooBig.status, 413);

      const badJson = await fetch(`${url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{not valid json',
      });
      assert.equal(badJson.status, 400);

      const notFound = await fetch(`${url}/nope`);
      assert.equal(notFound.status, 404);

      const authFail = await fetch(`${url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(authFail.status, 401);
      const authText = await authFail.text();
      assert.equal(authText.includes(secret), false);
      assert.equal(calls, 1); // Stopped on 401 without falling back to ollama.
    },
  );

  // content_filter stops immediately without failing over
  let filterCalls = 0;
  const route = createProxyRouter({
    request: async () => {
      filterCalls += 1;
      return Response.json({
        choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'content_filter' }],
      });
    },
  });
  await assert.rejects(
    route(['ollama/a', 'ollama/b'], { messages: [{ role: 'user', content: 'hi' }] }),
    /declined/,
  );
  assert.equal(filterCalls, 1);

  // Invalid model ID (e.g. Ollama :cloud tag) returns HTTP 400 instead of 500
  await withServer({ models: ['ollama/x:cloud'] }, async ({ url }) => {
    const badModel = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(badModel.status, 400);
  });
});

test('handles OpenRouter 200-with-error payloads and records cooldown on 429', async () => {
  let time = 1000;
  const env = { OPENROUTER_API_KEY: 'sk-or-test-key' };
  const calls = [];
  await withTempStore(async ({ store }) => {
    const route = createProxyRouter({
      env,
      store,
      now: () => time,
      request: async (reqUrl) => {
        calls.push(reqUrl);
        if (reqUrl.includes('openrouter.ai')) {
          return Response.json(
            { error: { code: 429, message: 'slow down' } },
            { headers: { 'Retry-After': '10' } },
          );
        }
        return Response.json({
          id: 'ok',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'fallback ok' }, finish_reason: 'stop' }],
        });
      },
    });
    const out = await route(
      ['openrouter/meta-llama/llama-3:free', 'ollama/llama3'],
      { messages: [{ role: 'user', content: 'hi' }] },
    );
    assert.equal(out.source, 'ollama');
    assert.deepEqual(out.attempts, ['openrouter error 429']);
    assert.equal(store.isCoolingDown('openrouter'), true);
    assert.equal(store.cooldownUntil('openrouter'), 11000);
    assert.equal(calls.length, 2);
  }, () => time);
});

test('strategy fastest orders by model EWMA, then source EWMA, keeping unmeasured and ties in order', async () => {
  await withTempStore(async ({ store }) => {
    // Model-level EWMA overrides source-level EWMA; unmeasured comes last in original order.
    store.recordLatency('ollama/slow', 500);
    store.recordLatency('groq/fast', 40);
    store.recordLatency('mistral', 120); // source fallback for mistral/med

    const calls = [];
    const env = { GROQ_API_KEY: 'gsk_fastest_test', MISTRAL_API_KEY: 'mis_fastest_test' };
    const route = createProxyRouter({
      env,
      store,
      strategy: 'fastest',
      request: async (reqUrl, init) => {
        const body = JSON.parse(init.body);
        calls.push(`${new URL(reqUrl).hostname}:${body.model}`);
        return new Response('temporary', { status: 503 });
      },
    });

    await assert.rejects(
      route(
        ['ollama/slow', 'ollama/unmeasured1', 'mistral/med', 'groq/fast', 'ollama/unmeasured2'],
        { messages: [{ role: 'user', content: 'hi' }] },
      ),
      /No model answered/,
    );
    assert.deepEqual(calls, [
      'api.groq.com:fast',
      'api.mistral.ai:med',
      '127.0.0.1:slow',
      '127.0.0.1:unmeasured1',
      '127.0.0.1:unmeasured2',
    ]);

    // Tie-breaking preserves original candidate order.
    const tieStore = {
      snapshot: () => ({
        latency: {
          'ollama/a': { ewma: 100, samples: 1 },
          'ollama/b': { ewma: 100, samples: 1 },
        },
        cooldowns: {},
      }),
    };
    const tieCalls = [];
    const tieRoute = createProxyRouter({
      store: tieStore,
      strategy: 'fastest',
      request: async (_url, init) => {
        tieCalls.push(JSON.parse(init.body).model);
        return new Response('down', { status: 503 });
      },
    });
    await assert.rejects(
      tieRoute(['ollama/b', 'ollama/a'], { messages: [{ role: 'user', content: 'hi' }] }),
      /No model answered/,
    );
    assert.deepEqual(tieCalls, ['b', 'a']);

    assert.throws(() => createProxyRouter({ strategy: 'random' }), /Invalid strategy/);
  });
});

test('aliases resolve exact and lowercase keys, ignore prototype keys, and fall back to configured models', async () => {
  const calls = [];
  await withServer(
    {
      models: ['ollama/default', 'lmstudio/fallback'],
      aliases: {
        Fast: ['lmstudio/speedy'],
        coding: ['ollama/coder', 'lmstudio/fallback'],
      },
      request: async (reqUrl, init) => {
        const body = JSON.parse(init.body);
        calls.push(`${new URL(reqUrl).port}:${body.model}`);
        if (body.model === 'speedy') return new Response('busy', { status: 503 });
        return Response.json({
          id: 'ok',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: body.model }, finish_reason: 'stop' }],
        });
      },
    },
    async ({ url }) => {
      // Exact match 'Fast' tries speedy -> fails over to configured ollama/default
      const r1 = await fetch(`${url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'Fast', messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(r1.status, 200);
      assert.equal((await r1.json()).choices[0].message.content, 'default');
      assert.deepEqual(calls, ['1234:speedy', '11434:default']);

      // Lowercase match 'fast' -> resolves mixed-case alias key 'Fast' (regression)
      calls.length = 0;
      const r1b = await fetch(`${url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'fast', messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(r1b.status, 200);
      assert.equal((await r1b.json()).choices[0].message.content, 'default');
      assert.deepEqual(calls, ['1234:speedy', '11434:default']);

      // Lowercase match 'CODING' -> resolves alias 'coding'
      calls.length = 0;
      const r2 = await fetch(`${url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'CODING', messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(r2.status, 200);
      assert.equal((await r2.json()).choices[0].message.content, 'coder');
      assert.deepEqual(calls, ['11434:coder']);

      // Prototype key '__proto__' / 'constructor' is ignored safely and uses configured models
      calls.length = 0;
      const r3a = await fetch(`${url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: '__proto__', messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(r3a.status, 200);
      assert.deepEqual(calls, ['11434:default']);

      calls.length = 0;
      const r3 = await fetch(`${url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'constructor', messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(r3.status, 200);
      assert.deepEqual(calls, ['11434:default']);
    },
  );
});

test('capability filtering skips incapable models for tools/vision and returns 400 no_capable_model', async () => {
  const calls = [];
  const capabilities = {
    'ollama/text-only': { tools: false, vision: false },
    'ollama/tools-only': { tools: true, vision: false },
    // ollama/unknown has no entry -> allowed for everything
  };

  await withServer(
    {
      models: ['ollama/text-only', 'ollama/tools-only', 'ollama/unknown'],
      capabilities,
      request: async (_url, init) => {
        const body = JSON.parse(init.body);
        calls.push(body.model);
        return Response.json({
          id: 'ok',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: body.model }, finish_reason: 'stop' }],
        });
      },
    },
    async ({ url }) => {
      // Tools request skips text-only, hits tools-only
      const rTools = await fetch(`${url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'auto',
          messages: [{ role: 'user', content: 'call tool' }],
          tools: [{ type: 'function', function: { name: 'fn', parameters: { type: 'object' } } }],
        }),
      });
      assert.equal(rTools.status, 200);
      assert.equal((await rTools.json()).choices[0].message.content, 'tools-only');

      // tool_choice: 'none' does NOT require tools
      calls.length = 0;
      const rNone = await fetch(`${url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'auto',
          messages: [{ role: 'user', content: 'plain' }],
          tool_choice: 'none',
        }),
      });
      assert.equal(rNone.status, 200);
      assert.equal((await rNone.json()).choices[0].message.content, 'text-only');

      // Vision request (OpenAI image_url) skips both false entries, hits unknown
      calls.length = 0;
      const rVis = await fetch(`${url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'auto',
          messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }] }],
        }),
      });
      assert.equal(rVis.status, 200);
      assert.equal((await rVis.json()).choices[0].message.content, 'unknown');

      // Anthropic image source also triggers vision filtering
      calls.length = 0;
      const rAntVis = await fetch(`${url}/v1/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': 'k' },
        body: JSON.stringify({
          model: 'auto',
          max_tokens: 32,
          messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } }] }],
        }),
      });
      assert.equal(rAntVis.status, 200);
      assert.equal((await rAntVis.json()).content[0].text, 'unknown');
    },
  );

  // All candidates filtered out -> 400 no_capable_model with zero upstream calls
  let upstreamCalls = 0;
  await withServer(
    {
      models: ['ollama/text-only'],
      capabilities: { 'ollama/text-only': { tools: false, vision: false } },
      request: async () => {
        upstreamCalls += 1;
        return Response.json({});
      },
    },
    async ({ url }) => {
      const res = await fetch(`${url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'auto',
          messages: [{ role: 'user', content: 'hi' }],
          tool_choice: 'required',
        }),
      });
      assert.equal(res.status, 400);
      const err = await res.json();
      assert.equal(err.error.code, 'no_capable_model');
      assert.equal(upstreamCalls, 0);
    },
  );
});

test('customProviders route to base/chat/completions with Bearer key and redact keys in errors', async () => {
  const customSecret = 'sk-custom-super-secret-xyz987';
  const customProviders = {
    mygw: {
      id: 'mygw',
      name: 'My Gateway',
      base: 'https://gw.example.com/v1/',
      wire: 'openai',
      local: false,
      keyEnv: 'MYGW_API_KEY',
    },
    localbox: {
      id: 'localbox',
      name: 'Local Box',
      base: 'http://127.0.0.1:9999/v1',
      wire: 'openai',
      local: true,
      keyEnv: null,
    },
  };
  const env = { MYGW_API_KEY: customSecret };
  const calls = [];

  await withServer(
    {
      models: ['mygw/llama-custom', 'localbox/tiny'],
      env,
      customProviders,
      request: async (reqUrl, init) => {
        calls.push({ url: reqUrl, headers: init.headers, body: JSON.parse(init.body) });
        if (reqUrl.includes('gw.example.com')) {
          return Response.json({
            id: 'gw-1',
            object: 'chat.completion',
            choices: [{ index: 0, message: { role: 'assistant', content: 'from custom' }, finish_reason: 'stop' }],
          });
        }
        return Response.json({});
      },
    },
    async ({ url }) => {
      const res = await fetch(`${url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'mygw/llama-custom', messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('x-fma-provider'), 'mygw');
      assert.equal(res.headers.get('x-fma-model'), 'llama-custom');
      assert.equal(calls[0].url, 'https://gw.example.com/v1/chat/completions');
      assert.equal(calls[0].headers.Authorization, `Bearer ${customSecret}`);

      // Whitespace in custom model ID rejected with 400
      const routeBad = createProxyRouter({ customProviders, env });
      await assert.rejects(
        routeBad(['mygw/bad model'], { messages: [{ role: 'user', content: 'hi' }] }),
        (err) => err.status === 400 && err.code === 'invalid_model',
      );
    },
  );

  // Redact custom key in error messages
  const errRoute = createProxyRouter({
    customProviders,
    env,
    request: async () => {
      throw new Error(`boom ${customSecret}`);
    },
  });
  await assert.rejects(
    errRoute(['mygw/m'], { messages: [{ role: 'user', content: 'hi' }] }),
    (err) => !err.message.includes(customSecret),
  );
  // Also redact when secret appears inside an upstream refusal message
  const gwServer = createProxyServer({
    host: '127.0.0.1',
    port: 0,
    models: ['mygw/m'],
    customProviders,
    env,
    request: async () => Response.json({ error: { code: 401, message: customSecret } }),
  });
  const info = await gwServer.listen();
  try {
    const r = await fetch(`${info.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(r.status, 401);
    assert.equal((await r.text()).includes(customSecret), false);
  } finally {
    await gwServer.close();
  }
});

test('authToken guards /v1/* and /stats with timingSafeEqual and redacts /health when unauthenticated', async () => {
  const authToken = 'fma-secret-token-2026';
  const env = { GROQ_API_KEY: 'gsk_hidden_from_health' };

  await withServer(
    {
      models: ['ollama/llama3'],
      env,
      authToken,
      request: async () => Response.json({
        id: 'ok',
        object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: 'authed' }, finish_reason: 'stop' }],
      }),
    },
    async ({ url }) => {
      // Unauthenticated /health returns minimal { ok: true }
      const hAnon = await fetch(`${url}/health`);
      assert.equal(hAnon.status, 200);
      assert.deepEqual(await hAnon.json(), { ok: true });

      // Authenticated /health returns full payload without token
      const hAuth = await fetch(`${url}/health`, { headers: { Authorization: `Bearer ${authToken}` } });
      assert.equal(hAuth.status, 200);
      const hText = await hAuth.text();
      assert.equal(hText.includes(authToken), false);
      const hBody = JSON.parse(hText);
      assert.equal(hBody.ok, true);
      assert.deepEqual(hBody.models, ['ollama/llama3']);

      // Missing & wrong & different-length tokens get 401 without echoing token
      for (const headers of [
        {},
        { Authorization: 'Bearer short' },
        { Authorization: `Bearer ${authToken}X` },
        { 'x-api-key': 'wrong-key-value-same!' },
      ]) {
        const rModels = await fetch(`${url}/v1/models`, { headers });
        assert.equal(rModels.status, 401);
        assert.equal((await rModels.text()).includes(authToken), false);

        const rStats = await fetch(`${url}/stats`, { headers });
        assert.equal(rStats.status, 401);
        assert.equal((await rStats.text()).includes(authToken), false);

        const rCount = await fetch(`${url}/v1/messages/count_tokens`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...headers },
          body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
        });
        assert.equal(rCount.status, 401);
      }

      // Valid Bearer token succeeds on /v1/chat/completions and /stats
      const rChat = await fetch(`${url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${authToken}` },
        body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(rChat.status, 200);

      // Valid x-api-key succeeds on /v1/models, /stats, /v1/messages/count_tokens
      const rModelsOk = await fetch(`${url}/v1/models`, { headers: { 'x-api-key': authToken } });
      assert.equal(rModelsOk.status, 200);

      const rStatsOk = await fetch(`${url}/stats`, { headers: { 'x-api-key': authToken } });
      assert.equal(rStatsOk.status, 200);
      assert.equal((await rStatsOk.text()).includes(authToken), false);

      const rCountOk = await fetch(`${url}/v1/messages/count_tokens`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': authToken },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'hello world' }] }),
      });
      assert.equal(rCountOk.status, 200);
    },
  );
});

test('POST /v1/messages/count_tokens estimates tokens offline deterministically', async () => {
  let networkCalls = 0;
  await withServer(
    {
      models: ['ollama/llama3'],
      request: async () => {
        networkCalls += 1;
        return Response.json({});
      },
    },
    async ({ url }) => {
      const r1 = await fetch(`${url}/v1/messages/count_tokens`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          system: '12345678', // 8 chars
          messages: [
            { role: 'user', content: [{ type: 'text', text: 'abcdefgh' }] }, // 8 chars
          ],
          tools: [{ name: 't' }],
        }),
      });
      assert.equal(r1.status, 200);
      const b1 = await r1.json();
      assert.equal(b1.input_tokens, Math.ceil((8 + 8 + JSON.stringify([{ name: 't' }]).length) / 4));
      assert.equal(networkCalls, 0);

      const rEmpty = await fetch(`${url}/v1/messages/count_tokens`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: [] }),
      });
      assert.equal(rEmpty.status, 200);
      assert.deepEqual(await rEmpty.json(), { input_tokens: 0 });
    },
  );
});

test('GET /stats reports safe runtime counters, latency, and active cooldowns with zero secrets or prompts', async () => {
  let nowMs = 1_000_000;
  const secret = 'gsk_stats_secret_never_show';
  const promptText = 'PRIVATE_USER_PROMPT_DO_NOT_LOG_12345';
  const authToken = 'stats-guard-token-xyz';
  await withTempStore(async ({ store }) => {
    await withServer(
      {
        models: ['ollama/llama3', 'groq/llama-3.1-8b-instant'],
        env: { GROQ_API_KEY: secret },
        store,
        strategy: 'fastest',
        authToken,
        now: () => nowMs,
        request: async (reqUrl) => {
          if (reqUrl.includes('127.0.0.1:11434')) {
            return new Response('rate limited', { status: 429, headers: { 'Retry-After': '30' } });
          }
          return Response.json({
            id: 'ok',
            object: 'chat.completion',
            choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          });
        },
      },
      async ({ url }) => {
        nowMs += 500;
        const r = await fetch(`${url}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${authToken}` },
          body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: promptText }] }),
        });
        assert.equal(r.status, 200);

        nowMs += 250;
        const sRes = await fetch(`${url}/stats`, { headers: { Authorization: `Bearer ${authToken}` } });
        assert.equal(sRes.status, 200);
        const raw = await sRes.text();
        assert.equal(raw.includes(secret), false);
        assert.equal(raw.includes(promptText), false);
        assert.equal(raw.includes(authToken), false);

        const stats = JSON.parse(raw);
        assert.equal(stats.uptime_ms, 750);
        assert.equal(stats.strategy, 'fastest');
        assert.equal(stats.requests, 1);
        assert.equal(stats.succeeded, 1);
        assert.equal(stats.failed, 0);
        assert.equal(stats.failovers, 1);
        assert.equal(stats.by_provider.ollama.requests, 1);
        assert.equal(stats.by_provider.ollama.failed, 1);
        assert.equal(stats.by_provider.ollama.cooled_down, true);
        assert.equal(stats.by_provider.groq.requests, 1);
        assert.equal(stats.by_provider.groq.succeeded, 1);
        assert.equal(typeof stats.by_provider.groq.ewma_ms, 'number');
        assert.equal(stats.by_provider.groq.samples, 1);
        assert.equal(stats.active_cooldowns.ollama.until, 1_000_500 + 30000);
        assert.deepEqual(stats.circuits, { closed: 3, open: 1, halfOpen: 0 });
      },
    );
  }, () => nowMs);
});

test('pre-first-chunk SSE failover handles OpenAI errors, Gemini errors, empty EOF, and immediate [DONE]', async () => {
  const env = { GEMINI_API_KEY: 'AIza-sse-failover-key' };

  // 1. OpenAI immediate error event (429) fails over to second provider with cooldown recorded
  await withTempStore(async ({ store }) => {
    await withServer(
      {
        models: ['ollama/bad', 'lmstudio/good'],
        store,
        request: async (reqUrl) => {
          if (reqUrl.includes('11434')) {
            return sseResponse([
              'data: {"error":{"code":429,"message":"rate limit"}}\n\n',
            ]);
          }
          return sseResponse([
            'data: {"id":"2","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"saved"},"finish_reason":"stop"}]}\n\n',
            'data: [DONE]\n\n',
          ]);
        },
      },
      async ({ url }) => {
        const res = await fetch(`${url}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'auto', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
        });
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('x-fma-provider'), 'lmstudio');
        assert.equal(res.headers.get('x-fma-model'), 'good');
        const text = await res.text();
        assert.ok(text.includes('saved'));
        assert.equal(store.isCoolingDown('ollama'), true);
      },
    );
  });

  // 2. Gemini immediate error event fails over to Ollama
  await withServer(
    {
      models: ['gemini/gemini-2.5-flash', 'ollama/fallback'],
      env,
      request: async (reqUrl) => {
        if (reqUrl.includes('generativelanguage.googleapis.com')) {
          return sseResponse(['data: {"error":{"code":503,"message":"overloaded"}}\n\n']);
        }
        return sseResponse([
          'data: {"id":"3","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"ok-after-gemini"},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ]);
      },
    },
    async ({ url }) => {
      const res = await fetch(`${url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'auto', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('x-fma-provider'), 'ollama');
      assert.ok((await res.text()).includes('ok-after-gemini'));
    },
  );

  // 3. Empty EOF and immediate [DONE] both fail over
  let step = 0;
  const route = createProxyRouter({
    request: async () => {
      step += 1;
      if (step === 1) return sseResponse([]); // immediate EOF
      if (step === 2) return sseResponse(['data: [DONE]\n\n']); // [DONE] with zero content
      return sseResponse([
        'data: {"id":"4","choices":[{"index":0,"delta":{"content":"third"},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n',
      ]);
    },
  });
  const out = await route(
    ['ollama/a', 'ollama/b', 'ollama/c'],
    { stream: true, messages: [{ role: 'user', content: 'hi' }] },
  );
  assert.equal(out.model, 'c');
  assert.deepEqual(out.attempts, ['ollama empty stream', 'ollama empty stream']);
  const reader = out.stream.getReader();
  const chunks = [];
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    chunks.push(new TextDecoder().decode(value));
  }
  assert.ok(chunks.join('').includes('third'));
});

test('opt-in hedge commits secondary first valid event and aborts the stalled primary', async () => {
  const calls = [];
  let primaryAborted = false;
  const route = createProxyRouter({
    hedgeAfterMs: 5,
    store: createStateStore(),
    request: async (url, { signal }) => {
      calls.push(url);
      if (url.includes('11434')) {
        signal.addEventListener('abort', () => { primaryAborted = true; }, { once: true });
        await new Promise((resolve) => setTimeout(resolve, 80));
        return sseResponse(['data: {"choices":[{"delta":{"content":"primary"}}]}\n\n']);
      }
      return sseResponse(['data: {"choices":[{"delta":{"content":"secondary"}}]}\n\n', 'data: [DONE]\n\n']);
    },
  });
  const result = await route(['ollama/primary', 'lmstudio/secondary'], {
    stream: true, messages: [{ role: 'user', content: 'synthetic' }],
  });
  assert.equal(result.source, 'lmstudio');
  assert.equal(primaryAborted, true);
  assert.equal(calls.length, 2);
  const output = await new Response(result.stream).text();
  assert.match(output, /secondary/);
  assert.doesNotMatch(output, /primary/);
  assert.equal(route.stats().hedged, 1);
  assert.equal(route.stats().hedgeWins, 1);
  assert.equal(route.stats().hedgeAborts, 1);
  assert.equal(typeof route.stats().by_provider.lmstudio.ttftMs, 'number');
});

const hedgePayload = { stream: true, messages: [{ role: 'user', content: 'synthetic' }] };
const hedgeModels = ['ollama/primary', 'lmstudio/secondary'];
const event = (content) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;

function controlledSse() {
  let controller;
  let cancelled = 0;
  const response = new Response(new ReadableStream({
    start(c) { controller = c; },
    cancel() { cancelled += 1; },
  }), { headers: { 'Content-Type': 'text/event-stream' } });
  return {
    response,
    push(data) { controller.enqueue(typeof data === 'string' ? new TextEncoder().encode(data) : data); },
    close() { controller.close(); },
    error(reason) { controller.error(reason); },
    get cancelled() { return cancelled; },
  };
}

test('hedge primary commits after speculative launch and cancels secondary reader', async () => {
  const primary = controlledSse();
  const secondary = controlledSse();
  let secondarySignal;
  const route = createProxyRouter({
    hedgeAfterMs: 5,
    request: async (url, { signal }) => {
      if (url.includes('11434')) return primary.response;
      secondarySignal = signal;
      primary.push(event('primary-win'));
      primary.close();
      return secondary.response;
    },
  });
  const result = await route(hedgeModels, hedgePayload);
  assert.equal(result.source, 'ollama');
  assert.equal(secondarySignal.aborted, true);
  assert.equal(secondary.cancelled, 1);
  assert.equal(await new Response(result.stream).text(), event('primary-win'));
  assert.deepEqual([route.stats().hedged, route.stats().hedgeWins, route.stats().hedgeAborts], [1, 0, 1]);
  assert.equal(route.stats().by_provider.lmstudio.failed, 0);
});

test('hedge ignores heartbeat, partial data and split SSE frames; winner bytes replay exactly once', async () => {
  const primary = controlledSse();
  const secondary = controlledSse();
  const bytes = new TextEncoder().encode(': ping\r\ndata: {"choices":[{"delta":{"content":"市"}}]}\r\n\r\ndata: [DONE]\r\n\r\n');
  const expected = new TextDecoder().decode(bytes);
  const route = createProxyRouter({
    hedgeAfterMs: 5,
    request: async (url) => {
      if (url.includes('11434')) {
        primary.push(': ping\n\ndata: {"choices":');
        return primary.response;
      }
      for (const byte of bytes) secondary.push(new Uint8Array([byte]));
      secondary.close();
      return secondary.response;
    },
  });
  const result = await route(hedgeModels, hedgePayload);
  assert.equal(result.source, 'lmstudio');
  assert.equal(primary.cancelled, 1);
  assert.equal(await new Response(result.stream).text(), expected);
  assert.equal(route.stats().hedgeAborts, 1);
});

test('hedge does not start after role-only valid first chunk; TTFT waits for first token; latency waits for completion', async () => {
  const primary = controlledSse();
  const calls = [];
  const store = createStateStore();
  const route = createProxyRouter({
    store,
    hedgeAfterMs: 5,
    request: async (url) => {
      calls.push(url);
      primary.push('data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n');
      return primary.response;
    },
  });
  const result = await route(hedgeModels, hedgePayload);
  assert.equal(result.source, 'ollama');
  assert.equal(route.stats().by_provider.ollama.ttftMs, null);
  assert.equal(route.stats().by_provider.ollama.ewma_ms, null);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(calls.length, 1);
  primary.push(event('token'));
  primary.close();
  assert.match(await new Response(result.stream).text(), /token/);
  const stats = route.stats().by_provider.ollama;
  assert.equal(stats.ttftSamples, 1);
  assert.equal(stats.samples, 1);
  assert.ok(stats.ewma_ms >= stats.ttftMs);
  assert.equal(route.stats().hedged, 0);
});

test('hedge retries neither loser nor failed arm; both retryable failures continue to next healthy candidate', async () => {
  const primary = controlledSse();
  const calls = [];
  const store = createStateStore();
  store.recordCooldown('groq', 10000, 'synthetic cooldown');
  const route = createProxyRouter({
    hedgeAfterMs: 5,
    store,
    env: { GROQ_API_KEY: 'synthetic-test-key' },
    request: async (url, init) => {
      const model = JSON.parse(init.body).model;
      calls.push(model);
      if (model === 'primary') return primary.response;
      if (model === 'secondary') {
        primary.push('data: {"error":{"code":503}}\n\n');
        primary.close();
        return new Response('rate limit', { status: 429, headers: { 'Retry-After': '30' } });
      }
      return sseResponse([event('third')]);
    },
  });
  const result = await route(['ollama/primary', 'groq/unhealthy', 'lmstudio/secondary', 'ollama/third'], hedgePayload);
  assert.equal(result.model, 'third');
  assert.deepEqual(calls, ['primary', 'secondary', 'third']);
  assert.equal(store.isCoolingDown('lmstudio'), true);
  assert.equal(route.stats().hedgeAborts, 0);
  assert.equal(route.stats().failovers, 1);
  assert.match(await new Response(result.stream).text(), /third/);
});

test('hedge preserves fatal authentication refusal and aborts the other in-flight reader', async () => {
  const primary = controlledSse();
  let primarySignal;
  const route = createProxyRouter({
    hedgeAfterMs: 5,
    request: async (url, { signal }) => {
      if (url.includes('11434')) {
        primarySignal = signal;
        return primary.response;
      }
      return new Response('unauthorized', { status: 401 });
    },
  });
  await assert.rejects(route(hedgeModels, hedgePayload), { status: 401, code: 'authentication_error' });
  assert.equal(primarySignal.aborted, true);
  assert.equal(primary.cancelled, 1);
  assert.equal(route.stats().succeeded, 0);
});

test('hedge client abort cancels both readers and records no provider failure for voluntary cancellation', async () => {
  const primary = controlledSse();
  const secondary = controlledSse();
  const client = new AbortController();
  let notifyHedged;
  const hedged = new Promise((resolve) => { notifyHedged = resolve; });
  const signals = [];
  const route = createProxyRouter({
    hedgeAfterMs: 5,
    request: async (url, { signal }) => {
      signals.push(signal);
      if (url.includes('11434')) return primary.response;
      notifyHedged();
      return secondary.response;
    },
  });
  const pending = route(hedgeModels, hedgePayload, { signal: client.signal });
  await hedged;
  // Let the secondary obtain its reader before cancelling the client.
  await new Promise((resolve) => setImmediate(resolve));
  client.abort();
  await assert.rejects(pending, { status: 499, code: 'aborted' });
  assert.equal(primary.cancelled, 1);
  assert.equal(secondary.cancelled, 1);
  assert.ok(signals.every((signal) => signal.aborted));
  assert.equal(route.stats().by_provider.ollama.failed, 0);
  assert.equal(route.stats().by_provider.lmstudio.failed, 0);
});

test('hedging disabled by default and for tool, non-streaming and stored requests', async () => {
  const cases = [
    [{}, hedgePayload],
    [{ hedgeAfterMs: 0 }, hedgePayload],
    [{ hedgeAfterMs: 5 }, { ...hedgePayload, tools: [{ type: 'function', function: { name: 'noop' } }] }],
    [{ hedgeAfterMs: 5 }, { ...hedgePayload, messages: [{ role: 'tool', content: 'synthetic' }] }],
    [{ hedgeAfterMs: 5 }, { ...hedgePayload, store: true }],
    [{ hedgeAfterMs: 5 }, { ...hedgePayload, stream: false }],
    [{ hedgeAfterMs: 1000, timeout: 1000 }, hedgePayload],
  ];
  for (const [options, payload] of cases) {
    let calls = 0;
    const route = createProxyRouter({
      ...options,
      request: async () => {
        calls += 1;
        await new Promise((resolve) => setTimeout(resolve, 15));
        return payload.stream ? sseResponse([event('primary')]) :
          Response.json({ choices: [{ message: { content: 'primary' }, finish_reason: 'stop' }] });
      },
    });
    const result = await route(hedgeModels, payload);
    if (result.stream) await new Response(result.stream).text();
    assert.equal(result.source, 'ollama');
    assert.equal(calls, 1);
    assert.equal(route.stats().hedged, 0);
  }
  for (const hedgeAfterMs of [-1, 1.1, 300001, '10', null]) {
    assert.throws(() => createProxyRouter({ hedgeAfterMs }), /hedgeAfterMs/);
  }
});

test('HTTP entry point emits only winning SSE bytes and exposes hedge and TTFT counters in GET /stats', async () => {
  const primary = controlledSse();
  await withServer({
    models: hedgeModels, hedgeAfterMs: 5, store: createStateStore(),
    request: async (url) => url.includes('11434') ? primary.response :
      sseResponse([event('secondary'), 'data: [DONE]\n\n']),
  }, async ({ url }) => {
    const response = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...hedgePayload, model: 'auto' }),
    });
    assert.equal(response.headers.get('x-fma-provider'), 'lmstudio');
    assert.equal(await response.text(), event('secondary') + 'data: [DONE]\n\n');
    assert.equal(primary.cancelled, 1);
    const stats = await (await fetch(`${url}/stats`)).json();
    assert.equal(stats.hedged, 1);
    assert.equal(stats.hedgeWins, 1);
    assert.equal(stats.hedgeAborts, 1);
    assert.equal(stats.succeeded, 1);
    assert.equal(stats.by_provider.ollama.ttftMs, null);
    assert.equal(stats.by_provider.lmstudio.ttftSamples, 1);
    assert.equal(typeof stats.by_provider.lmstudio.ttftMs, 'number');
  });
});

test('cancelling a committed stream never switches provider or emits another provider response', async () => {
  let calls = 0;
  const primary = controlledSse();
  const route = createProxyRouter({
    hedgeAfterMs: 5,
    request: async () => {
      calls += 1;
      primary.push(event('primary'));
      return primary.response;
    },
  });
  const result = await route(hedgeModels, hedgePayload);
  const reader = result.stream.getReader();
  const { value } = await reader.read();
  assert.equal(new TextDecoder().decode(value), event('primary'));
  await reader.cancel(); // consumer closes the committed stream
  assert.equal(primary.cancelled, 1);
  assert.equal(calls, 1);
  assert.equal(route.stats().hedged, 0);
});

test('a failed speculative arm leaves the primary active and does not count as a cancelled loser', async () => {
  const primary = controlledSse();
  let speculativeLaunched;
  const launched = new Promise((resolve) => { speculativeLaunched = resolve; });
  const route = createProxyRouter({
    hedgeAfterMs: 5,
    request: async (url) => {
      if (url.includes('11434')) return primary.response;
      speculativeLaunched();
      return sseResponse(['data: {"error":{"code":503}}\n\n']);
    },
  });
  const pending = route(hedgeModels, hedgePayload);
  await launched;
  await new Promise((resolve) => setImmediate(resolve));
  primary.push(event('primary survived'));
  primary.close();
  const result = await pending;
  assert.equal(result.source, 'ollama');
  assert.match(await new Response(result.stream).text(), /primary survived/);
  const stats = route.stats();
  assert.equal(stats.hedgeWins, 0);
  assert.equal(stats.hedgeAborts, 0);
  assert.equal(stats.by_provider.lmstudio.failed, 1);
});

test('a request adapter that returns a late response after it loses has its body cancelled', async () => {
  const latePrimary = controlledSse();
  let resolvePrimary;
  const pendingPrimary = new Promise((resolve) => { resolvePrimary = resolve; });
  const route = createProxyRouter({
    hedgeAfterMs: 5,
    request: async (url) => url.includes('11434') ? pendingPrimary : sseResponse([event('winner')]),
  });
  const result = await route(hedgeModels, hedgePayload);
  assert.equal(result.source, 'lmstudio');
  resolvePrimary(latePrimary.response);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(latePrimary.cancelled, 1);
  assert.match(await new Response(result.stream).text(), /winner/);
});

test('a mid-stream error after commitment propagates without launching another provider', async () => {
  const primary = controlledSse();
  let calls = 0;
  const route = createProxyRouter({
    hedgeAfterMs: 5,
    request: async () => {
      calls += 1;
      primary.push(event('primary'));
      return primary.response;
    },
  });
  const result = await route(hedgeModels, hedgePayload);
  const reader = result.stream.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), event('primary'));
  primary.error(new Error('synthetic mid-stream error'));
  await assert.rejects(reader.read(), /synthetic mid-stream error/);
  assert.equal(calls, 1);
  assert.equal(route.stats().hedged, 0);
});

test('cancelling an Anthropic-translated winner aborts the underlying OpenAI reader', async () => {
  const primary = controlledSse();
  let upstreamSignal;
  const route = createProxyRouter({
    request: async (_url, { signal }) => {
      upstreamSignal = signal;
      primary.push(event('token'));
      return primary.response;
    },
  });
  const result = await route(hedgeModels, hedgePayload, { clientApi: 'anthropic' });
  const reader = result.stream.getReader();
  const first = await reader.read();
  assert.match(new TextDecoder().decode(first.value), /message_start/);
  await reader.cancel();
  assert.equal(primary.cancelled, 1);
  assert.equal(upstreamSignal.aborted, true);
});

test('rate-limited provider allows just one recovery probe across models', async () => {
  let clock = 1000;
  let calls = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const route = createProxyRouter({
    now: () => clock,
    request: async (_url, init) => {
      const { model } = JSON.parse(init.body);
      if (model === 'backup') return Response.json({ choices: [{ message: { content: 'backup' } }] });
      calls++;
      if (calls === 1) return new Response('rate limit', { status: 429, headers: { 'Retry-After': '1' } });
      await gate;
      return Response.json({ choices: [{ message: { content: 'recovered' } }] });
    },
  });
  const payload = { messages: [{ role: 'user', content: 'hi' }] };
  const models = ['ollama/a', 'lmstudio/backup'];
  assert.equal((await route(models, payload)).source, 'lmstudio');
  clock += 1000;
  const probe = route(models, payload);
  try {
    assert.equal(route.stats().circuits.halfOpen, 1);
    const concurrent = route(['ollama/b', 'lmstudio/backup'], payload);
    const inFlight = calls;
    release();
    const result = await concurrent;
    assert.equal(result.source, 'lmstudio');
    assert.equal(inFlight, 2);
  } finally { release(); await probe; }
  assert.equal(route.stats().circuits.halfOpen, 0);
  assert.equal((await route(models, payload)).source, 'ollama');
});

test('retryable failures trip at threshold, failed probe backs off, success resets', async () => {
  let clock = 1000;
  let calls = 0;
  let status = 503;
  let retryAfter;
  const route = createProxyRouter({
    now: () => clock, failureThreshold: 2, breakerCooldownMs: 1000, breakerMaxCooldownMs: 4000,
    request: async () => {
      calls++;
      if (status === 200) return Response.json({ choices: [{ message: { content: 'ok' } }] });
      return new Response('busy', { status, headers: retryAfter ? { 'Retry-After': retryAfter } : {} });
    },
  });
  const run = () => route(['ollama/a'], { messages: [{ role: 'user', content: 'hi' }] });
  await assert.rejects(run, /No model answered/);
  await assert.rejects(run, /No model answered/);
  await assert.rejects(run, /No model answered/);
  assert.equal(calls, 2);
  clock += 1000;
  retryAfter = '5';
  await assert.rejects(run, /No model answered/);
  clock += 4000; // Retry-After exceeds the configured backoff cap
  await assert.rejects(run, /No model answered/);
  assert.equal(calls, 3);
  clock += 1000;
  status = 200;
  await run();
  assert.equal(route.stats().circuits.open, 0);
  status = 503;
  await assert.rejects(run, /No model answered/);
  await assert.rejects(run, /No model answered/);
  assert.equal(calls, 6);
});

test('aborted or client-error recovery probes release their slot without tripping', async () => {
  let clock = 1000;
  let status = 429;
  const route = createProxyRouter({
    now: () => clock,
    request: async (_url, init) => {
      if (init.signal.aborted) throw new Error('aborted');
      if (status === 200) return Response.json({ choices: [{ message: { content: 'ok' } }] });
      return new Response('failure', { status, headers: { 'Retry-After': '1' } });
    },
  });
  const payload = { messages: [{ role: 'user', content: 'hi' }] };
  const run = (opts) => route(['ollama/a'], payload, opts);
  await assert.rejects(run(), /No model answered/);
  clock += 1000;
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(run({ signal: controller.signal }), /Request aborted/);
  status = 400;
  await assert.rejects(run(), /HTTP 400/);
  assert.equal(route.stats().circuits.halfOpen, 1);
  status = 200;
  await run();
  assert.equal(route.stats().circuits.halfOpen, 0);
});

test('model circuit isolation keeps same-provider alternatives available', async () => {
  let clock = 1000;
  const called = [];
  const route = createProxyRouter({
    now: () => clock, failureThreshold: 1, breakerCooldownMs: 1000,
    request: async (_url, init) => {
      const { model } = JSON.parse(init.body);
      called.push(model);
      return model === 'bad' ? new Response('busy', { status: 503 })
        : Response.json({ choices: [{ message: { content: 'ok' } }] });
    },
  });
  const run = () => route(['ollama/bad', 'ollama/good'], { messages: [{ role: 'user', content: 'hi' }] });
  assert.equal((await run()).model, 'good');
  assert.equal((await run()).model, 'good');
  assert.deepEqual(called, ['bad', 'good', 'good']);
  clock += 1000;
  assert.equal((await run()).model, 'good');
  assert.deepEqual(called, ['bad', 'good', 'good', 'bad', 'good']);
});

test('streaming recovery holds the probe slot until the first usable chunk', async () => {
  let clock = 1000;
  let calls = 0;
  let streamController;
  const frame = 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n';
  const route = createProxyRouter({
    now: () => clock,
    request: async (_url, init) => {
      const { model } = JSON.parse(init.body);
      if (model === 'backup') return sseResponse([frame, 'data: [DONE]\n\n']);
      calls++;
      if (calls === 1) return new Response('limit', { status: 429, headers: { 'Retry-After': '1' } });
      const stream = new ReadableStream({ start(controller) { streamController = controller; } });
      return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
    },
  });
  const run = () => route(['ollama/a', 'lmstudio/backup'], { stream: true, messages: [{ role: 'user', content: 'hi' }] });
  const first = await run();
  assert.equal(first.source, 'lmstudio');
  await new Response(first.stream).text();
  clock += 1000;
  const probe = run();
  try {
    assert.equal(route.stats().circuits.halfOpen, 1);
    const probeController = streamController;
    const other = run();
    // Release even on a broken implementation, so a failed test won't hang.
    const concurrentCalls = calls;
    for (const controller of new Set([probeController, streamController])) {
      controller.enqueue(new TextEncoder().encode(frame));
      controller.close();
    }
    const fallback = await other;
    assert.equal(fallback.source, 'lmstudio');
    assert.equal(concurrentCalls, 2);
    assert.match(await new Response(fallback.stream).text(), /ok/);
  } finally {
    try { streamController.close(); } catch {}
  }
  const result = await probe;
  assert.equal(result.source, 'ollama');
  assert.match(await new Response(result.stream).text(), /ok/);
  assert.equal(route.stats().circuits.halfOpen, 0);
});

test('losing half-open hedge releases its probe without failure or false recovery', async () => {
  let clock = 1000;
  const store = createStateStore({ now: () => clock });
  const stalled = controlledSse();
  let mode = 'limit';
  let calls = 0;
  const route = createProxyRouter({
    now: () => clock, store, hedgeAfterMs: 5,
    request: async (_url, init) => {
      const { model } = JSON.parse(init.body);
      if (model === 'secondary') return sseResponse([event('backup')]);
      calls++;
      if (mode === 'limit') return new Response('limit', { status: 429, headers: { 'Retry-After': '1' } });
      if (mode === 'stall') return stalled.response;
      return sseResponse([event('recovered')]);
    },
  });
  await new Response((await route(hedgeModels, hedgePayload)).stream).text();
  clock += 1000;
  mode = 'stall';
  const hedged = await route(hedgeModels, hedgePayload);
  assert.equal(hedged.source, 'lmstudio');
  await new Response(hedged.stream).text();
  assert.equal(stalled.cancelled, 1);
  assert.equal(store.circuitStatus('ollama'), 'halfOpen');
  assert.equal(route.stats().by_provider.ollama.failed, 1);
  mode = 'recover';
  const retry = await route(hedgeModels, hedgePayload);
  assert.equal(retry.source, 'ollama');
  await new Response(retry.stream).text();
  assert.equal(calls, 3);
  assert.equal(store.circuitStatus('ollama'), 'closed');
});

test('half-open provider reservation also excludes speculative request to another model of that provider', async () => {
  let clock = 1000;
  const store = createStateStore({ now: () => clock });
  const calls = [];
  const primary = controlledSse();
  let limited = true;
  const route = createProxyRouter({
    now: () => clock, store, hedgeAfterMs: 5,
    request: async (_url, init) => {
      const { model } = JSON.parse(init.body);
      calls.push(model);
      if (limited) return new Response('limit', { status: 429, headers: { 'Retry-After': '1' } });
      if (model === 'primary') return primary.response;
      primary.push(event('recovered'));
      primary.close();
      return controlledSse().response;
    },
  });
  await assert.rejects(route(['ollama/primary'], hedgePayload), /No model answered/);
  clock += 1000;
  limited = false;
  const result = await route(['ollama/primary', 'ollama/sibling', 'lmstudio/secondary'], hedgePayload);
  assert.equal(result.source, 'ollama');
  assert.deepEqual(calls, ['primary', 'primary', 'secondary']);
  await new Response(result.stream).text();
  assert.equal(store.circuitStatus('ollama'), 'closed');
});

test('synthetic Anthropic-translated stream reports postcommit SSE error and releases winner', {timeout: 3000}, async () => {
  const primary = controlledSse();
  let signal;
  let calls = 0;
  const route = createProxyRouter({
    env: {}, timeout: 500,
    request: async (_url, init) => {
      calls += 1;
      signal = init.signal;
      primary.push(event('partial fixture response'));
      return primary.response;
    },
  });
  const result = await route(hedgeModels, hedgePayload, {clientApi: 'anthropic'});
  primary.push('data: {"choices":[{"delta":{"content":""},"finish_reason":"error"}],"error":{"code":429,"message":"private fixture diagnostics"}}\n\n');
  // Leave the provider stream open to prove the translator releases it, rather than waiting for EOF.
  const output = await new Response(result.stream).text();
  assert.match(output, /partial fixture response/);
  assert.match(output, /event: error\ndata: {"type":"error","error":{"type":"api_error","message":"Upstream stream failed"}}/);
  assert.doesNotMatch(output, /message_stop|message_delta|private fixture diagnostics/);
  assert.equal(calls, 1);
  assert.equal(signal.aborted, true);
  assert.equal(primary.cancelled, 1);
});

test('synthetic Anthropic request still fails over before commitment on SSE error', {timeout: 3000}, async () => {
  const calls = [];
  const route = createProxyRouter({
    env: {}, timeout: 500,
    request: async (url) => {
      calls.push(url);
      if (calls.length === 1) return sseResponse(['data: {"error":{"code":503}}\n\n']);
      return sseResponse([event('backup fixture response'), 'data: [DONE]\n\n']);
    },
  });
  const result = await route(hedgeModels, hedgePayload, {clientApi: 'anthropic'});
  const output = await new Response(result.stream).text();
  assert.equal(result.source, 'lmstudio');
  assert.equal(calls.length, 2);
  assert.match(output, /backup fixture response/);
  assert.match(output, /event: message_stop/);
  assert.doesNotMatch(output, /event: error/);
});
