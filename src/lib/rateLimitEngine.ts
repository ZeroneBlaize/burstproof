import type {
  AlgorithmId,
  AlgorithmResult,
  RateLimitPolicy,
  RequestDecision,
  RequestEvent,
  SimulationReport,
  TimelineBucket,
} from '../types';

function clampPolicy(policy: RateLimitPolicy): Required<RateLimitPolicy> {
  return {
    limit: Math.max(1, Math.floor(policy.limit)),
    windowSec: Math.max(1, Number(policy.windowSec) || 1),
    burst: Math.max(0, Math.floor(policy.burst)),
    keyLabel: policy.keyLabel ?? 'client_ip',
    scope: policy.scope ?? 'global',
    retryMode: policy.retryMode ?? 'none',
  };
}

function sortEvents(events: RequestEvent[]): RequestEvent[] {
  return [...events].sort((a, b) => a.timeSec - b.timeSec || a.id - b.id);
}

/**
 * Computes Jain's Fairness Index across clients based on per-client acceptance rates.
 */
function computeJainsFairness(decisions: RequestDecision[]): number {
  const byClient = new Map<string, { allowed: number; total: number }>();
  for (const d of decisions) {
    const cid = d.event.clientId || 'default';
    const cur = byClient.get(cid) ?? { allowed: 0, total: 0 };
    cur.total += 1;
    if (d.allowed) cur.allowed += 1;
    byClient.set(cid, cur);
  }
  const rates = [...byClient.values()].map((c) => (c.total > 0 ? c.allowed / c.total : 1));
  if (rates.length === 0) return 1;
  const sum = rates.reduce((acc, r) => acc + r, 0);
  const sumSq = rates.reduce((acc, r) => acc + r * r, 0);
  if (sumSq === 0) return 1;
  return Number(((sum * sum) / (rates.length * sumSq)).toFixed(3));
}

function computeMaxRollingForTimes(acceptedTimes: number[], windowSec: number): number {
  let left = 0;
  let maxCount = 0;
  const eps = 1e-9;
  for (let right = 0; right < acceptedTimes.length; right += 1) {
    const t = acceptedTimes[right];
    while (left <= right && t - acceptedTimes[left] >= windowSec - eps) {
      left += 1;
    }
    maxCount = Math.max(maxCount, right - left + 1);
  }
  return maxCount;
}

function computeMaxRollingWindowCount(
  decisions: RequestDecision[],
  windowSec: number,
  scope: 'global' | 'per_client',
): number {
  if (scope === 'global') {
    return computeMaxRollingForTimes(
      decisions.filter((d) => d.allowed).map((d) => d.event.timeSec),
      windowSec,
    );
  }
  const byClient = new Map<string, number[]>();
  for (const d of decisions) {
    if (!d.allowed) continue;
    const cid = d.event.clientId || 'default';
    const arr = byClient.get(cid) ?? [];
    arr.push(d.event.timeSec);
    byClient.set(cid, arr);
  }
  let worst = 0;
  for (const times of byClient.values()) {
    worst = Math.max(worst, computeMaxRollingForTimes(times, windowSec));
  }
  return worst;
}

function buildTimeline(decisions: RequestDecision[], totalDurationSec: number): TimelineBucket[] {
  const bucketCount = Math.max(1, Math.ceil(totalDurationSec));
  const buckets: TimelineBucket[] = Array.from({ length: bucketCount }, (_, sec) => ({
    sec,
    allowed: 0,
    throttled: 0,
  }));
  for (const d of decisions) {
    const idx = Math.min(bucketCount - 1, Math.max(0, Math.floor(d.event.timeSec)));
    if (d.allowed) buckets[idx].allowed += 1;
    else buckets[idx].throttled += 1;
  }
  return buckets;
}

