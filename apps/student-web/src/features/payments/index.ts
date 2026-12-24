/**
 * Payments feature module (M0 placeholder).
 *
 * Planned M1+ responsibilities:
 * - Creating payment orders via backend API (`POST /payments/create`)
 * - Opening hosted checkout / UPI intent using public identifiers only
 * - Polling payment confirmation status (webhook verification happens strictly server-side)
 *
 * Security rule: Never include payment secrets or webhook verification logic in the frontend.
 */
export const PAYMENTS_FEATURE_STATUS = 'placeholder-m0' as const;
