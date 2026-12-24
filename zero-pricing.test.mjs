import test from 'node:test';
import assert from 'node:assert/strict';
import { catalog } from './router.mjs';

test('openrouter accepts only zero prices', async () => {
  const model = (id, price) => ({
    id, pricing: { prompt: price, completion: price }, context_length: 8192
  });
  const data = [
    model('demo/good1:free', '0.0'),
    model('demo/good2:free', '0.000000'),
    ...['0.01', '', ' ', 'NaN', undefined].map((p, i) => model(`demo/bad${i}:free`, p))
  ];
  const rows = await catalog('openrouter', async () =>
    new Response(JSON.stringify({ data }), { status: 200 }));
  const out = JSON.stringify(rows);

  assert.ok(out.includes('demo/good1:free'));
  assert.ok(out.includes('demo/good2:free'));
  assert.ok(!out.includes('demo/bad'));
});
