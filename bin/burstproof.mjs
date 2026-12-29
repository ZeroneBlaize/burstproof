#!/usr/bin/env node
import fs from 'node:fs';

const args = process.argv.slice(2);
const cmd = args[0];

function getFlag(name, fallback) {
  const idx = args.indexOf(name);
  return idx !== -1 && args[idx + 1] !== undefined ? args[idx + 1] : fallback;
}

if (!cmd || cmd === '--help' || cmd === '-h') {
  console.log([
    'Usage:',
    '  burstproof simulate <trace.json|csv|log> --limit N --window S [--burst B] [--scope global|per_client] [--format text|json] [--fail-on leak|none]',
    '  burstproof compile --target nginx|cloudflare|envoy|redis|traefik|haproxy --limit N --window S [--burst B]',
  ].join('\n'));
  process.exit(0);
}

const limit = Math.max(1, Math.floor(Number(getFlag('--limit', 10))));
const windowSec = Math.max(1, Number(getFlag('--window', 10)));
const burst = Math.max(0, Math.floor(Number(getFlag('--burst', 2))));
const scope = getFlag('--scope', 'global') === 'per_client' ? 'per_client' : 'global';

if (cmd === 'compile') {
  const target = getFlag('--target', 'nginx');
  const perSec = limit / windowSec;
  if (target === 'nginx') {
    const rateExpr = perSec >= 1 ? `${Math.max(1, Math.round(perSec))}r/s` : `${Math.max(1, Math.round(perSec * 60))}r/m`;
    console.log(`limit_req_zone $binary_remote_addr zone=bp_client_ip:10m rate=${rateExpr};\nlimit_req zone=bp_client_ip${burst > 0 ? ` burst=${burst} nodelay` : ''};`);
  } else if (target === 'cloudflare') {
    const period = windowSec <= 10 ? 10 : 60;
    const scaled = Math.max(1, Math.round(perSec * period));
    console.log(JSON.stringify({ action: 'block', ratelimit: { period, requests_per_period: scaled, mitigation_timeout: period } }, null, 2));
  } else if (target === 'envoy') {
    console.log(`token_bucket:\n  max_tokens: ${limit + burst}\n  tokens_per_fill: ${limit}\n  fill_interval: ${windowSec}s`);
  } else if (target === 'redis') {
    const emissionMs = Math.max(1, Math.round((windowSec * 1000) / limit));
    console.log(`local emission_ms = ${emissionMs}\nlocal dvt_ms = ${burst * emissionMs}`);
  } else if (target === 'traefik') {
    console.log(`http:\n  middlewares:\n    bp:\n      rateLimit:\n        average: ${Math.max(1, Math.round(perSec))}\n        period: 1s\n        burst: ${Math.max(1, burst || limit)}`);
  } else if (target === 'haproxy') {
    console.log(`stick-table type ip size 100k expire ${Math.max(windowSec * 2, 30)}s store http_req_rate(${windowSec}s)\nhttp-request deny deny_status 429 if { sc_http_req_rate(0) gt ${limit} }`);
  } else {
    console.error(`Unknown target: ${target}`);
    process.exit(2);
  }
  process.exit(0);
}

