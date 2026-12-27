#!/usr/bin/env node
import {spawn} from 'node:child_process';
import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {dirname,resolve} from 'node:path';
import {discoverModels,listProviderIds,providerKey,providerStatus,PROVIDERS} from './adapters.mjs';
import {buildInitConfig,isLoopbackHost,loadConfig,resolveConfigPath} from './config.mjs';
import {formatDoctor,runDoctor} from './doctor.mjs';
import {createProxyServer} from './proxy.mjs';
import {createRouter} from './router.mjs';
import {createStateStore,defaultStatePath} from './state.mjs';

const HELP = `fma init [--output fma.json] [--force]
fma launch <claude|cursor|cline|opencode> [--config path] [--models m1,m2,...] [--strategy order|fastest] [-- ...tool args]
fma models <${listProviderIds().join('|')}|all> [model ...]
fma chat source/model [fallback ...]   < prompt.txt
fma serve [--config path] [--host 127.0.0.1] [--port 4141] [--models m1,m2,...] [--auto]
          [--strategy order|fastest] [--timeout ms] [--hedge-after ms] [--token secret]
fma doctor [source ...]
fma openai-to-anthropic|openai-to-gemini|anthropic-to-openai model < request.json

Providers: ollama, lmstudio, openrouter, groq, cerebras, mistral, gemini
When serve has no --models, FMA_MODELS, or fma.json models (or --auto is set),
it auto-discovers reachable local + key-configured providers.
FMA_CONFIG_PATH sets the default config file (auto-detects ./fma.json).
FMA_MODELS sets comma-separated models for serve when --models is omitted.
FMA_PROXY_TOKEN sets the bearer/x-api-key token for /v1/* and /stats.
FMA_STATE_PATH overrides the local cooldown/latency cache path.
Only chat, launch, and serve send prompts. Each configured fallback may receive the same prompt.`;

async function autoDiscoverModels({localTimeout = 2000, remoteTimeout = 6000, maxPerProvider = 2} = {}) {
  const picked = [];
  for (const id of listProviderIds()) {
    const p = PROVIDERS[id];
    if (!p.local && !providerKey(id)) continue;
    try {
      const rows = await discoverModels(id, {timeout: p.local ? localTimeout : remoteTimeout});
      const ranked = [...rows].sort((a, b) => {
        const at = a?.tools === true ? 1 : 0;
        const bt = b?.tools === true ? 1 : 0;
        if (bt !== at) return bt - at;
        return (b?.context ?? 0) - (a?.context ?? 0);
      });
      for (const row of ranked.slice(0, maxPerProvider)) {
        if (typeof row?.model === 'string' && row.model.trim()) picked.push(row.model.trim());
      }
    } catch {
      // Skip unreachable providers during auto-discovery.
    }
  }
  return [...new Set(picked)];
}

function parseModelsList(raw) {
  return raw.split(',').map(s => s.trim()).filter(Boolean);
}

function parseIntInRange(raw, label, min, max) {
  if (raw.trim() === '') throw Error(`${label} must be an integer between ${min} and ${max}.`);
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw Error(`${label} must be an integer between ${min} and ${max}.`);
  }
  return parsed;
}

function parseInitArgs(argv) {
  let output = 'fma.json';
  let force = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    const value = eq === -1 ? undefined : arg.slice(eq + 1);
    const next = () => {
      if (value !== undefined) return value;
      if (i + 1 >= argv.length) throw Error(`Missing value for ${flag}.`);
      return argv[++i];
    };
    if (flag === '--output') {
      const target = next().trim();
      if (!target) throw Error('Output path must be non-empty.');
      output = target;
    } else if (flag === '--force' && value === undefined) {
      force = true;
    } else {
      throw Error(`Unknown option: ${flag}`);
    }
  }
  return {output, force};
}

function parseServeArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    const value = eq === -1 ? undefined : arg.slice(eq + 1);
    const next = () => {
      if (value !== undefined) return value;
      if (i + 1 >= argv.length) throw Error(`Missing value for ${flag}.`);
      return argv[++i];
    };
    if (flag === '--config') opts.config = next();
    else if (flag === '--host') opts.host = next();
    else if (flag === '--port') opts.port = parseIntInRange(next(), 'Port', 0, 65535);
    else if (flag === '--models') opts.models = next();
    else if (flag === '--strategy') {
      const s = next().trim();
      if (s !== 'order' && s !== 'fastest') {
        throw Error('Strategy must be "order" or "fastest".');
      }
      opts.strategy = s;
    } else if (flag === '--timeout') {
      opts.timeout = parseIntInRange(next(), 'Timeout', 1000, 300000);
    } else if (flag === '--hedge-after') {
      opts.hedgeAfterMs = parseIntInRange(next(), 'Hedge delay', 0, 300000);
    } else if (flag === '--auto' && value === undefined) {
      opts.auto = true;
    } else if (flag === '--token') {
      opts.token = next();
    } else {
      throw Error(`Unknown option: ${flag}`);
    }
  }
  return opts;
}

