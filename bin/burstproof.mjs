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
    '  burstproof simulate <trace.json|csv> --limit N --window S [--burst B] [--format text|json] [--fail-on leak|none]',
    '  burstproof compile --target nginx|cloudflare|envoy|redis --limit N --window S [--burst B]',
  ].join('\n'));
  process.exit(0);
}

const limit = Math.max(1, Math.floor(Number(getFlag('--limit', 10))));
const windowSec = Math.max(1, Number(getFlag('--window', 10)));
const burst = Math.max(0, Math.floor(Number(getFlag('--burst', 2))));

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

  function maxRolling(times) {
    let left = 0;
    let best = 0;
    for (let right = 0; right < times.length; right += 1) {
      while (left <= right && times[right] - times[left] >= windowSec - 1e-9) left += 1;
      best = Math.max(best, right - left + 1);
    }
    return best;
  }

  // Fixed window
  const fwCounts = new Map();
  const fwAllowed = [];
  for (const e of events) {
    const w = Math.floor(e.timeSec / windowSec);
    const c = fwCounts.get(w) || 0;
    if (c < limit) { fwCounts.set(w, c + 1); fwAllowed.push(e.timeSec); }
  }

  // Sliding window counter
  const swCounts = new Map();
  const swAllowed = [];
  for (const e of events) {
    const w = Math.floor(e.timeSec / windowSec);
    const prevWeight = Math.max(0, 1 - (e.timeSec - w * windowSec) / windowSec);
    const est = (swCounts.get(w - 1) || 0) * prevWeight + (swCounts.get(w) || 0);
    if (est < limit) { swCounts.set(w, (swCounts.get(w) || 0) + 1); swAllowed.push(e.timeSec); }
  }

  const fwPeak = maxRolling(fwAllowed);
  const swPeak = maxRolling(swAllowed);
  const leaks = [];
  if (fwPeak > limit) leaks.push({ algorithm: 'fixed_window', maxRolling: fwPeak, excess: fwPeak - limit });
  if (swPeak > limit) leaks.push({ algorithm: 'sliding_window', maxRolling: swPeak, excess: swPeak - limit });
  const verdict = leaks.length ? 'FAIL' : 'PASS';
  const format = getFlag('--format', 'text');
  if (format === 'json') {
    console.log(JSON.stringify({ verdict, limit, windowSec, burst, requests: events.length, fixedWindowPeak: fwPeak, slidingWindowPeak: swPeak, leaks }, null, 2));
  } else {
    console.log(`[${verdict}] ${events.length} req | Fixed peak: ${fwPeak}/${limit} | Sliding peak: ${swPeak}/${limit} | Leaks: ${leaks.length}`);
  }
  const failOn = getFlag('--fail-on', 'leak');
  if (failOn === 'leak' && leaks.length > 0) process.exit(1);
  process.exit(0);
}

console.error(`Unknown command: ${cmd}`);
process.exit(2);
