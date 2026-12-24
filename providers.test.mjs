import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCatalog, probeProvider, RATINGS_SCHEMA } from './lib/providers.ts';

const provider = { id: 'demo', name: 'demo', wire: 'gemini', auth: 'none', base: '/demo', key_env: '', key: '' };

function mockPages(t, pages) {
  let index = 0;
  return t.mock.method(globalThis, 'fetch', async () => {
    const page = pages[index++];
    if (page instanceof Error) throw page;
    return page instanceof Response ? page : Response.json(page);
  });
}

test('Gemini follows page tokens in order and stops after the final page', async (t) => {
  const fetch = mockPages(t, [
    { models: [{ name: 'models/a' }, { name: 'models/b' }], nextPageToken: 'token-1' },
    { models: [{ name: 'models/c' }, { name: 'models/d' }], nextPageToken: 'token-2' },
    { models: [{ name: 'models/e' }] },
  ]);
  const probe = await probeProvider('https://example.invalid', provider);
  assert.equal(probe.ok, true);
  assert.deepEqual(probe.models.map(m => m.id), ['a', 'b', 'c', 'd', 'e']);
  assert.deepEqual(fetch.mock.calls.map(({ arguments: [url] }) => new URL(url).search), ['', '?pageToken=token-1', '?pageToken=token-2']);
});

test('Gemini keeps opaque tokens, authentication and query parameters on the configured endpoint', async (t) => {
  const tokens = ['abc+/=&value', 'https://other.invalid/path?x=1'];
  const fetch = mockPages(t, [
    { models: [{ name: 'models/z' }], nextPageToken: tokens[0] },
    { models: [], nextPageToken: tokens[1] },
    { models: [{ name: 'models/a' }], nextPageToken: '' },
  ]);
  const probe = await probeProvider('https://example.invalid', {
    ...provider, base: 'https://demo.invalid/api/?region=west/', auth: 'x-goog-api-key', key: 'dummy',
  });
  assert.deepEqual(probe.models.map(m => m.id), ['z', 'a']);
  assert.equal(fetch.mock.callCount(), 3);
  for (const [i, { arguments: [url, options] }] of fetch.mock.calls.entries()) {
    const request = new URL(url);
    assert.equal(request.origin + request.pathname, 'https://demo.invalid/api/v1beta/models');
    assert.equal(request.searchParams.get('region'), 'west/');
    assert.equal(request.searchParams.get('pageToken'), i === 0 ? null : tokens[i - 1]);
    assert.equal(options.headers['x-goog-api-key'], 'dummy');
    assert.equal(options.redirect, 'error');
  }
});

test('Gemini rejects repeated, cyclic and malformed tokens without returning partial models', async (t) => {
  for (const tokens of [['A', 'A'], ['A', 'B', 'A'], [42], [null]]) {
    await t.test(JSON.stringify(tokens), async (t) => {
      const fetch = mockPages(t, tokens.map(nextPageToken => ({ models: [{ name: 'models/a' }], nextPageToken })));
      const probe = await probeProvider('https://example.invalid', provider);
      assert.equal(fetch.mock.callCount(), tokens.length);
      assert.equal(probe.ok, false);
      assert.deepEqual(probe.models, []);
      assert.match(probe.error, /nextPageToken/);
    });
  }
});

test('Gemini discards earlier models when the second page fails', async (t) => {
  const cases = [
    ['HTTP error', new Response(null, { status: 503 }), 503],
    ['invalid catalog', Response.json({}), 200],
    ['invalid JSON', new Response('bad'), 0],
    ['network error', new Error('failed: pageToken=private'), 0],
  ];
  for (const [name, response, status] of cases) {
    await t.test(name, async (t) => {
      const fetch = mockPages(t, [{ models: [{ name: 'models/a' }], nextPageToken: 'private' }, response]);
      const probe = await probeProvider('https://example.invalid', provider);
      assert.equal(fetch.mock.callCount(), 2);
      assert.equal(probe.ok, false);
      assert.equal(probe.status, status);
      assert.deepEqual(probe.models, []);
      assert.doesNotMatch(probe.error, /private/);
    });
  }
});

test('Gemini shares one timeout budget across pages', async (t) => {
  const controller = new AbortController();
  const timeout = t.mock.method(AbortSignal, 'timeout', () => controller.signal);
  const fetch = t.mock.method(globalThis, 'fetch', async (_, { signal }) => {
    if (fetch.mock.callCount() === 1) controller.abort(new DOMException('expired', 'TimeoutError'));
    signal.throwIfAborted();
    return Response.json({ models: [{ name: 'models/a' }], nextPageToken: 'next' });
  });
  const probe = await probeProvider('https://example.invalid', provider, 123);
  assert.equal(fetch.mock.callCount(), 2);
  assert.deepEqual(timeout.mock.calls.map(call => call.arguments), [[123]]);
  assert.equal(fetch.mock.calls[0].arguments[1].signal, fetch.mock.calls[1].arguments[1].signal);
  assert.equal(probe.ok, false);
  assert.equal(probe.status, 0);
  assert.deepEqual(probe.models, []);
});

