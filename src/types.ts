export type AlgorithmId =
  | 'fixed_window'
  | 'sliding_window'
  | 'sliding_log'
  | 'token_bucket'
  | 'leaky_bucket';

export type EdgeTarget = 'nginx' | 'cloudflare' | 'envoy' | 'redis' | 'traefik' | 'haproxy';

export type KeyScope = 'global' | 'per_client';
export type RetryMode = 'none' | 'immediate' | 'exp_jitter';

export interface RequestEvent {
  id: number;
  timeSec: number;
  clientId: string;
  label?: string;
}

export interface RateLimitPolicy {
  limit: number;
  windowSec: number;
  burst: number;
  keyLabel?: string;
  scope?: KeyScope;
  retryMode?: RetryMode;
}

export interface RequestDecision {
  event: RequestEvent;
  allowed: boolean;
  reason: string;
  retryAfterSec: number;
  rollingCountAtDecision: number;
}

export interface TimelineBucket {
  sec: number;
  allowed: number;
  throttled: number;
}

export interface AlgorithmResult {
  id: AlgorithmId;
  name: string;
  shortName: string;
  summary: string;
  allowed: number;
  throttled: number;
  total: number;
  maxRollingWindowCount: number;
  boundaryLeak: number;
  peakBurstRatio: number;
  fairnessIndex: number;
  hasLeak: boolean;
  decisions: RequestDecision[];
  timeline: TimelineBucket[];
}

export interface SimulationReport {
  policy: RateLimitPolicy;
  totalRequests: number;
  durationSec: number;
  score: number;
  verdict: 'PASS' | 'WARN' | 'FAIL';
  leakingAlgorithms: AlgorithmId[];
  results: AlgorithmResult[];
}

export interface TrafficPreset {
  id: string;
  name: string;
  description: string;
  isClean: boolean;
  recommendedPolicy: RateLimitPolicy;
  events: RequestEvent[];
}