const [cmd, ...args] = process.argv.slice(2);
try {
  if (!cmd || cmd === '--help' || cmd === '-h') {
    console.log(HELP);
  } else if (cmd === 'init') {
    const {output, force} = parseInitArgs(args);
    const outputPath = resolve(output);
    if (existsSync(outputPath) && !force) {
      throw Error(`Config already exists at ${outputPath}. Pass --force to overwrite.`);
    }
    const discovered = await autoDiscoverModels({localTimeout: 2000, remoteTimeout: 5000, maxPerProvider: 2});
    const configuredRemote = providerStatus().filter(p => !p.local && p.configured).map(p => p.id);
    const {config, snippets} = buildInitConfig({models: discovered});
    mkdirSync(dirname(outputPath), {recursive: true});
    writeFileSync(outputPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
    console.log(`Wrote ${outputPath} (${config.models.length} model${config.models.length === 1 ? '' : 's'} discovered)`);
    if (configuredRemote.length > 0) {
      console.log(`Configured remote providers (env keys detected): ${configuredRemote.join(', ')}`);
    } else {
      console.log('Configured remote providers (env keys detected): none');
    }
    console.log('\ncurl:\n' + snippets.curl);
    console.log('\nCursor:\n' + snippets.cursor);
    console.log('\nCline:\n' + snippets.cline);
    console.log('\nOpenCode:\n' + snippets.opencode);
    console.log('\nClaude Code:\n' + snippets.claudeCode);
  } else if (cmd === 'launch') {
    const tool = (args[0] ?? '').toLowerCase();
    if (!['claude', 'cursor', 'cline', 'opencode'].includes(tool)) {
      throw Error('Usage: fma launch <claude|cursor|cline|opencode> [options] [-- tool-args]');
    }
    const rest = args.slice(1);
    const sep = rest.indexOf('--');
    const flagArgs = sep === -1 ? rest : rest.slice(0, sep);
    const toolArgs = sep === -1 ? [] : rest.slice(sep + 1);
    const opts = parseServeArgs(flagArgs);
    const configPath = resolveConfigPath({explicit: opts.config});
    const config = configPath ? loadConfig(configPath) : null;
    const strategy = opts.strategy ?? config?.strategy ?? 'fastest';
    const timeout = opts.timeout ?? config?.timeout ?? 30000;
    const envModels = process.env.FMA_MODELS;
    let models = opts.models !== undefined
      ? parseModelsList(opts.models)
      : (typeof envModels === 'string' && envModels.trim() !== ''
        ? parseModelsList(envModels)
        : (config?.models ?? []));
    if (tool !== 'claude') {
      const {snippets} = buildInitConfig({models, strategy});
      const label = tool === 'cursor' ? 'Cursor' : tool === 'cline' ? 'Cline' : 'OpenCode';
      const body = tool === 'cursor' ? snippets.cursor : tool === 'cline' ? snippets.cline : snippets.opencode;
      console.log(`${label} (start proxy with: fma serve --strategy ${strategy})\n\n${body}`);
    } else {
      if (models.length === 0 || opts.auto) {
        models = await autoDiscoverModels();
      }
      if (models.length === 0) {
        throw Error('No reachable local or key-configured providers found. Start Ollama/LM Studio or set GROQ_API_KEY / GEMINI_API_KEY / OPENROUTER_API_KEY.');
      }
      const store = createStateStore({path: defaultStatePath()});
      const proxy = createProxyServer({
        host: '127.0.0.1',
        port: 0,
        models,
        store,
        timeout,
        failureThreshold: config?.failureThreshold,
        strategy,
        aliases: config?.aliases ?? {},
        customProviders: config?.customProviders ?? {},
        authToken: 'fma-session',
      });
      const info = await proxy.listen();
      console.error(`fma launch claude -> ${info.url} (${models.length} model${models.length === 1 ? '' : 's'}, strategy=${strategy})`);
      const exitCode = await new Promise((done) => {
        const child = spawn('claude', toolArgs, {
          stdio: 'inherit',
          shell: process.platform === 'win32',
          env: {
            ...process.env,
            ANTHROPIC_BASE_URL: info.url,
            ANTHROPIC_AUTH_TOKEN: 'fma-session',
          },
        });
        child.on('error', (err) => {
          console.error(`Failed to launch claude: ${err.message}`);
          done(1);
        });
        child.on('exit', (code) => done(code ?? 0));
      });
      store.flush();
      await proxy.close();
      process.exitCode = exitCode;
    }
  } else if (cmd === 'models') {
    const source = args[0];
    const filter = args.slice(1);
    let rows;
    if (source === 'all') {
      const results = [];
      for (const id of listProviderIds()) {
        const p = PROVIDERS[id];
        if (!p.local && id !== 'openrouter' && !providerKey(id)) continue;
        try {
          results.push(...await discoverModels(id));
        } catch {
          // Skip unreachable providers when querying all catalogs.
        }
      }
      rows = results.sort((a, b) => (b.context ?? 0) - (a.context ?? 0));
    } else {
      rows = await discoverModels(source);
    }
    console.log(JSON.stringify(rows.filter(r => !filter.length || filter.includes(r.model)), null, 2));
  } else if (cmd === 'chat') {
    const answer = await createRouter()(args, readFileSync(0, 'utf8'));
    console.log(JSON.stringify(answer, null, 2));
  } else if (cmd === 'doctor') {
    const store = createStateStore({path: defaultStatePath()});
    const report = await runDoctor({sources: args.length ? args : undefined, store});
    store.flush();
    console.log(formatDoctor(report));
  } else if (cmd === 'serve') {
    const opts = parseServeArgs(args);
    const configPath = resolveConfigPath({explicit: opts.config});
    const config = configPath ? loadConfig(configPath) : null;
    const host = opts.host ?? config?.host ?? '127.0.0.1';
    const port = opts.port ?? config?.port ?? 4141;
    const strategy = opts.strategy ?? config?.strategy ?? 'order';
    const timeout = opts.timeout ?? config?.timeout ?? 30000;
    const hedgeAfterMs = opts.hedgeAfterMs ?? config?.hedgeAfterMs ?? 0;
    const authToken = opts.token ?? process.env.FMA_PROXY_TOKEN ?? '';
    const envModels = process.env.FMA_MODELS;
    let models = opts.models !== undefined
      ? parseModelsList(opts.models)
      : (typeof envModels === 'string' && envModels.trim() !== ''
        ? parseModelsList(envModels)
        : (config?.models ?? []));
    if (opts.auto || models.length === 0) {
      const discovered = await autoDiscoverModels();
      if (discovered.length > 0) {
        models = [...new Set([...models, ...discovered])];
        console.error(`Auto-discovered ${discovered.length} model${discovered.length === 1 ? '' : 's'}.`);
      }
    }
    const aliases = config?.aliases ?? {};
    const customProviders = config?.customProviders ?? {};
    if (!isLoopbackHost(host) && !authToken) {
      console.error(`Warning: binding to non-loopback host "${host}" without --token or FMA_PROXY_TOKEN.`);
    }
    const store = createStateStore({path: defaultStatePath()});
    const proxy = createProxyServer({
      host,
      port,
      models,
      store,
      timeout,
      hedgeAfterMs,
      failureThreshold: config?.failureThreshold,
      strategy,
      aliases,
      customProviders,
      authToken,
    });
    const info = await proxy.listen();
    const aliasCount = Object.keys(aliases).length;
    console.log(
      `Listening on ${info.url} (${models.length} model${models.length === 1 ? '' : 's'}, strategy=${strategy}, ${aliasCount} alias${aliasCount === 1 ? '' : 'es'})`
    );
    let closing = false;
    const shutdown = () => {
      if (closing) return;
      closing = true;
      store.flush();
      proxy.close().finally(() => process.exit(0));
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  } else {
    const {convertRequest} = await import('./convert.mjs');
    let input;
    try { input = JSON.parse(readFileSync(0, 'utf8').replace(/^\uFEFF/, '')); }
    catch { throw Error('Expected a JSON request on stdin.'); }
    console.log(JSON.stringify(convertRequest(cmd, args[0], input), null, 2));
  }
} catch (error) {
  console.error(error instanceof SyntaxError ? 'Malformed provider response.' : error.message);
  process.exitCode = 1;
}