if (cmd === 'simulate') {
  const filePath = args[1];
  if (!filePath || !fs.existsSync(filePath)) {
    console.error('Error: trace file not found.');
    process.exit(2);
  }
  const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '').trim();
  let events = [];
  if (raw.startsWith('[') || raw.startsWith('{')) {
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed) ? parsed : (parsed.events || []);
    events = list.map((item, i) => typeof item === 'number'
      ? { id: i + 1, timeSec: item, clientId: 'default' }
      : { id: item.id ?? i + 1, timeSec: Number(item.timeSec ?? item.t ?? item.timestamp ?? 0), clientId: String(item.clientId ?? item.client ?? 'default') });
  } else {
    const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const firstCols = lines[0].split(',').map((c) => c.trim().toLowerCase());
    const hasHeader = Number.isNaN(Number(firstCols[0]));
    const data = hasHeader ? lines.slice(1) : lines;
    events = data.map((line, i) => {
      const cols = line.split(',').map((c) => c.trim());
      return { id: i + 1, timeSec: Number(cols[0]), clientId: cols[1] || 'default' };
    }).filter((e) => Number.isFinite(e.timeSec));
  }
  events.sort((a, b) => a.timeSec - b.timeSec || a.id - b.id);

  const keyOf = (e) => (scope === 'per_client' ? e.clientId : '__global__');
  function maxRollingFor(allowedByKey) {
    let worst = 0;
    for (const times of allowedByKey.values()) {
      let left = 0;
      for (let right = 0; right < times.length; right += 1) {
        while (left <= right && times[right] - times[left] >= windowSec - 1e-9) left += 1;
        worst = Math.max(worst, right - left + 1);
      }
    }
    return worst;
  }

  // Fixed window
  const fwCounts = new Map(); const fwAllowed = new Map();
  for (const e of events) {
    const k = keyOf(e); const w = Math.floor(e.timeSec / windowSec); const mk = `${k}:${w}`;
    const c = fwCounts.get(mk) || 0;
    if (c < limit) { fwCounts.set(mk, c + 1); (fwAllowed.get(k) || fwAllowed.set(k, []).get(k)).push(e.timeSec); }
  }
  // Sliding window counter
  const swCounts = new Map(); const swAllowed = new Map();
  for (const e of events) {
    const k = keyOf(e); const w = Math.floor(e.timeSec / windowSec);
    const pw = Math.max(0, 1 - (e.timeSec - w * windowSec) / windowSec);
    const est = (swCounts.get(`${k}:${w - 1}`) || 0) * pw + (swCounts.get(`${k}:${w}`) || 0);
    if (est < limit) { swCounts.set(`${k}:${w}`, (swCounts.get(`${k}:${w}`) || 0) + 1); (swAllowed.get(k) || swAllowed.set(k, []).get(k)).push(e.timeSec); }
  }
  // Exact sliding log
  const slLogs = new Map(); const slAllowed = new Map();
  for (const e of events) {
    const k = keyOf(e);
    const arr = slLogs.get(k) || [];
    while (arr.length && arr[0] <= e.timeSec - windowSec + 1e-9) arr.shift();
    if (arr.length < limit) { arr.push(e.timeSec); slLogs.set(k, arr); (slAllowed.get(k) || slAllowed.set(k, []).get(k)).push(e.timeSec); }
  }
  // Token bucket
  const tbState = new Map(); const tbAllowed = new Map();
  const refill = limit / windowSec; const cap = limit + burst;
  for (const e of events) {
    const k = keyOf(e);
    const st = tbState.get(k) || { tokens: cap, t: Math.min(0, e.timeSec) };
    st.tokens = Math.min(cap, st.tokens + Math.max(0, e.timeSec - st.t) * refill);
    st.t = e.timeSec;
    if (st.tokens >= 1 - 1e-9) { st.tokens -= 1; (tbAllowed.get(k) || tbAllowed.set(k, []).get(k)).push(e.timeSec); }
    tbState.set(k, st);
  }
  // GCRA
  const gcTat = new Map(); const gcAllowed = new Map();
  const em = windowSec / limit; const dvt = burst * em;
  for (const e of events) {
    const k = keyOf(e);
    const base = Math.max(gcTat.get(k) ?? -Infinity, e.timeSec);
    if (e.timeSec >= base - dvt - 1e-9) { gcTat.set(k, base + em); (gcAllowed.get(k) || gcAllowed.set(k, []).get(k)).push(e.timeSec); }
  }

  const peaks = {
    fixed_window: maxRollingFor(fwAllowed),
    sliding_window: maxRollingFor(swAllowed),
    sliding_log: maxRollingFor(slAllowed),
    token_bucket: maxRollingFor(tbAllowed),
    leaky_bucket: maxRollingFor(gcAllowed),
  };
  const leaks = [];
  if (peaks.fixed_window > limit) leaks.push({ algorithm: 'fixed_window', maxRolling: peaks.fixed_window });
  if (peaks.sliding_window > limit) leaks.push({ algorithm: 'sliding_window', maxRolling: peaks.sliding_window });
  if (peaks.sliding_log > limit) leaks.push({ algorithm: 'sliding_log', maxRolling: peaks.sliding_log });
  if (peaks.token_bucket > limit + burst) leaks.push({ algorithm: 'token_bucket', maxRolling: peaks.token_bucket });
  if (peaks.leaky_bucket > limit + burst) leaks.push({ algorithm: 'leaky_bucket', maxRolling: peaks.leaky_bucket });

  const verdict = leaks.length ? 'FAIL' : 'PASS';
  if (getFlag('--format', 'text') === 'json') {
    console.log(JSON.stringify({ verdict, scope, limit, windowSec, burst, requests: events.length, peaks, leaks }, null, 2));
  } else {
    console.log(`[${verdict}] ${events.length} req (${scope}) | FW:${peaks.fixed_window} SW:${peaks.sliding_window} Log:${peaks.sliding_log} TB:${peaks.token_bucket} GCRA:${peaks.leaky_bucket} | Leaks:${leaks.length}`);
  }
  const failOn = getFlag('--fail-on', 'leak');
  if (failOn === 'leak' && leaks.length > 0) process.exit(1);
  process.exit(0);
}

console.error(`Unknown command: ${cmd}`);
process.exit(2);
