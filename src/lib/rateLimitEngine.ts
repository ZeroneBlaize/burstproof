import type {
  AlgorithmId,
  AlgorithmResult,
  RateLimitPolicy,
  RequestDecision,
  RequestEvent,
  SimulationReport,
  TimelineBucket,
} from '../types';

function clampPolicy(policy: RateLimitPolicy): RateLimitPolicy {
  return {
    limit: Math.max(1, Math.floor(policy.limit)),
    windowSec: Math.max(1, Number(policy.windowSec) || 1),
    burst: Math.max(0, Math.floor(policy.burst)),
    keyLabel: policy.keyLabel ?? 'client_ip',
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

/**
 * Computes the peak number of allowed requests inside any rolling interval of length `windowSec`.
 * Uses strict half-open window (t - windowSec, t] so requests exactly one window apart do not overlap.
 */
function computeMaxRollingWindowCount(decisions: RequestDecision[], windowSec: number): number {
  const acceptedTimes = decisions.filter((d) => d.allowed).map((d) => d.event.timeSec);
  let left = 0;
  let maxCount = 0;
  const eps = 1e-9;
  for (let right = 0; right < acceptedTimes.length; right += 1) {
    const t = acceptedTimes[right];
    while (left <= right && t - acceptedTimes[left] >= windowSec - eps) {
      left += 1;
    }
    const count = right - left + 1;
    if (count > maxCount) maxCount = count;
  }
  return maxCount;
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

function summarizeAlgorithm(
  id: AlgorithmId,
  name: string,
  shortName: string,
  summary: string,
  decisions: RequestDecision[],
  policy: RateLimitPolicy,
  durationSec: number,
  toleranceExcess: number,
): AlgorithmResult {
  const allowed = decisions.filter((d) => d.allowed).length;
  const throttled = decisions.length - allowed;
  const maxRollingWindowCount = computeMaxRollingWindowCount(decisions, policy.windowSec);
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

function attachRollingCounts(decisions: RequestDecision[], windowSec: number): RequestDecision[] {
  const acceptedTimes: number[] = [];
  let left = 0;
  const eps = 1e-9;
  return decisions.map((d) => {
    const t = d.event.timeSec;
    if (d.allowed) acceptedTimes.push(t);
    while (left < acceptedTimes.length && t - acceptedTimes[left] >= windowSec - eps) {
      left += 1;
    }
    return { ...d, rollingCountAtDecision: acceptedTimes.length - left };
  });
}

/**
 * 1. Fixed Window Counter (classic boundary vulnerability: allows up to 2x limit across reset edge).
 */
export function runFixedWindow(events: RequestEvent[], rawPolicy: RateLimitPolicy): AlgorithmResult {
  const policy = clampPolicy(rawPolicy);
  const sorted = sortEvents(events);
  const durationSec = Math.max(policy.windowSec, sorted.length ? Math.ceil(sorted[sorted.length - 1].timeSec + 1) : policy.windowSec);
  const counts = new Map<number, number>();
  const decisions: RequestDecision[] = sorted.map((event) => {
    const winIdx = Math.floor(event.timeSec / policy.windowSec);
    const used = counts.get(winIdx) ?? 0;
    if (used < policy.limit) {
      counts.set(winIdx, used + 1);
      return {
        event,
        allowed: true,
        reason: `Window #${winIdx} (${used + 1}/${policy.limit})`,
        retryAfterSec: 0,
        rollingCountAtDecision: 0,
      };
    }
    const nextReset = (winIdx + 1) * policy.windowSec;
    return {
      event,
      allowed: false,
      reason: `Fixed window #${winIdx} exhausted (${policy.limit}/${policy.limit})`,
      retryAfterSec: Number(Math.max(0.01, nextReset - event.timeSec).toFixed(2)),
      rollingCountAtDecision: 0,
    };
  });
  return summarizeAlgorithm(
    'fixed_window',
    'Fixed Window Counter',
    'Fixed Win',
    'Resets counter sharply on clock boundaries; vulnerable to 2x boundary bursts.',
    attachRollingCounts(decisions, policy.windowSec),
    policy,
    durationSec,
    0,
  );
}

/**
 * 2. Sliding Window Counter (weighted interpolation of previous & current window).
 */
export function runSlidingWindowCounter(events: RequestEvent[], rawPolicy: RateLimitPolicy): AlgorithmResult {
  const policy = clampPolicy(rawPolicy);
  const sorted = sortEvents(events);
  const durationSec = Math.max(policy.windowSec, sorted.length ? Math.ceil(sorted[sorted.length - 1].timeSec + 1) : policy.windowSec);
  const counts = new Map<number, number>();
  const decisions: RequestDecision[] = sorted.map((event) => {
    const winIdx = Math.floor(event.timeSec / policy.windowSec);
    const elapsedInWin = event.timeSec - winIdx * policy.windowSec;
    const prevWeight = Math.max(0, 1 - elapsedInWin / policy.windowSec);
    const prevCount = counts.get(winIdx - 1) ?? 0;
    const currCount = counts.get(winIdx) ?? 0;
    const estimated = prevCount * prevWeight + currCount;
    if (estimated < policy.limit) {
      counts.set(winIdx, currCount + 1);
      return {
        event,
        allowed: true,
        reason: `Weighted ${estimated.toFixed(1)} < ${policy.limit}`,
        retryAfterSec: 0,
        rollingCountAtDecision: 0,
      };
    }
    const retry = Math.max(0.05, policy.windowSec * (1 / policy.limit));
    return {
      event,
      allowed: false,
      reason: `Sliding estimate ${estimated.toFixed(1)} >= ${policy.limit}`,
      retryAfterSec: Number(retry.toFixed(2)),
      rollingCountAtDecision: 0,
    };
  });
  return summarizeAlgorithm(
    'sliding_window',
    'Sliding Window Counter',
    'Sliding Win',
    'Blends previous window count by elapsed overlap to damp clock-edge spikes.',
    attachRollingCounts(decisions, policy.windowSec),
    policy,
    durationSec,
    0,
  );
}

/**
 * 3. Token Bucket (allows controlled burst up to capacity = limit + burst, refills smoothly).
 */
export function runTokenBucket(events: RequestEvent[], rawPolicy: RateLimitPolicy): AlgorithmResult {
  const policy = clampPolicy(rawPolicy);
  const sorted = sortEvents(events);
  const durationSec = Math.max(policy.windowSec, sorted.length ? Math.ceil(sorted[sorted.length - 1].timeSec + 1) : policy.windowSec);
  const refillRate = policy.limit / policy.windowSec;
  const capacity = Math.max(1, policy.limit + policy.burst);
  let tokens = capacity;
  let lastTime = sorted.length ? Math.min(0, sorted[0].timeSec) : 0;

  const decisions: RequestDecision[] = sorted.map((event) => {
    const dt = Math.max(0, event.timeSec - lastTime);
    tokens = Math.min(capacity, tokens + dt * refillRate);
    lastTime = event.timeSec;
    if (tokens >= 1 - 1e-9) {
      tokens = Math.max(0, tokens - 1);
      return {
        event,
        allowed: true,
        reason: `Token consumed (${tokens.toFixed(1)}/${capacity} left)`,
        retryAfterSec: 0,
        rollingCountAtDecision: 0,
      };
    }
    const waitSec = (1 - tokens) / refillRate;
    return {
      event,
      allowed: false,
      reason: `Bucket empty (${tokens.toFixed(2)} tokens)`,
      retryAfterSec: Number(Math.max(0.01, waitSec).toFixed(2)),
      rollingCountAtDecision: 0,
    };
  });
  return summarizeAlgorithm(
    'token_bucket',
    'Token Bucket',
    'Token Bkt',
    `Absorbs bursts up to capacity (${capacity}) while sustaining ${refillRate.toFixed(2)} req/s.`,
    attachRollingCounts(decisions, policy.windowSec),
    policy,
    durationSec,
    policy.burst,
  );
}

/**
 * 4. Leaky Bucket / GCRA (Generic Cell Rate Algorithm — enforces strict steady spacing).
 */
export function runLeakyBucketGCRA(events: RequestEvent[], rawPolicy: RateLimitPolicy): AlgorithmResult {
  const policy = clampPolicy(rawPolicy);
  const sorted = sortEvents(events);
  const durationSec = Math.max(policy.windowSec, sorted.length ? Math.ceil(sorted[sorted.length - 1].timeSec + 1) : policy.windowSec);
  const emissionInterval = policy.windowSec / policy.limit;
  const delayVariationTolerance = Math.max(0, policy.burst * emissionInterval);
  let tat = -Infinity;

  const decisions: RequestDecision[] = sorted.map((event) => {
    const baseTat = Math.max(tat, event.timeSec);
    const allowAt = baseTat - delayVariationTolerance;
    if (event.timeSec >= allowAt - 1e-9) {
      tat = baseTat + emissionInterval;
      return {
        event,
        allowed: true,
        reason: `GCRA paced (TAT=${tat.toFixed(2)}s)`,
        retryAfterSec: 0,
        rollingCountAtDecision: 0,
      };
    }
    const retry = Math.max(0.01, allowAt - event.timeSec);
    return {
      event,
      allowed: false,
      reason: `GCRA overflow (wait ${retry.toFixed(2)}s)`,
      retryAfterSec: Number(retry.toFixed(2)),
      rollingCountAtDecision: 0,
    };
  });
  return summarizeAlgorithm(
    'leaky_bucket',
    'Leaky Bucket (GCRA)',
    'GCRA Leak',
    `Enforces constant ${emissionInterval.toFixed(2)}s spacing with ${policy.burst} burst jitter tolerance.`,
    attachRollingCounts(decisions, policy.windowSec),
    policy,
    durationSec,
    policy.burst,
  );
}

export function simulateAll(events: RequestEvent[], rawPolicy: RateLimitPolicy): SimulationReport {
  const policy = clampPolicy(rawPolicy);
  const sorted = sortEvents(events);
  const durationSec = Math.max(policy.windowSec, sorted.length ? Math.ceil(sorted[sorted.length - 1].timeSec + 1) : policy.windowSec);
  const results = [
    runFixedWindow(sorted, policy),
    runSlidingWindowCounter(sorted, policy),
    runTokenBucket(sorted, policy),
    runLeakyBucketGCRA(sorted, policy),
  ];
  const leakingAlgorithms = results.filter((r) => r.hasLeak).map((r) => r.id);
  const maxLeak = Math.max(0, ...results.map((r) => r.boundaryLeak));
  const penalty = leakingAlgorithms.length * 18 + Math.min(28, maxLeak * 2);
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
