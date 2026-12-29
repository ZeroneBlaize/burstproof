# BurstProof

![BurstProof Social Banner](./public/og-image.png)

> **100% Zero-AI, browser-local multi-algorithm API rate-limit burst-edge simulator (`Fixed Window`, `Sliding Window Counter`, `Token Bucket`, `Leaky Bucket / GCRA`) with Jain fairness metrics & production edge config cross-compiler (`Nginx`, `Cloudflare`, `Envoy`, `Redis Atomic Lua`).**

- **Live App (PWA):** https://zeroneblaize.github.io/burstproof/
- **CLI:** `npx burstproof simulate <trace.csv|json> --limit 10 --window 10 --burst 2`
- **Privacy:** Runs 100% locally in your browser or Node runtime. Traffic traces never leave your machine.

## Preview

![BurstProof Desktop Preview](./docs/screenshots/desktop.png)

*Responsive layout verified at `390×844` mobile viewport with zero page-level horizontal overflow, plus light and dark mode themes.*

## Key Features

- **4 Lockstep Deterministic Engines**: Side-by-side comparison of **Fixed Window Counter**, **Sliding Window Counter**, **Token Bucket**, and **Leaky Bucket (GCRA)** against the exact same request trace.
- **Boundary 2× Attack & Real-World Presets**: Test `Boundary 2× Attack`, `Thundering-Herd Retry Storm`, `Steady + Microburst`, `Clean Paced Traffic`, or paste custom CSV/JSON request traces.
- **Interactive SVG Timeline Chart**: Visualizes per-second `200 OK` vs `429` throttled stacks with dashed window reset edge markers.
- **Jain Fairness & Rolling-Window Audit**: Computes exact peak rolling request count, boundary leak excess, burst ratio, and per-client Jain fairness index.
- **Edge Config Cross-Compiler**: One-click Copy/Download for **Nginx `limit_req_zone`**, **Cloudflare WAF JSON**, **Envoy `local_ratelimit` YAML**, and **Redis Atomic Lua (GCRA)**.

## CLI Usage

```bash
# Simulate a CSV or JSON request trace and fail CI on boundary leaks
node bin/burstproof.mjs simulate trace.csv --limit 10 --window 10 --burst 2 --fail-on leak

# Emit JSON report
node bin/burstproof.mjs simulate trace.json --limit 10 --window 10 --format json

# Cross-compile edge rate-limit config
node bin/burstproof.mjs compile --target nginx --limit 10 --window 10 --burst 2
node bin/burstproof.mjs compile --target cloudflare --limit 10 --window 10 --burst 2
node bin/burstproof.mjs compile --target envoy --limit 10 --window 10 --burst 2
node bin/burstproof.mjs compile --target redis --limit 10 --window 10 --burst 2
```

## Development & Verification

```bash
npm install
npm run verify
```

## License

MIT License — Sahil Deshpande (`zeroneblaize+github@gmail.com`)