test('Gemini accepts a final page at the limit and rejects further continuation', async (t) => {
  for (const more of [false, true]) {
    await t.test(more ? 'continued' : 'complete', async (t) => {
      let calls = 0;
      t.mock.method(globalThis, 'fetch', async () => {
        if (++calls > 100) throw Error('Exceeded page limit');
        return Response.json({ models: [{ name: 'models/' + calls }], nextPageToken: more || calls < 100 ? String(calls) : '' });
      });
      const probe = await probeProvider('https://example.invalid', provider);
      assert.equal(calls, 100);
      assert.equal(probe.ok, !more);
      assert.equal(probe.models.length, more ? 0 : 100);
    });
  }
});

test('OpenAI and Anthropic ignore Gemini page tokens', async (t) => {
  const fetch = mockPages(t, ['openai', 'anthropic'].map(() => ({ data: [{ id: 'a' }], nextPageToken: 'next' })));
  for (const wire of ['openai', 'anthropic']) {
    const probe = await probeProvider('https://example.invalid', { ...provider, wire });
    assert.deepEqual(probe.models.map(m => m.id), ['a']);
  }
  assert.equal(fetch.mock.callCount(), 2);
});

test('catalog pricing distinguishes confirmed zero, nonzero and unknown prices', async (t) => {
  const cases = [
    ['zero', { prompt: '0', completion: 0 }, true],
    ['nonzero', { prompt: '0', completion: '0.01' }, false],
    ['mixed', { prompt: 1, completion: null }, false],
    ['partial', { prompt: '0', completion: null }, null],
    ['blank', { prompt: 0, completion: ' ' }, null],
    ['malformed', { prompt: 0, completion: 'unknown' }, null],
    ['boolean', { prompt: 0, completion: false }, null],
    ['empty', {}, null],
    ['absent', undefined, null],
  ];
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({
    models: cases.map(([id, pricing]) => ({ name: 'models/' + id, pricing })),
  }));

  const probe = await probeProvider('https://example.invalid', provider);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(probe.ok, true);
  assert.deepEqual(probe.models.map(({ id, free }) => [id, free]), cases.map(([id, , expected]) => [id, expected]));

  const catalog = buildCatalog('https://example.invalid', [probe], null);
  assert.deepEqual(catalog.providers[0].models.filter(model => model.free).map(model => model.id), ['zero']);
});

test('explicit catalog and rating free flags still override pricing inference', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ models: [
    { name: 'models/explicit-free', free: true, pricing: { prompt: 1, completion: null } },
    { name: 'models/explicit-paid', free: false, pricing: { prompt: 0, completion: 0 } },
    { name: 'models/unknown', pricing: { prompt: 0, completion: null } },
    { name: 'models/zero', pricing: { prompt: '0', completion: 0 } },
  ] }));

  const probe = await probeProvider('https://example.invalid', provider);
  assert.equal(probe.ok, true);
  const rating = (model, free) => ({
    provider: provider.id, model, free, rating_milli: 0, context_length: null,
    tools: false, vision: false, json: false,
  });
  const ratings = {
    schema: RATINGS_SCHEMA, ratings: [rating('unknown', true), rating('zero', false)], best: [],
  };
  const catalog = buildCatalog('https://example.invalid', [probe], ratings);
  assert.deepEqual(catalog.providers[0].models.map(({ id, free }) => [id, free]), [
    ['explicit-free', true], ['explicit-paid', false], ['unknown', true], ['zero', false],
  ]);
});


test('catalog probe rejects malformed responses and accepts empty catalogs on each wire', async (t) => {
  for (const [wire, key] of [['gemini', 'models'], ['openai', 'data'], ['anthropic', 'data']]) {
    await t.test(wire, async (t) => {
      const cases = [
        [null, /expected a JSON object/],
        [{}, new RegExp('expected a "' + key + '" array')],
        [{ [key]: 'unavailable' }, new RegExp('expected a "' + key + '" array')],
        [{ [key]: [], error: { message: 'provider unavailable' } }, /returned an error envelope/],
        [{ [key]: [] }, null],
      ];
      let body;
      t.mock.method(globalThis, 'fetch', async () => Response.json(body));

      for (const [payload, expectedError] of cases) {
        body = payload;
        const probe = await probeProvider('https://example.invalid', { ...provider, wire });
        assert.equal(probe.status, 200);
        assert.deepEqual(probe.models, []);
        const catalog = buildCatalog('https://example.invalid', [probe], null);
        if (expectedError === null) {
          assert.equal(probe.ok, true);
          assert.equal(probe.error, null);
          assert.equal(catalog.providers.length, 1);
          assert.deepEqual(catalog.providers[0].models, []);
        } else {
          assert.equal(probe.ok, false);
          assert.match(probe.error, expectedError);
          assert.deepEqual(catalog.providers, []);
        }
      }
    });
  }
});
