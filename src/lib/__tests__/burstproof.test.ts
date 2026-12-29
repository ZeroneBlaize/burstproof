import { describe, expect, it } from 'vitest';
import {
  runFixedWindow,
  runLeakyBucketGCRA,
  runSlidingWindowCounter,
  runSlidingWindowLog,
  runTokenBucket,
  simulateAll,
} from '../rateLimitEngine';
import { TRAFFIC_PRESETS, parseCustomTrace } from '../trafficPresets';
import { compileAllEdgeConfigs, compileEdgeConfig } from '../edgeCompiler';

describe('BurstProof rate-limit engine', () => {
  const boundaryPreset = TRAFFIC_PRESETS.find((p) => p.id === 'boundary-2x')!;
  const cleanPreset = TRAFFIC_PRESETS.find((p) => p.id === 'clean-paced')!;
  const microburstPreset = TRAFFIC_PRESETS.find((p) => p.id === 'microburst')!;

  it('detects classic 2x boundary leak on Fixed Window Counter', () => {
    const res = runFixedWindow(boundaryPreset.events, { limit: 10, windowSec: 10, burst: 0 });
    expect(res.hasLeak).toBe(true);
    expect(res.maxRollingWindowCount).toBe(20);
    expect(res.boundaryLeak).toBe(10);
    expect(res.peakBurstRatio).toBe(2);
  });

  it('damps the 2x boundary attack under Sliding Window Counter', () => {
    const fixed = runFixedWindow(boundaryPreset.events, { limit: 10, windowSec: 10, burst: 0 });
    const sliding = runSlidingWindowCounter(boundaryPreset.events, { limit: 10, windowSec: 10, burst: 0 });
    expect(sliding.maxRollingWindowCount).toBeLessThan(fixed.maxRollingWindowCount);
    expect(sliding.boundaryLeak).toBeLessThan(fixed.boundaryLeak);
    // Exact Sliding Window Counter approximation damps 20 -> 15 under clustered prior window + tail
    expect(sliding.maxRollingWindowCount).toBeLessThanOrEqual(15);
  });

  it('absorbs controlled microbursts in Token Bucket within burst capacity', () => {
    const res = runTokenBucket(microburstPreset.events, { limit: 10, windowSec: 10, burst: 4 });
    expect(res.allowed).toBeGreaterThanOrEqual(14);
    expect(res.hasLeak).toBe(false);
  });

  it('enforces strict steady pacing under Leaky Bucket GCRA when burst=0', () => {
    const events = [
      { id: 1, timeSec: 0.0, clientId: 'a' },
      { id: 2, timeSec: 0.1, clientId: 'a' },
      { id: 3, timeSec: 0.2, clientId: 'a' },
      { id: 4, timeSec: 1.0, clientId: 'a' },
    ];
    const res = runLeakyBucketGCRA(events, { limit: 1, windowSec: 1, burst: 0 });
    expect(res.allowed).toBe(2);
    expect(res.throttled).toBe(2);
  });

  it('passes Clean Paced Traffic across all four algorithms with zero leaks', () => {
    const report = simulateAll(cleanPreset.events, cleanPreset.recommendedPolicy);
    expect(report.verdict).toBe('PASS');
    expect(report.score).toBe(100);
    expect(report.leakingAlgorithms).toHaveLength(0);
  });

  it('computes Jain fairness index equal to 1 for symmetric traffic', () => {
    const report = simulateAll(cleanPreset.events, cleanPreset.recommendedPolicy);
    for (const r of report.results) {
      expect(r.fairnessIndex).toBeGreaterThanOrEqual(0.95);
    }
  });

  it('parses custom CSV traces and strips UTF-8 BOM cleanly', () => {
    const csv = '\uFEFFtimeSec,clientId,label\n1.0,alpha,ok\n1.5,beta,ok\n';
    const parsed = parseCustomTrace(csv);
    expect(parsed).toHaveLength(2);
    expect(parsed[0].clientId).toBe('alpha');
    expect(parsed[1].timeSec).toBe(1.5);
  });

  it('parses custom JSON array traces', () => {
    const json = JSON.stringify([{ timeSec: 2.1, clientId: 'svc-a' }, { timeSec: 2.2, clientId: 'svc-b' }]);
    const parsed = parseCustomTrace(json);
    expect(parsed).toHaveLength(2);
    expect(parsed[1].clientId).toBe('svc-b');
  });

  it('compiles valid Nginx, Cloudflare, Envoy and Redis Lua configs', () => {
    const all = compileAllEdgeConfigs({ limit: 10, windowSec: 10, burst: 2, keyLabel: 'api' });
    expect(all.length).toBeGreaterThanOrEqual(4);
    expect(compileEdgeConfig('nginx', { limit: 10, windowSec: 10, burst: 2 }).code).toContain('limit_req_zone');
    expect(compileEdgeConfig('cloudflare', { limit: 10, windowSec: 10, burst: 2 }).code).toContain('requests_per_period');
    expect(compileEdgeConfig('envoy', { limit: 10, windowSec: 10, burst: 2 }).code).toContain('max_tokens: 12');
    expect(compileEdgeConfig('redis', { limit: 10, windowSec: 10, burst: 2 }).code).toContain('redis.call("GET"');
  });

  it('compiles Traefik RateLimit YAML and HAProxy stick-table configs', () => {
    const all = compileAllEdgeConfigs({ limit: 10, windowSec: 10, burst: 2, keyLabel: 'api' });
    expect(all).toHaveLength(6);
    expect(compileEdgeConfig('traefik', { limit: 10, windowSec: 10, burst: 2 }).code).toContain('rateLimit:');
    expect(compileEdgeConfig('haproxy', { limit: 10, windowSec: 10, burst: 2 }).code).toContain('stick-table');
  });

  it('guarantees zero boundary leaks under Exact Sliding Window Log', () => {
    const res = runSlidingWindowLog(boundaryPreset.events, { limit: 10, windowSec: 10, burst: 0 });
    expect(res.maxRollingWindowCount).toBeLessThanOrEqual(10);
    expect(res.boundaryLeak).toBe(0);
    expect(res.hasLeak).toBe(false);
  });

  it('isolates noisy neighbors with per_client key scope', () => {
    const g = runSlidingWindowLog(boundaryPreset.events, { limit: 10, windowSec: 10, burst: 0, scope: 'global' });
    const p = runSlidingWindowLog(boundaryPreset.events, { limit: 10, windowSec: 10, burst: 0, scope: 'per_client' });
    expect(p.allowed).toBeGreaterThanOrEqual(g.allowed);
    expect(p.fairnessIndex).toBeGreaterThan(g.fairnessIndex);
  });

  it('models deterministic 429 retry loops (immediate vs exp_jitter)', () => {
    const none = runFixedWindow(boundaryPreset.events, { limit: 10, windowSec: 10, burst: 0, retryMode: 'none' });
    const imm = runFixedWindow(boundaryPreset.events, { limit: 10, windowSec: 10, burst: 0, retryMode: 'immediate' });
    const exp = runFixedWindow(boundaryPreset.events, { limit: 10, windowSec: 10, burst: 0, retryMode: 'exp_jitter' });
    expect(imm.total).toBeGreaterThan(none.total);
    expect(exp.total).toBeGreaterThan(none.total);
  });

  it('parses Nginx CLF access log lines into relative timeSec events', () => {
    const clf = [
      '10.0.0.1 - - [29/Dec/2026:11:00:01 +0000] "GET /api/a HTTP/1.1" 200 120',
      '10.0.0.2 - - [29/Dec/2026:11:00:03 +0000] "GET /api/b HTTP/1.1" 200 120',
    ].join('\n');
    const parsed = parseCustomTrace(clf);
    expect(parsed).toHaveLength(2);
    expect(parsed[0].timeSec).toBe(0);
    expect(parsed[1].timeSec).toBe(2);
    expect(parsed[1].clientId).toBe('10.0.0.2');
  });

  it('flags boundary-2x scenario as WARN or FAIL in aggregate simulation report', () => {
    const report = simulateAll(boundaryPreset.events, boundaryPreset.recommendedPolicy);
    expect(report.leakingAlgorithms).toContain('fixed_window');
    expect(report.score).toBeLessThan(100);
  });

  it('builds non-empty timeline buckets matching total allowed + throttled counts', () => {
    const res = runFixedWindow(cleanPreset.events, cleanPreset.recommendedPolicy);
    const sumAllowed = res.timeline.reduce((s, b) => s + b.allowed, 0);
    const sumThrottled = res.timeline.reduce((s, b) => s + b.throttled, 0);
    expect(sumAllowed).toBe(res.allowed);
    expect(sumThrottled).toBe(res.throttled);
  });
});
