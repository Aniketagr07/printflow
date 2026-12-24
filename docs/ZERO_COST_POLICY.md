# PrintFlow — Strict Zero-Cost Development Policy

**Maximum Development Budget:** `₹0` (no exceptions without explicit owner approval)  
**Scope:** Applies to ALL current and future PrintFlow milestones (M0–M10).

---

## 1. Strict Restrictions

Without explicit owner authorization, development MUST NOT:
- Subscribe to paid services or enable paid Cloudflare features.
- Deploy paid or remote infrastructure, purchase domains, or enable auto-billing / usage-based services.
- Use paid APIs, paid cloud storage, or paid AI APIs.
- Perform real payment gateway transactions.
- Introduce dependencies requiring commercial licenses or paid accounts.

## 2. Local-First Architecture

Prefer open-source and local development equivalents behind clean replaceable interfaces:
- Local Cloudflare Workers (`wrangler dev --local`)
- Local D1 databases (SQLite-backed)
- Local R2 emulation or local filesystem storage adapter
- Local SQLite job ledger
- Open-source Python and JavaScript libraries
- Mock payment provider (simulating success, failure, pending, duplicate webhook, and invalid signature — never representing simulated payments as real money)
- Simulated ESP32 / locker hardware stubs
- Local automated testing (`vitest`, `pytest`, headless local browser)

## 3. Cloudflare Restrictions

Remote Cloudflare services are strictly optional. Before introducing any remote service:
1. Confirm whether payment details are required.
2. Document usage limits and worst-case billing risk.
3. Confirm whether a local alternative exists (always prefer local first).
4. Stop and request explicit owner approval before proceeding if any charge is possible.

## 4. Mandatory Per-Milestone Cost Audit

Every milestone validation report (`docs/M*_VALIDATION_REPORT.md`) MUST include a Cost Audit table listing:
- Service / dependency
- Local or remote
- Account required?
- Payment details required?
- Can incur charges?
- Free-tier limitations / notes
