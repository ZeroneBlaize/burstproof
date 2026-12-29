# BurstProof

![BurstProof Social Banner](./public/og-image.png)

> **100% Zero-AI, browser-local multi-algorithm API rate-limit burst-edge simulator (`v1.1.0`: `Fixed Window`, `Sliding Window Counter`, `Exact Sliding Window Log`, `Token Bucket`, `Leaky Bucket / GCRA`) with Per-Client key isolation, 429 retry-loop modeling, Nginx CLF log import & 6 production edge compilers (`Nginx`, `Cloudflare`, `Envoy`, `Redis Lua`, `Traefik`, `HAProxy`).**

- **Live App (PWA):** https://zeroneblaize.github.io/burstproof/
- **CLI:** `npx burstproof simulate <trace.csv|json> --limit 10 --window 10 --burst 2 --scope per_client`
- **Privacy:** Runs 100% locally in your browser or Node runtime. Traffic traces never leave your machine.

## Preview

![BurstProof Desktop Preview](./docs/screenshots/desktop.png)

*Responsive layout verified at `390×844` mobile viewport with zero page-level horizontal overflow, plus light and dark mode themes.*

## Key Features (`v1.1.0`)

- **5 Lockstep Deterministic Engines**: Side-by-side comparison of Fixed Window, Sliding Window Counter, **Exact Sliding Window Log (`O(N)` zero-leak)**, Token Bucket, and Leaky Bucket (GCRA).
- **Per-Client Key Scope & 429 Retry-Loop Simulator**: Toggle `Global` vs `Per-Client Key` isolation and simulate `Immediate` vs `Exponential Backoff + Jitter` retry feedback loops.
- **Compare All 5 Lanes + Shareable URL Hash**: Stack all 5 algorithm timelines vertically and share exact scenarios via URL hash links.
- **Access-Log Importer**: Paste CSV, JSON arrays, or **Nginx/Apache CLF & ISO access logs**.
- **6 Edge Config Compilers**: Copy/Download for **Nginx**, **Cloudflare WAF JSON**, **Envoy YAML**, **Redis Atomic Lua**, **Traefik RateLimit YAML**, and **HAProxy `stick-table`**.

## CLI Usage

```bash
# Simulate a CSV or JSON trace across all 5 algorithms
node bin/burstproof.mjs simulate trace.csv --limit 10 --window 10 --burst 2 --scope per_client --fail-on leak

# Cross-compile edge rate-limit configs
node bin/burstproof.mjs compile --target traefik --limit 10 --window 10 --burst 2
node bin/burstproof.mjs compile --target haproxy --limit 10 --window 10 --burst 2
```

## Development & Verification

```bash
npm install
npm run verify
```

## License

MIT License — Sahil Deshpande (`zeroneblaize+github@gmail.com`)
