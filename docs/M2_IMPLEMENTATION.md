# PrintFlow M2 — Database, Private R2 Upload & Preflight API Implementation

**Scope:** Local-first Cloudflare D1 schema/migrations, private Worker-mediated R2 storage, upload session lifecycle, magic-byte preflight screening, rate limiting foundation, and audit logging.  
**Zero-Cost Status:** 100% local (`₹0` cost, zero remote Cloudflare account/S3 credentials required).

---

## 1. Upload Architecture Decision

PrintFlow M2 uses **Worker-mediated upload** (`PUT /api/v1/upload-sessions/:id/upload`) instead of S3-compatible presigned R2 URLs because:
- Presigned R2 URLs require Cloudflare Account ID + R2 S3 API keys/secrets (remote account setup, incompatible with pure local `wrangler dev --local` emulation).
- Worker-mediated uploads execute directly against the native `DOCUMENTS_BUCKET` binding (`R2Bucket.put`), enforcing **bearer token authentication**, **exact byte-size matching**, **size limits**, **magic-byte signature verification**, **shop isolation**, and **single-use upload state transition** (`CREATED -> UPLOADING -> UPLOADED`) before bytes are accepted.

---

## 2. D1 Schema & Migrations

Migration file: `workers/api/migrations/0001_m2_core_schema.sql`  
Local dev seed: `scripts/seed-local-d1.sql` (never included in production migrations)

Tables created in M2:
- `shops` — tenant registry (`id`, `code UNIQUE`, `status`, `currency`)
- `upload_sessions` — upload lifecycle, hashed bearer token (`token_hash UNIQUE`), opaque `object_key UNIQUE`, expected/actual sizes, `sha256_hex`, expiry, rejection details
- `documents` — private document metadata (`page_count` always `NULL` during M2 screening; populated later by isolated agent PDF validation), `retention_expires_at`, soft deletion
- `audit_logs` — append-only security/lifecycle audit trail (never logs raw tokens or file bytes)

### Local Setup Commands

```powershell
cd D:\computer\Projects\PrintFlow\workers\api
npx wrangler d1 migrations apply printflow-local --local
npx wrangler d1 execute printflow-local --local --file=..\..\scripts\seed-local-d1.sql
npx wrangler dev --local --port 8787
```

---

## 3. Upload Session Lifecycle

```text
CREATED -> UPLOADING -> UPLOADED -> VALIDATING -> READY | REJECTED
(any non-terminal state) -> EXPIRED | DELETED
```

- All transitions use conditional SQL `UPDATE ... WHERE id = ? AND status = ?`.
- Raw bearer tokens (`pfup_...`, 256-bit CSPRNG) are returned **once** on creation; D1 stores only the SHA-256 hex digest.
- Comparison uses constant-time `timingSafeEqualHex()`.
- Object keys are always `shops/{shopId}/docs/{documentId}/{randomUuid}` — never derived from user filenames.
- `sanitizeDisplayName()` strips directory traversal and control characters strictly for display metadata.

---

## 4. API Endpoints

| Method | Path | Auth | Behavior |
|---|---|---|---|
| `GET` | `/health` | Public | Liveness + D1 `SELECT 1` connectivity check |
| `GET` | `/api/v1` | Public | API version, implemented M2 routes, planned M3+ groups |
| `POST` | `/api/v1/upload-sessions` | Public (rate-limited) | Create session + return `uploadToken` **once** (`201`) |
| `PUT` | `/api/v1/upload-sessions/:id/upload` | Bearer token | Worker-mediated private R2 upload (`200`, `400`, `409`, `410`, `413`, `415`) |
| `POST` | `/api/v1/upload-sessions/:id/complete` | Bearer token | Idempotent completion verifying R2 object & size (`200`) |
| `GET` | `/api/v1/upload-sessions/:id` | Bearer token | Authenticated status lookup (`200`, never exposes hash or bytes) |
| `POST` | `/api/v1/upload-sessions/:id/preflight` | Bearer token | Screening checks ONLY (`screeningOnly: true`, `readyToPrint: false`, `pageCount: null`) |
| `DELETE` | `/api/v1/upload-sessions/:id` | Bearer token | Deletes private R2 object + soft-deletes D1 rows (`200`) |

---

## 5. Known Limitations

- **Screening != full validation:** Magic-byte checks confirm header signatures only. Full structural PDF validation, encryption detection, and authoritative page counting remain in the isolated M1 Python agent (`PdfValidator`).
- **Rate limiter:** In-memory fixed-window limiter is suitable for single-isolate local development; production should layer Cloudflare WAF / Durable Objects.
- **No automated cron cleanup yet:** `PrintFlowRepository.markExpiredSessions()` is implemented and tested; scheduled triggering belongs to a later milestone.