function attachRollingCounts(decisions: RequestDecision[], windowSec: number, scope: 'global' | 'per_client'): RequestDecision[] {
  const acceptedMap = new Map<string, number[]>();
  const eps = 1e-9;
  return decisions.map((d) => {
    const key = scope === 'per_client' ? (d.event.clientId || 'default') : '__global__';
    const times = acceptedMap.get(key) ?? [];
    if (d.allowed) times.push(d.event.timeSec);
    const cutoff = d.event.timeSec - windowSec + eps;
    while (times.length && times[0] <= cutoff) times.shift();
    acceptedMap.set(key, times);
    return { ...d, rollingCountAtDecision: times.length };
  });
}

function summarizeAlgorithm(
  id: AlgorithmId,
  name: string,
  shortName: string,
  summary: string,
  decisions: RequestDecision[],
  policy: Required<RateLimitPolicy>,
  toleranceExcess: number,
): AlgorithmResult {
  const maxTime = decisions.length ? Math.ceil(Math.max(...decisions.map((d) => d.event.timeSec)) + 1) : policy.windowSec;
  const durationSec = Math.max(policy.windowSec, maxTime);
  const allowed = decisions.filter((d) => d.allowed).length;
  const throttled = decisions.length - allowed;
  const maxRollingWindowCount = computeMaxRollingWindowCount(decisions, policy.windowSec, policy.scope);
  const boundaryLeak = Math.max(0, maxRollingWindowCount - policy.limit);
  const peakBurstRatio = Number((maxRollingWindowCount / policy.limit).toFixed(2));
  const fairnessIndex = computeJainsFairness(decisions);
  const hasLeak = maxRollingWindowCount > policy.limit + toleranceExcess;

  return {
    id,
    name,
    shortName,
    summary,
    allowed,
    throttled,
    total: decisions.length,
    maxRollingWindowCount,
    boundaryLeak,
    peakBurstRatio,
    fairnessIndex,
    hasLeak,
    decisions,
    timeline: buildTimeline(decisions, durationSec),
  };
}

/**
 * Deterministic event processor supporting both global/per-client keys and 429 retry loops.
 */
function executeWithPolicy(
  events: RequestEvent[],
  policy: Required<RateLimitPolicy>,
  decideFn: (key: string, event: RequestEvent) => { allowed: boolean; reason: string; retryAfterSec: number },
): RequestDecision[] {
  const queue = sortEvents(events).map((e) => ({ event: e, attempt: 0 }));
  const decisions: RequestDecision[] = [];
  const maxQueue = Math.max(200, events.length * 4);
  let nextId = events.reduce((m, e) => Math.max(m, e.id), 0) + 1;

  while (queue.length > 0 && decisions.length < maxQueue) {
    queue.sort((a, b) => a.event.timeSec - b.event.timeSec || a.event.id - b.event.id);
    const { event, attempt } = queue.shift()!;
    const key = policy.scope === 'per_client' ? (event.clientId || 'default') : '__global__';
    const res = decideFn(key, event);
    decisions.push({
      event,
      allowed: res.allowed,
      reason: attempt > 0 ? `[retry #${attempt}] ${res.reason}` : res.reason,
      retryAfterSec: res.retryAfterSec,
      rollingCountAtDecision: 0,
    });
    if (!res.allowed && policy.retryMode !== 'none' && attempt < 2) {
      const jitterSeed = ((event.id * 37 + attempt * 17) % 10) / 10;
      const delay = policy.retryMode === 'immediate'
        ? 0.25
        : Number((Math.max(0.5, res.retryAfterSec) * (2 ** attempt) * (0.5 + 0.5 * jitterSeed)).toFixed(2));
      queue.push({
        event: {
          id: nextId++,
          timeSec: Number((event.timeSec + delay).toFixed(3)),
          clientId: event.clientId,
          label: `Retry #${attempt + 1}`,
        },
        attempt: attempt + 1,
      });
    }
  }
  return attachRollingCounts(decisions, policy.windowSec, policy.scope);
}

