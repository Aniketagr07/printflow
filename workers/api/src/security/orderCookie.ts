/**
 * Scoped HttpOnly order recovery cookie helpers & strict Origin CSRF validation.
 *
 * Design:
 * - Cookie name is `pf_order_access` and Path is strictly scoped to
 *   `/api/v1/orders/<orderId>` so each order has an isolated browser credential.
 * - HttpOnly prevents JavaScript access (never stored in localStorage/sessionStorage/URLs).
 * - SameSite=Lax blocks cross-site POST CSRF while allowing same-site navigation.
 * - Secure is enabled automatically in staging/production or on HTTPS requests.
 * - Mutating cookie-authenticated requests MUST pass strict Origin validation.
 */

export const ORDER_ACCESS_COOKIE_NAME = 'pf_order_access';

const DEFAULT_ALLOWED_ORIGINS = ['http://localhost:5173', 'http://127.0.0.1:5173'];

export function buildOrderCookiePath(orderId: string): string {
  return `/api/v1/orders/${encodeURIComponent(orderId)}`;
}

export function shouldUseSecureCookie(environment?: string, requestUrl?: string): boolean {
  const env = environment?.trim().toLowerCase();
  if (env === 'production' || env === 'staging') return true;
  return Boolean(requestUrl && requestUrl.startsWith('https://'));
}

export function buildSetOrderAccessCookieHeader(
  orderId: string,
  rawToken: string,
  maxAgeSeconds: number,
  secure: boolean,
): string {
  const path = buildOrderCookiePath(orderId);
  const maxAge = Math.max(0, Math.floor(maxAgeSeconds));
  const secureFlag = secure ? '; Secure' : '';
  return `${ORDER_ACCESS_COOKIE_NAME}=${rawToken}; Path=${path}; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secureFlag}`;
}

export function buildClearOrderAccessCookieHeader(orderId: string, secure: boolean): string {
  const path = buildOrderCookiePath(orderId);
  const secureFlag = secure ? '; Secure' : '';
  return `${ORDER_ACCESS_COOKIE_NAME}=; Path=${path}; HttpOnly; SameSite=Lax; Max-Age=0${secureFlag}`;
}

export function extractCookieValue(
  cookieHeader: string | undefined,
  name: string,
): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const eqIndex = part.indexOf('=');
    if (eqIndex === -1) continue;
    const cookieName = part.slice(0, eqIndex).trim();
    if (cookieName !== name) continue;
    const cookieValue = part.slice(eqIndex + 1).trim();
    return cookieValue || null;
  }
  return null;
}

export function parseAllowedOrigins(rawAllowedOrigins?: string): string[] {
  if (!rawAllowedOrigins) return DEFAULT_ALLOWED_ORIGINS;
  const parsed = rawAllowedOrigins
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
  return parsed.length > 0 ? parsed : DEFAULT_ALLOWED_ORIGINS;
}

export function isAllowedOrigin(
  origin: string | undefined,
  rawAllowedOrigins?: string,
): boolean {
  const normalized = origin?.trim();
  if (!normalized) return false;
  return parseAllowedOrigins(rawAllowedOrigins).includes(normalized);
}
