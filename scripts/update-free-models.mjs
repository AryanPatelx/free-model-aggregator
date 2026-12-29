import { readFileSync, writeFileSync } from 'node:fs';

const URL = 'https://openrouter.ai/api/v1/models';

const isZeroPrice = (value) =>
  (typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')) && Number(value) === 0;

const isFreeOpenRouterSlug = (id) => {
  if (typeof id !== 'string' || !id.endsWith(':free')) return false;
  const prefix = id.slice(0, -5);
  return prefix.length > 0 && !prefix.endsWith('/');
};

const fmtCtx = (n) => {
  if (!Number.isFinite(n) || n <= 0) return '—';
  if (n >= 1000000) return `${Math.round(n / 100000) / 10}M`;
  return `${Math.round(n / 1000)}K`;
};

const res = await fetch(URL, {
  method: 'GET',
  redirect: 'error',
  signal: AbortSignal.timeout(15000),
});
if (!res.ok) throw new Error(`OpenRouter catalog HTTP ${res.status}`);

const body = await res.json();
if (!Array.isArray(body?.data)) throw new Error('OpenRouter catalog malformed model list');

const models = body.data
  .filter(
    (m) =>
      isFreeOpenRouterSlug(m?.id) &&
      isZeroPrice(m?.pricing?.prompt) &&
      isZeroPrice(m?.pricing?.completion),
  )
  .map((m) => ({
    id: `openrouter/${m.id}`,
    provider: 'openrouter',
    name: typeof m.name === 'string' && m.name.trim() ? m.name.trim() : m.id,
    context: Number.isFinite(m.context_length) && m.context_length > 0 ? m.context_length : null,
    tools: Array.isArray(m.supported_parameters) ? m.supported_parameters.includes('tools') : false,
    vision: Array.isArray(m.architecture?.input_modalities)
      ? m.architecture.input_modalities.includes('image')
      : false,
  }))
  .sort((a, b) => (b.context ?? 0) - (a.context ?? 0) || a.id.localeCompare(b.id));

let prevIds = [];
try {
  const prev = await import(`file://${process.cwd().replaceAll('\\', '/')}/docs/free-models.mjs?t=${Date.now()}`);
  if (Array.isArray(prev?.FREE_MODELS)) {
    prevIds = prev.FREE_MODELS.map((m) => m?.id).filter((id) => typeof id === 'string');
  }
} catch {
  // First run or missing previous snapshot.
}
const prevSet = new Set(prevIds);
const nextSet = new Set(models.map((m) => m.id));
const added = models.map((m) => m.id).filter((id) => !prevSet.has(id));
const removed = prevIds.filter((id) => !nextSet.has(id));

// Providers/offers source of truth is docs/data.json (daily maintenance).
// registry/providers.json lags behind; reading it here reverted FREE_OFFERS.
const registry = JSON.parse(readFileSync('docs/data.json', 'utf8'));

const updated = new Date().toISOString().slice(0, 10);
const out = [
  '// Auto-generated daily from OpenRouter public :free catalog + docs/data.json',
  '// Keeps docs/index.html strictly offline (default-src \'self\'; connect-src \'none\').',
  `export const FREE_MODELS_UPDATED = ${JSON.stringify(updated)};`,
  `export const FREE_MODELS_DIFF = ${JSON.stringify({ added, removed }, null, 2)};`,
  `export const FREE_MODELS = ${JSON.stringify(models, null, 2)};`,
  `export const REGISTRY_PROVIDERS = ${JSON.stringify(registry.providers, null, 2)};`,
  `export const FREE_OFFERS = ${JSON.stringify(registry.offers, null, 2)};`,
  '',
].join('\n');

writeFileSync('docs/free-models.mjs', out, 'utf8');

const START = '<!-- FREE_MODELS_TABLE_START -->';
const END = '<!-- FREE_MODELS_TABLE_END -->';
const readme = readFileSync('README.md', 'utf8');
const sIdx = readme.indexOf(START);
const eIdx = readme.indexOf(END);
if (sIdx !== -1 && eIdx !== -1 && eIdx > sIdx) {
  const rows = models.slice(0, 10).map((m) => {
    const caps = [m.tools ? 'tools' : null, m.vision ? 'vision' : null].filter(Boolean).join(', ') || 'text';
    return `| \`${m.id}\` | ${fmtCtx(m.context)} | ${caps} |`;
  });
  const table = [
    START,
    `*Snapshot updated \`${updated}\` (${models.length} verified \`:free\` models on OpenRouter — [browse providers & offers on the live site](https://aryanpatelx.github.io/free-model-aggregator/)).*`,
    '',
    '| Model ID | Context | Capabilities |',
    '| --- | ---: | --- |',
    ...rows,
    END,
  ].join('\n');
  writeFileSync('README.md', readme.slice(0, sIdx) + table + readme.slice(eIdx + END.length), 'utf8');
}

console.log(`Updated docs/free-models.mjs (${models.length} models, ${registry.providers.length} providers, ${registry.offers.length} offers).`);
