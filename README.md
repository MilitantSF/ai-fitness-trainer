# AI Fitness Trainer (Phase Zero)

Phone-only, zero-backend Progressive Web App (PWA) hosted as static files on GitHub Pages.

## Phase Zero Scope

- Static Vite + TypeScript build deployed to GitHub Pages
- PWA manifest, icons, service worker, offline shell, and iOS Safari Add to Home Screen check
- On-device IndexedDB schema (all master spec object stores) with typed wrapper
- All 52 parameter definitions seeded at version 1 with bounds enforcement, rigid-parameter protection, version bumping, change history, and snapshots
- On-device WebCrypto AES-GCM secret storage (non-extractable key; secrets never appear in repo, exports, or debug logs)
- Storage persistence request with onboarding hard gate, recurring persistence banner, and first-run export walkthrough
- 30-day rolling debug log with automatic pruning and secret redaction
- Backup JSON export/restore and automatic daily snapshots (retaining newest 14)

Phases 1–4 (onboarding workflow, calibration workout, live workout logging, HealthKit/Oura/Hume integrations, live Grok API calls, validators, and deferred Phase 4 features) are not part of Phase Zero.

## Local Development

```bash
npm install
npm run dev
npm run typecheck
npm test
npm run build
```

## Security Note

This repository and its hosted static files contain **no secrets**. API keys and OAuth tokens are stored exclusively on-device in IndexedDB, encrypted with a non-extractable WebCrypto AES-GCM key, and excluded from exports, snapshots, and debug logs.
