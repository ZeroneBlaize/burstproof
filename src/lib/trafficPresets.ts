import type { RequestEvent, TrafficPreset } from '../types';

function makeBurst(startId: number, times: number[], clientId: string, label: string): RequestEvent[] {
  return times.map((timeSec, idx) => ({
    id: startId + idx,
    timeSec: Number(timeSec.toFixed(3)),
    clientId,
    label,
  }));
}

export const TRAFFIC_PRESETS: TrafficPreset[] = [
  {
    id: 'boundary-2x',
    name: 'Boundary 2x Attack (Flawed Demo)',
    description: '10 requests land at t=9.2–9.9s and 10 more at t=10.1–10.8s across a 10s window reset, exposing the classic Fixed Window 2x leak.',
    isClean: false,
    recommendedPolicy: { limit: 10, windowSec: 10, burst: 2, keyLabel: 'client_ip' },
    events: [
      ...makeBurst(1, [9.2, 9.28, 9.35, 9.42, 9.5, 9.58, 9.66, 9.74, 9.82, 9.9], 'attacker-a', 'Pre-edge burst'),
      ...makeBurst(11, [10.1, 10.18, 10.25, 10.33, 10.4, 10.48, 10.55, 10.63, 10.71, 10.8], 'attacker-a', 'Post-edge burst'),
      ...makeBurst(21, [12.0, 14.0, 16.0, 18.0], 'normal-user', 'Steady baseline'),
    ],
  },
  {
    id: 'retry-storm',
    name: 'Thundering-Herd Retry Storm',
    description: 'Three clients simultaneously retry after an upstream blip, clustering 18 requests into 1.8 seconds.',
    isClean: false,
    recommendedPolicy: { limit: 8, windowSec: 10, burst: 2, keyLabel: 'api_key' },
    events: [
      ...makeBurst(1, [2.0, 2.05, 2.1, 2.15, 2.2, 2.25], 'client-alpha', 'Retry wave'),
      ...makeBurst(7, [2.08, 2.18, 2.28, 2.38, 2.48, 2.58], 'client-beta', 'Retry wave'),
      ...makeBurst(13, [2.5, 2.65, 2.8, 2.95, 3.1, 3.25], 'client-gamma', 'Retry wave'),
      ...makeBurst(19, [8.8, 9.0, 9.2, 10.1, 10.3, 10.5], 'client-alpha', 'Secondary edge wave'),
    ],
  },
  {
    id: 'microburst',
    name: 'Steady + Microburst',
    description: 'Healthy API baseline with one sharp 6-request sub-second webhook burst that tests Token Bucket headroom vs strict GCRA.',
    isClean: false,
    recommendedPolicy: { limit: 10, windowSec: 10, burst: 4, keyLabel: 'tenant_id' },
    events: [
      ...makeBurst(1, [0.5, 2.0, 3.5, 5.0], 'app-web', 'Baseline'),
      ...makeBurst(5, [6.1, 6.14, 6.18, 6.22, 6.26, 6.3], 'webhook-sync', 'Microburst'),
      ...makeBurst(11, [11.0, 12.5, 14.0, 15.5, 17.0, 18.5], 'app-web', 'Baseline'),
    ],
  },
  {
    id: 'clean-paced',
    name: 'Clean Paced Traffic (Clean Demo)',
    description: 'Evenly spaced 1.2s arrival cadence under a 10 req / 10s policy. Zero boundary leaks across all four algorithms.',
    isClean: true,
    recommendedPolicy: { limit: 10, windowSec: 10, burst: 2, keyLabel: 'client_ip' },
    events: Array.from({ length: 16 }, (_, i) => ({
      id: i + 1,
      timeSec: Number((0.4 + i * 1.2).toFixed(2)),
      clientId: i % 2 === 0 ? 'client-a' : 'client-b',
      label: 'Paced request',
    })),
  },
];

/**
 * Parses custom JSON array or CSV trace text into deterministic RequestEvent entries.
 * Strips UTF-8 BOM produced by Windows PowerShell UTF8 output.
 */