export function runFixedWindow(events: RequestEvent[], rawPolicy: RateLimitPolicy): AlgorithmResult {
  const policy = clampPolicy(rawPolicy);
  const counts = new Map<string, number>();
  const decisions = executeWithPolicy(events, policy, (key, event) => {
    const winIdx = Math.floor(event.timeSec / policy.windowSec);
    const mapKey = `${key}:${winIdx}`;
    const used = counts.get(mapKey) ?? 0;
    if (used < policy.limit) {
      counts.set(mapKey, used + 1);
      return { allowed: true, reason: `Window #${winIdx} (${used + 1}/${policy.limit})`, retryAfterSec: 0 };
    }
    const nextReset = (winIdx + 1) * policy.windowSec;
    return {
      allowed: false,
      reason: `Fixed window #${winIdx} exhausted (${policy.limit}/${policy.limit})`,
      retryAfterSec: Number(Math.max(0.01, nextReset - event.timeSec).toFixed(2)),
    };
  });
  return summarizeAlgorithm(
    'fixed_window',
    'Fixed Window Counter',
    'Fixed Win',
    'Resets counter sharply on clock boundaries; vulnerable to 2x boundary bursts.',
    decisions,
    policy,
    0,
  );
}

export function runSlidingWindowCounter(events: RequestEvent[], rawPolicy: RateLimitPolicy): AlgorithmResult {
  const policy = clampPolicy(rawPolicy);
  const counts = new Map<string, number>();
  const decisions = executeWithPolicy(events, policy, (key, event) => {
    const winIdx = Math.floor(event.timeSec / policy.windowSec);
    const elapsedInWin = event.timeSec - winIdx * policy.windowSec;
    const prevWeight = Math.max(0, 1 - elapsedInWin / policy.windowSec);
    const prevCount = counts.get(`${key}:${winIdx - 1}`) ?? 0;
    const currCount = counts.get(`${key}:${winIdx}`) ?? 0;
    const estimated = prevCount * prevWeight + currCount;
    if (estimated < policy.limit) {
      counts.set(`${key}:${winIdx}`, currCount + 1);
      return { allowed: true, reason: `Weighted ${estimated.toFixed(1)} < ${policy.limit}`, retryAfterSec: 0 };
    }
    return {
      allowed: false,
      reason: `Sliding estimate ${estimated.toFixed(1)} >= ${policy.limit}`,
      retryAfterSec: Number(Math.max(0.05, policy.windowSec / policy.limit).toFixed(2)),
    };
  });
  return summarizeAlgorithm(
    'sliding_window',
    'Sliding Window Counter',
    'Sliding Win',
    'O(1) weighted blend of previous and current window; damps 2x spikes.',
    decisions,
    policy,
    0,
  );
}

/**
 * 3. Exact Sliding Window Log (O(N) sorted timestamps — strictly zero boundary leaks).
 */
export function runSlidingWindowLog(events: RequestEvent[], rawPolicy: RateLimitPolicy): AlgorithmResult {
  const policy = clampPolicy(rawPolicy);
  const logs = new Map<string, number[]>();
  const eps = 1e-9;
  const decisions = executeWithPolicy(events, policy, (key, event) => {
    const arr = logs.get(key) ?? [];
    const cutoff = event.timeSec - policy.windowSec + eps;
    while (arr.length > 0 && arr[0] <= cutoff) arr.shift();
    if (arr.length < policy.limit) {
      arr.push(event.timeSec);
      logs.set(key, arr);
      return { allowed: true, reason: `Exact log ${arr.length}/${policy.limit}`, retryAfterSec: 0 };
    }
    const oldest = arr[0];
    const retry = Math.max(0.01, oldest + policy.windowSec - event.timeSec);
    return {
      allowed: false,
      reason: `Exact rolling log full (${policy.limit}/${policy.limit})`,
      retryAfterSec: Number(retry.toFixed(2)),
    };
  });
  return summarizeAlgorithm(
    'sliding_log',
    'Sliding Window Log',
    'Exact Log',
    'Exact rolling timestamp log: strictly enforces limit with zero boundary leaks.',
    decisions,
    policy,
    0,
  );
}

