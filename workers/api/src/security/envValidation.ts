/**
 * Fail-closed runtime environment validation guard (M6.3.1).
 *
 * Security invariants:
 * - In `staging` and `production`, rejects missing, weak, or `local-dev-only-*`
 *   placeholder secrets, missing D1 binding, or missing/insecure storage bindings.
 * - NEVER logs or returns any secret value — only variable names and reason codes.
 * - Does NOT block valid `development` or `test` local environments.
 */

import type { Bindings } from '../types';

export type EnvValidationResult =
  | { ok: true }
  | { ok: false; issues: string[] };

const VALID_ENVIRONMENTS = new Set(['development', 'test', 'staging', 'production']);
const PLACEHOLDER_PREFIX = 'local-dev-only-';
const MIN_SECRET_LENGTH_STRICT = 32;
const MIN_DOC_KEY_LENGTH_LOCAL = 16;

function isPlaceholderValue(value: string): boolean {
  const lower = value.toLowerCase();
  return lower.startsWith(PLACEHOLDER_PREFIX) || lower.includes('change-me');
}

export function validateRuntimeEnv(env: Bindings): EnvValidationResult {
  const issues: string[] = [];
  const rawEnv = (env.ENVIRONMENT ?? 'development').trim().toLowerCase();

  if (!VALID_ENVIRONMENTS.has(rawEnv)) {
    issues.push('ENVIRONMENT must be one of: development, test, staging, production');
    return { ok: false, issues };
  }

  const isStrict = rawEnv === 'staging' || rawEnv === 'production';

  // Even in local dev, if KV is bound, DOCUMENT_ENCRYPTION_KEY must be valid (never plaintext).
  if (env.DOCUMENTS_KV) {
    const docKey = env.DOCUMENT_ENCRYPTION_KEY?.trim() ?? '';
    const minLen = isStrict ? MIN_SECRET_LENGTH_STRICT : MIN_DOC_KEY_LENGTH_LOCAL;
    if (docKey.length < minLen) {
      issues.push(`DOCUMENT_ENCRYPTION_KEY missing or shorter than ${minLen} characters`);
    } else if (isStrict && isPlaceholderValue(docKey)) {
      issues.push('DOCUMENT_ENCRYPTION_KEY uses a disallowed local placeholder value');
    }
  }

  if (!isStrict) {
    return issues.length === 0 ? { ok: true } : { ok: false, issues };
  }

  // Strict checks for staging & production:
  if (!env.DB) {
    issues.push('DB (Cloudflare D1) binding is required');
  }
  if (!env.DOCUMENTS_KV && !env.DOCUMENTS_BUCKET) {
    issues.push('Document storage binding (DOCUMENTS_KV or DOCUMENTS_BUCKET) is required');
  }

  const requiredSecrets: Array<keyof Bindings> = [
    'INTERNAL_PROCESSOR_SECRET',
    'MOCK_PAYMENT_WEBHOOK_SECRET',
    'STATION_KEY_ENCRYPTION_SECRET',
  ];
  if (env.DOCUMENTS_KV) {
    // Already validated length/placeholder above, ensure present in summary too if missing
  }

  for (const key of requiredSecrets) {
    const raw = typeof env[key] === 'string' ? env[key].trim() : '';
    if (raw.length < MIN_SECRET_LENGTH_STRICT) {
      issues.push(`${key} missing or shorter than ${MIN_SECRET_LENGTH_STRICT} characters`);
    } else if (isPlaceholderValue(raw)) {
      issues.push(`${key} uses a disallowed local placeholder value`);
    }
  }

  const maxUpload = Number.parseInt(env.MAX_UPLOAD_SIZE_BYTES ?? '', 10);
  if (!Number.isFinite(maxUpload) || maxUpload <= 0) {
    issues.push('MAX_UPLOAD_SIZE_BYTES must be a positive integer');
  } else if (env.DOCUMENTS_KV && maxUpload > 10 * 1024 * 1024) {
    issues.push('MAX_UPLOAD_SIZE_BYTES exceeds safe Workers Free KV ceiling (10 MiB)');
  }

  if (env.CORS_ALLOWED_ORIGINS?.includes('*')) {
    issues.push('CORS_ALLOWED_ORIGINS must not contain wildcard (*)');
  }

  return issues.length === 0 ? { ok: true } : { ok: false, issues };
}