export function parseCustomTrace(raw: string): RequestEvent[] {
  const cleaned = raw.replace(/^\uFEFF/, '').trim();
  if (!cleaned) return [];

  if (cleaned.startsWith('[') || cleaned.startsWith('{')) {
    const parsed = JSON.parse(cleaned) as unknown;
    const list = Array.isArray(parsed)
      ? parsed
      : (parsed && typeof parsed === 'object' && Array.isArray((parsed as { events?: unknown }).events))
        ? (parsed as { events: unknown[] }).events
        : [];
    return list.map((item, idx) => {
      if (typeof item === 'number') {
        return { id: idx + 1, timeSec: item, clientId: 'default' };
      }
      const obj = item as { id?: number; timeSec?: number; t?: number; timestamp?: number; clientId?: string; client?: string; label?: string };
      const t = Number(obj.timeSec ?? obj.t ?? obj.timestamp ?? 0);
      return {
        id: Number.isFinite(obj.id) ? Number(obj.id) : idx + 1,
        timeSec: Number.isFinite(t) ? t : 0,
        clientId: String(obj.clientId ?? obj.client ?? 'default'),
        label: obj.label,
      };
    });
  }

  // Auto-detect Nginx/Apache CLF timestamps ([29/Dec/2026:11:00:01 +0000]) or ISO access log lines
  const lines = cleaned.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return [];
  const clfRe = /^(\S+)\s+.*\[(\d{2})\/([A-Za-z]{3})\/(\d{4}):(\d{2}):(\d{2}):(\d{2})\s+([+-]\d{4})\]/;
  const isoLineRe = /(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?)/;
  if (lines.some((l) => clfRe.test(l) || (!l.includes(',') && isoLineRe.test(l)))) {
    const months: Record<string, string> = { Jan: '01', Feb: '02', Mar: '03', Apr: '04', May: '05', Jun: '06', Jul: '07', Aug: '08', Sep: '09', Oct: '10', Nov: '11', Dec: '12' };
    const parsedLogs: { ms: number; clientId: string }[] = [];
    for (const l of lines) {
      const m = l.match(clfRe);
      if (m) {
        const tz = `${m[8].slice(0, 3)}:${m[8].slice(3)}`;
        const iso = `${m[4]}-${months[m[3]] ?? '01'}-${m[2]}T${m[5]}:${m[6]}:${m[7]}${tz}`;
        const ms = Date.parse(iso);
        if (Number.isFinite(ms)) parsedLogs.push({ ms, clientId: m[1] });
        continue;
      }
      const mi = l.match(isoLineRe);
      if (mi) {
        const ms = Date.parse(mi[1]);
        const ipM = l.match(/\b(\d{1,3}(?:\.\d{1,3}){3})\b/);
        if (Number.isFinite(ms)) parsedLogs.push({ ms, clientId: ipM ? ipM[1] : 'default' });
      }
    }
    if (parsedLogs.length > 0) {
      const t0 = Math.min(...parsedLogs.map((p) => p.ms));
      return parsedLogs.map((p, idx) => ({
        id: idx + 1,
        timeSec: Number(((p.ms - t0) / 1000).toFixed(3)),
        clientId: p.clientId,
        label: 'Access log',
      }));
    }
  }

  const firstCols = lines[0].split(',').map((c) => c.trim().toLowerCase());
  const hasHeader = Number.isNaN(Number(firstCols[0])) && firstCols.some((c) => c.includes('time') || c === 't' || c.includes('client'));
  const dataLines = hasHeader ? lines.slice(1) : lines;
  const timeIdx = hasHeader ? Math.max(0, firstCols.findIndex((c) => c.includes('time') || c === 't' || c === 'ts')) : 0;
  const clientIdx = hasHeader ? firstCols.findIndex((c) => c.includes('client') || c.includes('key') || c.includes('ip')) : 1;
  const labelIdx = hasHeader ? firstCols.findIndex((c) => c.includes('label') || c.includes('note')) : 2;

  const events: RequestEvent[] = [];
  for (let idx = 0; idx < dataLines.length; idx += 1) {
    const cols = dataLines[idx].split(',').map((c) => c.trim());
    const timeSec = Number(cols[timeIdx]);
    if (!Number.isFinite(timeSec)) continue;
    events.push({
      id: idx + 1,
      timeSec,
      clientId: (clientIdx >= 0 && cols[clientIdx]) ? cols[clientIdx] : 'default',
      label: (labelIdx >= 0 && cols[labelIdx]) ? cols[labelIdx] : undefined,
    });
  }
  return events;
}
