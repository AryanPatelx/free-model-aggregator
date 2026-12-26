import { mkdirSync, readFileSync, renameSync, copyFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const MIN_COOLDOWN_MS = 1000;
const MAX_REASON_LENGTH = 120;
const EWMA_ALPHA = 0.3;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function emptyState() {
  return { version: 1, cooldowns: {}, latency: {}, ttft: {}, errors: {} };
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

function isSafeKey(key) {
  return typeof key === 'string' && key.length > 0 && !FORBIDDEN_KEYS.has(key);
}

function sanitizeReason(reason, fallback = 'error') {
  const text = typeof reason === 'string' ? reason : (reason == null ? fallback : String(reason));
  return text.slice(0, MAX_REASON_LENGTH);
}

function normalizeState(raw) {
  const clean = emptyState();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return clean;

  if (raw.cooldowns && typeof raw.cooldowns === 'object' && !Array.isArray(raw.cooldowns)) {
    for (const [key, value] of Object.entries(raw.cooldowns)) {
      if (!isSafeKey(key)) continue;
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        clean.cooldowns[key] = { until: value, reason: 'rate_limit' };
      } else if (value && typeof value === 'object' && Number.isFinite(value.until) && value.until > 0) {
        clean.cooldowns[key] = {
          until: value.until,
          reason: sanitizeReason(value.reason, 'rate_limit')
        };
      }
    }
  }

  for (const metric of ['latency', 'ttft']) {
    if (!raw[metric] || typeof raw[metric] !== 'object' || Array.isArray(raw[metric])) continue;
    for (const [key, value] of Object.entries(raw[metric])) {
      if (!isSafeKey(key) || !value || typeof value !== 'object') continue;
      const ewma = Number(value.ewma);
      const samples = Number(value.samples);
      if (Number.isFinite(ewma) && ewma >= 0 && Number.isInteger(samples) && samples > 0) {
        clean[metric][key] = { ewma: round1(ewma), samples };
      }
    }
  }

  if (raw.errors && typeof raw.errors === 'object' && !Array.isArray(raw.errors)) {
    for (const [key, value] of Object.entries(raw.errors)) {
      if (!isSafeKey(key) || !value || typeof value !== 'object') continue;
      const at = Number(value.at);
      if (Number.isFinite(at) && at > 0) {
        clean.errors[key] = {
          reason: sanitizeReason(value.reason, 'error'),
          at
        };
      }
    }
  }

  if (raw.circuits && typeof raw.circuits === 'object' && !Array.isArray(raw.circuits)) {
    const circuits = {};
    for (const [key, entry] of Object.entries(raw.circuits)) {
      if (!isSafeKey(key) || !entry || typeof entry !== 'object') continue;
      const { failures, until, retries } = entry;
      if (Number.isSafeInteger(failures) && failures >= 0 &&
          Number.isFinite(until) && until >= 0 &&
          Number.isSafeInteger(retries) && retries >= 0 &&
          (failures > 0 || until > 0)) {
        circuits[key] = { failures, until, retries };
      }
    }
    if (Object.keys(circuits).length) clean.circuits = circuits;
  }
  return clean;
}

export function defaultStatePath(env = process.env) {
  const explicit = typeof env?.FMA_STATE_PATH === 'string' ? env.FMA_STATE_PATH.trim() : '';
  if (explicit) return explicit;

  const xdg = typeof env?.XDG_CACHE_HOME === 'string' ? env.XDG_CACHE_HOME.trim() : '';
  const localAppData = typeof env?.LOCALAPPDATA === 'string' ? env.LOCALAPPDATA.trim() : '';
  const base = xdg || localAppData || join(homedir(), '.cache');
  return join(base, 'free-model-aggregator', 'state.json');
}

export function loadState(filePath) {
  if (!filePath || typeof filePath !== 'string') return emptyState();
  try {
    const raw = readFileSync(filePath, 'utf8');
    return normalizeState(JSON.parse(raw));
  } catch {
    return emptyState();
  }
}

export function saveState(filePath, data) {
  if (!filePath || typeof filePath !== 'string') return false;
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  const payload = `${JSON.stringify(normalizeState(data), null, 2)}\n`;
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
    try {
      renameSync(tmpPath, filePath);
    } catch {
      // Windows fallback when destination exists or is briefly locked.
      copyFileSync(tmpPath, filePath);
      rmSync(tmpPath, { force: true });
    }
    return true;
  } catch {
    try { rmSync(tmpPath, { force: true }); } catch {}
    return false;
  }
}