export function runTokenBucket(events: RequestEvent[], rawPolicy: RateLimitPolicy): AlgorithmResult {
  const policy = clampPolicy(rawPolicy);
  const refillRate = policy.limit / policy.windowSec;
  const capacity = Math.max(1, policy.limit + policy.burst);
  const state = new Map<string, { tokens: number; lastTime: number }>();

  const decisions = executeWithPolicy(events, policy, (key, event) => {
    const st = state.get(key) ?? { tokens: capacity, lastTime: Math.min(0, event.timeSec) };
    const dt = Math.max(0, event.timeSec - st.lastTime);
    st.tokens = Math.min(capacity, st.tokens + dt * refillRate);
    st.lastTime = event.timeSec;
    if (st.tokens >= 1 - 1e-9) {
      st.tokens = Math.max(0, st.tokens - 1);
      state.set(key, st);
      return { allowed: true, reason: `Token consumed (${st.tokens.toFixed(1)}/${capacity} left)`, retryAfterSec: 0 };
    }
    state.set(key, st);
    return {
      allowed: false,
      reason: `Bucket empty (${st.tokens.toFixed(2)} tokens)`,
      retryAfterSec: Number(Math.max(0.01, (1 - st.tokens) / refillRate).toFixed(2)),
    };
  });
  return summarizeAlgorithm(
    'token_bucket',
    'Token Bucket',
    'Token Bkt',
    `Absorbs bursts up to capacity (${capacity}) while sustaining ${refillRate.toFixed(2)} req/s.`,
    decisions,
    policy,
    policy.burst,
  );
}

export function runLeakyBucketGCRA(events: RequestEvent[], rawPolicy: RateLimitPolicy): AlgorithmResult {
  const policy = clampPolicy(rawPolicy);
  const emissionInterval = policy.windowSec / policy.limit;
  const delayVariationTolerance = Math.max(0, policy.burst * emissionInterval);
  const tats = new Map<string, number>();

  const decisions = executeWithPolicy(events, policy, (key, event) => {
    const prevTat = tats.get(key) ?? -Infinity;
    const baseTat = Math.max(prevTat, event.timeSec);
    const allowAt = baseTat - delayVariationTolerance;
    if (event.timeSec >= allowAt - 1e-9) {
      const nextTat = baseTat + emissionInterval;
      tats.set(key, nextTat);
      return { allowed: true, reason: `GCRA paced (TAT=${nextTat.toFixed(2)}s)`, retryAfterSec: 0 };
    }
    const retry = Math.max(0.01, allowAt - event.timeSec);
    return {
      allowed: false,
      reason: `GCRA overflow (wait ${retry.toFixed(2)}s)`,
      retryAfterSec: Number(retry.toFixed(2)),
    };
  });
  return summarizeAlgorithm(
    'leaky_bucket',
    'Leaky Bucket (GCRA)',
    'GCRA Leak',
    `Enforces constant ${emissionInterval.toFixed(2)}s spacing with ${policy.burst} burst jitter tolerance.`,
    decisions,
    policy,
    policy.burst,
  );
}

export function simulateAll(events: RequestEvent[], rawPolicy: RateLimitPolicy): SimulationReport {
  const policy = clampPolicy(rawPolicy);
  const sorted = sortEvents(events);
  const results = [
    runFixedWindow(sorted, policy),
    runSlidingWindowCounter(sorted, policy),
    runSlidingWindowLog(sorted, policy),
    runTokenBucket(sorted, policy),
    runLeakyBucketGCRA(sorted, policy),
  ];
  const durationSec = Math.max(policy.windowSec, ...results.map((r) => r.timeline.length));
  const leakingAlgorithms = results.filter((r) => r.hasLeak).map((r) => r.id);
  const maxLeak = Math.max(0, ...results.map((r) => r.boundaryLeak));
  const penalty = leakingAlgorithms.length * 16 + Math.min(28, maxLeak * 2);
  const score = Math.max(0, Math.min(100, 100 - penalty));
  const verdict = leakingAlgorithms.length >= 2 || maxLeak >= policy.limit
    ? 'FAIL'
    : leakingAlgorithms.length === 1 || maxLeak > policy.burst
      ? 'WARN'
      : 'PASS';

  return {
    policy,
    totalRequests: sorted.length,
    durationSec,
    score,
    verdict,
    leakingAlgorithms,
    results,
  };
}
