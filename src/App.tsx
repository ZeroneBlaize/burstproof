import { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  Check,
  CheckCircle2,
  Code2,
  Copy,
  Download,
  ListChecks,
  Moon,
  ShieldAlert,
  Sun,
  Terminal,
} from 'lucide-react';
import type { AlgorithmId, EdgeTarget, RateLimitPolicy } from './types';
import { simulateAll } from './lib/rateLimitEngine';
import { TRAFFIC_PRESETS, parseCustomTrace } from './lib/trafficPresets';
import { compileAllEdgeConfigs } from './lib/edgeCompiler';

type TabId = 'simulator' | 'trace' | 'compilers';

function downloadText(filename: string, content: string): void {
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export function App() {
  const [theme, setTheme] = useState<'light' | 'dark'>('light');
  const [activeTab, setActiveTab] = useState<TabId>('simulator');
  const [presetId, setPresetId] = useState<string>('boundary-2x');
  const [selectedAlgo, setSelectedAlgo] = useState<AlgorithmId>('fixed_window');
  const [policy, setPolicy] = useState<RateLimitPolicy>({ ...TRAFFIC_PRESETS[0].recommendedPolicy });
  const [customTraceText, setCustomTraceText] = useState<string>('');
  const [useCustomTrace, setUseCustomTrace] = useState<boolean>(false);
  const [traceError, setTraceError] = useState<string>('');
  const [copiedTarget, setCopiedTarget] = useState<EdgeTarget | 'cli' | null>(null);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  const activePreset = useMemo(
    () => TRAFFIC_PRESETS.find((p) => p.id === presetId) ?? TRAFFIC_PRESETS[0],
    [presetId],
  );

  const activeEvents = useMemo(() => {
    if (!useCustomTrace) return activePreset.events;
    try {
      return parseCustomTrace(customTraceText);
    } catch {
      return [];
    }
  }, [useCustomTrace, customTraceText, activePreset]);

  const report = useMemo(() => simulateAll(activeEvents, policy), [activeEvents, policy]);
  const selectedResult = useMemo(
    () => report.results.find((r) => r.id === selectedAlgo) ?? report.results[0],
    [report, selectedAlgo],
  );
  const compiledConfigs = useMemo(() => compileAllEdgeConfigs(policy), [policy]);

  const handleSelectPreset = (id: string) => {
    const next = TRAFFIC_PRESETS.find((p) => p.id === id);
    if (!next) return;
    setPresetId(id);
    setUseCustomTrace(false);
    setTraceError('');
    setPolicy({ ...next.recommendedPolicy });
  };

  const handleLoadDemo = (clean: boolean) => {
    const target = clean ? 'clean-paced' : 'boundary-2x';
    handleSelectPreset(target);
  };

  const handleApplyCustomTrace = () => {
    try {
      const parsed = parseCustomTrace(customTraceText);
      if (parsed.length === 0) {
        setTraceError('No valid timestamp rows found. Use CSV (timeSec,clientId) or JSON array.');
        return;
      }
      setTraceError('');
      setUseCustomTrace(true);
    } catch (err) {
      setTraceError(err instanceof Error ? err.message : 'Unable to parse trace input.');
    }
  };

  const handleCopy = (target: EdgeTarget | 'cli', text: string) => {
    void navigator.clipboard?.writeText(text).catch(() => {});
    setCopiedTarget(target);
    window.setTimeout(() => setCopiedTarget((cur) => (cur === target ? null : cur)), 1400);
  };

  const maxBucket = Math.max(
    1,
    ...selectedResult.timeline.map((b) => b.allowed + b.throttled),
  );
  const svgWidth = Math.max(640, selectedResult.timeline.length * 28 + 64);
  const svgHeight = 220;
  const padL = 40;
  const padR = 16;
  const padT = 20;
  const padB = 34;
  const plotW = svgWidth - padL - padR;
  const plotH = svgHeight - padT - padB;
  const barStep = plotW / Math.max(1, selectedResult.timeline.length);
  const barW = Math.max(8, Math.min(26, barStep - 6));

  const cliSnippet = `npx burstproof simulate trace.csv --limit ${policy.limit} --window ${policy.windowSec} --burst ${policy.burst} --fail-on leak
npx burstproof compile --target nginx --limit ${policy.limit} --window ${policy.windowSec} --burst ${policy.burst}`;

  const leakBadgeCount = report.leakingAlgorithms.length;

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark" aria-hidden="true">BP</div>
          <div>
            <div className="brand-name">BurstProof</div>
            <div className="brand-sub">Zero-AI Rate-Limit Burst Simulator &amp; Edge Compiler</div>
          </div>
        </div>

        <nav className="main-nav" aria-label="Workspace views">
          <button
            type="button"
            className={activeTab === 'simulator' ? 'active' : ''}
            onClick={() => setActiveTab('simulator')}
          >
            <Activity size={14} />
            Burst Simulator
            {leakBadgeCount > 0 && <span className="nav-badge">{leakBadgeCount}</span>}
          </button>
          <button
            type="button"
            className={activeTab === 'trace' ? 'active' : ''}
            onClick={() => setActiveTab('trace')}
          >
            <ListChecks size={14} />
            Request Trace &amp; Fairness
          </button>
          <button
            type="button"
            className={activeTab === 'compilers' ? 'active' : ''}
            onClick={() => setActiveTab('compilers')}
          >
            <Code2 size={14} />
            Edge Compilers &amp; CLI
          </button>
        </nav>

        <div className="topbar-actions">
          <button type="button" className="btn small" onClick={() => handleLoadDemo(true)}>
            Clean Demo
          </button>
          <button type="button" className="btn small primary" onClick={() => handleLoadDemo(false)}>
            Flawed Demo
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={() => setTheme((t) => (t === 'light' ? 'dark' : 'light'))}
            aria-label={`Switch to ${theme === 'light' ? 'dark' : 'light'} mode`}
          >
            {theme === 'light' ? <Moon size={15} /> : <Sun size={15} />}
          </button>
        </div>
      </header>

      <main className="main-content">
        <section className="kpi-row" aria-label="Simulation summary">
          <div className="kpi-card">
            <div className="kpi-label">Resilience Verdict</div>
            <div className={`kpi-value ${report.verdict === 'PASS' ? 'pass' : report.verdict === 'WARN' ? 'warn' : 'fail'}`}>
              {report.verdict} {report.score}/100
            </div>
            <div className="kpi-note">{leakBadgeCount === 0 ? 'Zero boundary leaks detected' : `${leakBadgeCount} algorithm(s) leaked past policy`}</div>
          </div>
          <div className="kpi-card">
            <div className="kpi-label">Policy Envelope</div>
            <div className="kpi-value">{policy.limit} / {policy.windowSec}s</div>
            <div className="kpi-note">Burst allowance: +{policy.burst} req</div>
          </div>
          <div className="kpi-card">
            <div className="kpi-label">Selected Peak Rolling</div>
            <div className={`kpi-value ${selectedResult.hasLeak ? 'fail' : 'pass'}`}>
              {selectedResult.maxRollingWindowCount} req
            </div>
            <div className="kpi-note">{selectedResult.peakBurstRatio}x limit ({selectedResult.shortName})</div>
          </div>
          <div className="kpi-card">
            <div className="kpi-label">Trace Volume</div>
            <div className="kpi-value">{report.totalRequests}</div>
            <div className="kpi-note">{report.durationSec}s window · Fairness {selectedResult.fairnessIndex}</div>
          </div>
        </section>

        {activeTab === 'simulator' && (
          <>
            <section className="card">
              <div className="card-head">
                <h2 className="card-title"><Activity size={16} /> Traffic Scenario &amp; Policy Controls</h2>
                <span className={`pill ${activePreset.isClean && !useCustomTrace ? 'pass' : 'info'}`}>
                  {useCustomTrace ? 'Custom Trace Active' : activePreset.name}
                </span>
              </div>
              <div className="controls-grid">
                <label className="field">
                  Traffic Preset
                  <select
                    className="select"
                    value={presetId}
                    onChange={(e) => handleSelectPreset(e.target.value)}
                  >
                    {TRAFFIC_PRESETS.map((p) => (
                      <option key={p.id} value={p.id}>{p.name}</option>
                    ))}
                  </select>
                </label>

                <label className="field">
                  Rate Limit: <span className="mono">{policy.limit} req</span>
                  <input
                    type="range"
                    min={2}
                    max={40}
                    step={1}
                    value={policy.limit}
                    onChange={(e) => setPolicy((p) => ({ ...p, limit: Number(e.target.value) }))}
                  />
                </label>

                <label className="field">
                  Window Size: <span className="mono">{policy.windowSec}s</span>
                  <input
                    type="range"
                    min={2}
                    max={60}
                    step={1}
                    value={policy.windowSec}
                    onChange={(e) => setPolicy((p) => ({ ...p, windowSec: Number(e.target.value) }))}
                  />
                </label>

                <label className="field">
                  Burst Headroom: <span className="mono">+{policy.burst} req</span>
                  <input
                    type="range"
                    min={0}
                    max={20}
                    step={1}
                    value={policy.burst}
                    onChange={(e) => setPolicy((p) => ({ ...p, burst: Number(e.target.value) }))}
                  />
                </label>
              </div>
              <p className="muted" style={{ marginBottom: 0 }}>
                {useCustomTrace ? 'Simulating your locally parsed CSV/JSON trace. Nothing leaves this browser.' : activePreset.description}
              </p>
            </section>

            <section className="grid-4" aria-label="Algorithm comparison">
              {report.results.map((res) => (
                <button
                  key={res.id}
                  type="button"
                  onClick={() => setSelectedAlgo(res.id)}
                  className={`algo-card ${res.hasLeak ? 'leak' : 'clean'} ${selectedAlgo === res.id ? 'selected' : ''}`}
                  style={{ textAlign: 'left', cursor: 'pointer', font: 'inherit' }}
                >
                  <div className="issue-head" style={{ width: '100%' }}>
                    <span>{res.shortName}</span>
                    <span className={`pill ${res.hasLeak ? 'fail' : 'pass'}`}>
                      {res.hasLeak ? `LEAK +${res.boundaryLeak}` : 'PASS'}
                    </span>
                  </div>
                  <div className="muted" style={{ fontSize: 11.5 }}>{res.name}</div>
                  <div className="algo-stat-row"><span>Allowed / 429</span><strong className="mono">{res.allowed} / {res.throttled}</strong></div>
                  <div className="algo-stat-row"><span>Peak Rolling</span><strong className="mono">{res.maxRollingWindowCount} ({res.peakBurstRatio}x)</strong></div>
                  <div className="algo-stat-row"><span>Jain Fairness</span><strong className="mono">{res.fairnessIndex}</strong></div>
                </button>
              ))}
            </section>

            <section className="card">
              <div className="card-head">
                <h2 className="card-title">
                  {selectedResult.hasLeak ? <ShieldAlert size={16} /> : <CheckCircle2 size={16} />}
                  Allowed vs 429 Timeline — {selectedResult.name}
                </h2>
                <div className="legend-row">
                  <span><span className="legend-dot" style={{ background: 'var(--pass)' }} />Allowed (200)</span>
                  <span><span className="legend-dot" style={{ background: 'var(--fail)' }} />Throttled (429)</span>
                </div>
              </div>
              <div className="chart-box">
                <svg
                  viewBox={`0 0 ${svgWidth} ${svgHeight}`}
                  width="100%"
                  style={{ maxWidth: '100%', minWidth: 520, height: 'auto', display: 'block' }}
                  role="img"
                  aria-label={`${selectedResult.name} allowed versus throttled request counts per second`}
                >
                  {Array.from(new Set([0, 0.25, 0.5, 0.75, 1].map((frac) => Math.round(maxBucket * frac)))).map((tickVal) => {
                    const y = padT + plotH * (1 - tickVal / maxBucket);
                    return (
                      <g key={tickVal}>
                        <line x1={padL} y1={y} x2={svgWidth - padR} y2={y} stroke="var(--border)" strokeDasharray={tickVal === 0 ? undefined : '3 3'} />
                        <text x={padL - 6} y={y + 4} textAnchor="end" fontSize={10} fill="var(--muted)">{tickVal}</text>
                      </g>
                    );
                  })}
                  {selectedResult.timeline.map((bucket, idx) => {
                    const x = padL + idx * barStep + (barStep - barW) / 2;
                    const allowedH = (bucket.allowed / maxBucket) * plotH;
                    const throttledH = (bucket.throttled / maxBucket) * plotH;
                    const allowedY = padT + plotH - allowedH;
                    const throttledY = allowedY - throttledH;
                    const isWindowEdge = bucket.sec > 0 && bucket.sec % policy.windowSec === 0;
                    return (
                      <g key={bucket.sec}>
                        {isWindowEdge && (
                          <line x1={padL + idx * barStep} y1={padT} x2={padL + idx * barStep} y2={padT + plotH} stroke="var(--warn)" strokeWidth={1.5} strokeDasharray="4 3" />
                        )}
                        {allowedH > 0 && (
                          <rect x={x} y={allowedY} width={barW} height={allowedH} rx={2} fill="var(--pass)">
                            <title>{`t=${bucket.sec}s: ${bucket.allowed} allowed, ${bucket.throttled} throttled`}</title>
                          </rect>
                        )}
                        {throttledH > 0 && (
                          <rect x={x} y={throttledY} width={barW} height={throttledH} rx={2} fill="var(--fail)">
                            <title>{`t=${bucket.sec}s: ${bucket.allowed} allowed, ${bucket.throttled} throttled`}</title>
                          </rect>
                        )}
                        {(idx % Math.max(1, Math.floor(selectedResult.timeline.length / 16)) === 0 || idx === selectedResult.timeline.length - 1) && (
                          <text x={x + barW / 2} y={svgHeight - 12} textAnchor="middle" fontSize={10} fill="var(--muted)">{bucket.sec}s</text>
                        )}
                      </g>
                    );
                  })}
                </svg>
              </div>
              <p className="muted" style={{ marginBottom: 0 }}>
                Dashed amber lines mark Fixed Window reset edges (every {policy.windowSec}s). {selectedResult.summary}
              </p>
            </section>
          </>
        )}

        {activeTab === 'trace' && (
          <section className="grid-side">
            <div className="card">
              <div className="card-head">
                <h2 className="card-title"><ListChecks size={16} /> Per-Request Audit Log ({selectedResult.shortName})</h2>
                <select
                  className="select"
                  value={selectedAlgo}
                  onChange={(e) => setSelectedAlgo(e.target.value as AlgorithmId)}
                  aria-label="Algorithm for request trace"
                >
                  {report.results.map((r) => (
                    <option key={r.id} value={r.id}>{r.name}</option>
                  ))}
                </select>
              </div>
              <div className="table-wrap" style={{ maxHeight: 440, overflowY: 'auto' }}>
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>#</th>
                      <th>t (s)</th>
                      <th>Client</th>
                      <th>Decision</th>
                      <th>Rolling</th>
                      <th>Reason</th>
                    </tr>
                  </thead>
                  <tbody>
                    {selectedResult.decisions.map((d) => (
                      <tr key={d.event.id}>
                        <td className="mono">{d.event.id}</td>
                        <td className="mono">{d.event.timeSec.toFixed(2)}</td>
                        <td className="mono">{d.event.clientId}</td>
                        <td>
                          <span className={`pill ${d.allowed ? 'pass' : 'fail'}`}>
                            {d.allowed ? '200 OK' : `429 (+${d.retryAfterSec}s)`}
                          </span>
                        </td>
                        <td className="mono">{d.rollingCountAtDecision}</td>
                        <td>{d.reason}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="card">
              <div className="card-head">
                <h2 className="card-title">Paste Custom CSV / JSON Trace</h2>
                {useCustomTrace && (
                  <button type="button" className="btn small" onClick={() => setUseCustomTrace(false)}>
                    Reset to Preset
                  </button>
                )}
              </div>
              <textarea
                className="textarea"
                placeholder={'timeSec,clientId,label\n9.5,client-a,burst\n9.6,client-a,burst\n10.1,client-a,edge'}
                value={customTraceText}
                onChange={(e) => setCustomTraceText(e.target.value)}
              />
              {traceError && (
                <div className="issue-item fail" style={{ marginTop: 10 }}>
                  <div className="issue-body">{traceError}</div>
                </div>
              )}
              <div className="row-actions" style={{ marginTop: 10 }}>
                <button type="button" className="btn primary small" onClick={handleApplyCustomTrace}>
                  Simulate Trace
                </button>
                <button
                  type="button"
                  className="btn small"
                  onClick={() => downloadText(
                    `burstproof-${selectedAlgo}-trace.csv`,
                    ['id,timeSec,clientId,allowed,retryAfterSec,rollingCount,reason']
                      .concat(selectedResult.decisions.map((d) =>
                        `${d.event.id},${d.event.timeSec},${d.event.clientId},${d.allowed},${d.retryAfterSec},${d.rollingCountAtDecision},"${d.reason}"`,
                      ))
                      .join('\n'),
                  )}
                >
                  <Download size={13} /> Export Decisions CSV
                </button>
              </div>
            </div>
          </section>
        )}

        {activeTab === 'compilers' && (
          <>
            <section className="grid-2">
              {compiledConfigs.map((cfg) => (
                <div className="card" key={cfg.target}>
                  <div className="card-head">
                    <h2 className="card-title"><Code2 size={15} /> {cfg.title}</h2>
                    <div className="row-actions">
                      <button type="button" className="btn small" onClick={() => handleCopy(cfg.target, cfg.code)}>
                        {copiedTarget === cfg.target ? <Check size={13} /> : <Copy size={13} />}
                        {copiedTarget === cfg.target ? 'Copied' : 'Copy'}
                      </button>
                      <button type="button" className="btn small" onClick={() => downloadText(cfg.filename, cfg.code)}>
                        <Download size={13} /> Download
                      </button>
                    </div>
                  </div>
                  <p className="muted" style={{ marginTop: 0 }}>{cfg.notes}</p>
                  <pre className="code-pre">{cfg.code}</pre>
                </div>
              ))}
            </section>

            <section className="card">
              <div className="card-head">
                <h2 className="card-title"><Terminal size={15} /> Local Node CLI (Zero-AI CI Gate)</h2>
                <button type="button" className="btn small" onClick={() => handleCopy('cli', cliSnippet)}>
                  {copiedTarget === 'cli' ? <Check size={13} /> : <Copy size={13} />}
                  {copiedTarget === 'cli' ? 'Copied' : 'Copy CLI'}
                </button>
              </div>
              <pre className="code-pre">{cliSnippet}</pre>
            </section>
          </>
        )}
      </main>

      <footer className="footer-note">
        BurstProof · 100% deterministic, zero-AI, browser-local rate-limit simulator &amp; edge compiler · MIT License
      </footer>
    </div>
  );
}