export function createStateStore({ path, now = Date.now } = {}) {
  const state = path ? loadState(path) : emptyState();
  // Object identity serves as a generation: stale in-flight requests cannot
  // close a breaker that has since opened or recovered.
  const circuits = new Map(Object.entries(state.circuits ?? {}));
  const probing = new Set();
  // Preserve a legacy cooldown's expiry even if stats pruning runs first.
  for (const [key, { until }] of Object.entries(state.cooldowns)) {
    const entry = circuits.get(key);
    if (!entry || entry.until < until) {
      circuits.set(key, { failures: entry?.failures ?? 0, until, retries: entry?.retries ?? 0 });
    }
  }

  function circuitEntry(key) {
    if (!circuits.has(key)) {
      circuits.set(key, { failures: 0, until: cooldownUntil(key), retries: 0 });
    }
    return circuits.get(key);
  }

  function circuitStatus(key) {
    if (!isSafeKey(key)) return 'closed';
    const entry = circuitEntry(key);
    if (!entry.until) return 'closed';
    return entry.until > now() ? 'open' : 'halfOpen';
  }

  function acquireCircuit(key) {
    if (!isSafeKey(key)) return null;
    const entry = circuitEntry(key);
    const status = circuitStatus(key);
    if (status === 'open' || probing.has(entry)) return null;
    const probe = status === 'halfOpen';
    if (probe) probing.add(entry);
    return { key, entry, probe };
  }

  function releaseCircuit(permit) {
    if (permit?.probe) probing.delete(permit.entry);
  }

  function succeedCircuit(permit) {
    if (!permit || circuits.get(permit.key) !== permit.entry) return;
    if (permit.probe) {
      circuits.set(permit.key, { failures: 0, until: 0, retries: 0 });
      clearCooldown(permit.key);
    } else {
      permit.entry.failures = 0;
    }
  }

  function failCircuit(permit, { threshold, baseMs, maxMs, retryAfterMs = 0, rateLimit = false, reason }) {
    if (!permit) return;
    const current = circuitEntry(permit.key);
    // A late 429 is still a valid provider-wide cooldown; a late ordinary
    // result must not affect a newly opened/recovered generation.
    if (current !== permit.entry && !rateLimit) return;
    const failureCount = Math.min(Number.MAX_SAFE_INTEGER, current.failures + 1);
    if (!rateLimit && !permit.probe && failureCount < threshold) {
      current.failures = failureCount;
      return;
    }
    const retries = permit.probe && current === permit.entry
      ? Math.min(current.retries + 1, 53) : current.retries;
    const delay = rateLimit && !permit.probe ? retryAfterMs
      : Math.max(retryAfterMs, Math.min(maxMs, baseMs * 2 ** retries));
    const until = Math.max(current.until, now() + delay);
    circuits.set(permit.key, { failures: failureCount, until, retries });
    recordCooldown(permit.key, until - now(), reason ?? (rateLimit ? 'rate_limit' : 'upstream_failure'));
  }

  function cooldownUntil(key) {
    if (!isSafeKey(key) || !Object.hasOwn(state.cooldowns, key)) return 0;
    return state.cooldowns[key].until;
  }

  function isCoolingDown(key) {
    return cooldownUntil(key) > now();
  }

  function recordCooldown(key, durationMs, reason = 'rate_limit') {
    if (!isSafeKey(key)) return 0;
    const wait = Number.isFinite(durationMs) ? Math.max(durationMs, MIN_COOLDOWN_MS) : MIN_COOLDOWN_MS;
    const candidate = now() + wait;
    const existing = Object.hasOwn(state.cooldowns, key) ? state.cooldowns[key] : null;
    const until = Math.max(existing?.until ?? 0, candidate);
    const circuit = circuits.get(key);
    if (!circuit || circuit.until < until) {
      circuits.set(key, { failures: circuit?.failures ?? 0, until, retries: circuit?.retries ?? 0 });
    }
    if (!existing || existing.until < candidate) {
      state.cooldowns[key] = { until, reason: sanitizeReason(reason, 'rate_limit') };
    }
    return until;
  }

  function clearCooldown(key) {
    if (!isSafeKey(key)) return;
    delete state.cooldowns[key];
    if (circuits.get(key)?.until) circuits.delete(key);
  }

  function recordMetric(metric, key, ms) {
    if (!isSafeKey(key) || typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return;
    const prev = Object.hasOwn(metric, key) ? metric[key] : null;
    if (!prev) {
      metric[key] = { ewma: round1(ms), samples: 1 };
    } else {
      const ewma = (1 - EWMA_ALPHA) * prev.ewma + EWMA_ALPHA * ms;
      metric[key] = { ewma: round1(ewma), samples: prev.samples + 1 };
    }
  }

  function recordLatency(key, ms) {
    recordMetric(state.latency, key, ms);
  }

  function recordTtft(key, ms) {
    recordMetric(state.ttft, key, ms);
  }

  function recordError(key, reason) {
    if (!isSafeKey(key)) return;
    state.errors[key] = { reason: sanitizeReason(reason, 'error'), at: now() };
  }

  function snapshot() {
    const current = now();
    const cooldowns = {};
    for (const [key, entry] of Object.entries(state.cooldowns)) {
      if (entry.until > current) {
        cooldowns[key] = { until: entry.until, reason: entry.reason };
      } else {
        delete state.cooldowns[key];
      }
    }
    const latency = {};
    for (const [key, entry] of Object.entries(state.latency)) {
      latency[key] = { ewma: entry.ewma, samples: entry.samples };
    }
    const ttft = {};
    for (const [key, entry] of Object.entries(state.ttft)) {
      ttft[key] = { ewma: entry.ewma, samples: entry.samples };
    }
    const errors = {};
    for (const [key, entry] of Object.entries(state.errors)) {
      errors[key] = { reason: entry.reason, at: entry.at };
    }
    const persistentCircuits = {};
    for (const [key, entry] of circuits) {
      if (entry.failures || entry.until) persistentCircuits[key] = { ...entry };
    }
    const result = { version: 1, cooldowns, latency, ttft, errors };
    if (Object.keys(persistentCircuits).length) result.circuits = persistentCircuits;
    return result;
  }

  function flush() {
    if (!path) return false;
    return saveState(path, snapshot());
  }

  return {
    acquireCircuit,
    releaseCircuit,
    succeedCircuit,
    failCircuit,
    circuitStatus,
    isCoolingDown,
    cooldownUntil,
    recordCooldown,
    clearCooldown,
    recordLatency,
    recordTtft,
    recordError,
    snapshot,
    flush
  };
}
