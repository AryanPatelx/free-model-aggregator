import { test } from 'node:test';
import assert from 'node:assert/strict';
import { convertRequest } from './lib/convert.ts';
import { openAIToGeminiRequest } from './lib/wire.ts';

const withSchema = schema => ({
  messages: [{ role: 'user', content: 'Return a count' }],
  response_format: { type: 'json_schema', json_schema: { name: 'count', strict: true, schema } },
});

test('Gemini requests carry the response schema unchanged', () => {
  const schema = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    properties: {
      count: { type: 'integer', minimum: 0, default: 1 },
      // Property names that are also keywords.
      pattern: { type: 'string' },
      const: { anyOf: [{ type: 'string', enum: ['a', 'b'] }, { type: 'null' }] },
      next: { $ref: '#/$defs/node' },
    },
    required: ['count'],
    additionalProperties: false,
    $defs: { node: { type: 'array', items: { type: 'number' }, minItems: 1 } },
  };
  const input = withSchema(schema);
  const expected = { responseMimeType: 'application/json', responseJsonSchema: schema };
  assert.deepEqual(openAIToGeminiRequest(input, 'demo').generationConfig, expected);
  assert.deepEqual(convertRequest('openai-to-gemini', 'demo', input).generationConfig, expected);
  assert.deepEqual(openAIToGeminiRequest(withSchema({}), 'demo').generationConfig.responseJsonSchema, {});
});

test('Gemini JSON mode without a schema stays as it was', () => {
  const messages = [{ role: 'user', content: 'hi' }];
  for (const response_format of [{ type: 'json_object' }, { type: 'json_schema' }, { type: 'json_schema', json_schema: { name: 'x' } }, withSchema(null).response_format]) {
    assert.deepEqual(convertRequest('openai-to-gemini', 'demo', { messages, response_format }).generationConfig, { responseMimeType: 'application/json' });
  }
  assert.equal(convertRequest('openai-to-gemini', 'demo', { messages, response_format: { type: 'text' } }).generationConfig, undefined);
});

test('Gemini requests reject response schemas they cannot carry', () => {
  const cases = [
    [{ type: 'string', pattern: '^a' }, 'schema.pattern'],
    [{ type: 'integer', divisibleBy: 2 }, 'schema.divisibleBy'],
    [{ $ref: '#n', $defs: { n: { $dynamicAnchor: 'n', type: 'integer' } } }, 'schema.$defs.n.$dynamicAnchor'],
    [{ type: 'object', properties: { kind: { const: 'a' } } }, 'schema.properties.kind.const'],
    [{ type: 'array', items: { type: 'string', minLength: 1 } }, 'schema.items.minLength'],
    [{ prefixItems: [{ type: 'string' }, { not: {} }] }, 'schema.prefixItems[1].not'],
    [{ anyOf: [{ allOf: [] }] }, 'schema.anyOf[0].allOf'],
    [{ oneOf: [{ multipleOf: 2 }] }, 'schema.oneOf[0].multipleOf'],
    [{ additionalProperties: { maxLength: 3 } }, 'schema.additionalProperties.maxLength'],
    [{ $defs: { a: { uniqueItems: true } } }, 'schema.$defs.a.uniqueItems'],
    [{ items: [{ type: 'string', pattern: '^a' }] }, 'schema.items (use prefixItems for a tuple)'],
    [{ definitions: {} }, 'schema.definitions'],
    [{ $ref: '#/$defs/a', description: 'x', $defs: { a: {} } }, 'schema.description (next to $ref)'],
    [{ enum: ['a', null] }, 'schema.enum (only strings and numbers)'],
  ];
  for (const [schema, where] of cases) {
    assert.throws(
      () => convertRequest('openai-to-gemini', 'demo', withSchema(schema)),
      { message: `Response schema keyword not supported on the openai-to-gemini route: ${where}.` },
    );
    // Only this route has the limit.
    assert.doesNotThrow(() => convertRequest('openai-to-anthropic', 'demo', withSchema(schema)));
  }
  for (const schema of ['object', [], 1]) {
    assert.throws(() => convertRequest('openai-to-gemini', 'demo', withSchema(schema)), {
      message: 'Expected response_format.json_schema.schema to be a JSON object.',
    });
  }
});
