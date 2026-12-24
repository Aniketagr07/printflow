export const APP_NAME = 'PrintFlow' as const;
export const API_VERSION = 'v1' as const;
export const DEFAULT_SHOP_ID = 'DEMO-SHOP' as const;

export const ORDER_STATUSES = [
  'pending_preflight',
  'preflight_failed',
  'quoted',
  'awaiting_payment',
  'paid',
  'queued',
  'assigned',
  'printing',
  'printed',
  'ready_for_collection',
  'collected',
  'failed',
  'cancelled',
  'refunded',
] as const;

export const JOB_STATUSES = ORDER_STATUSES;

export const DOCUMENT_STATUSES = [
  'uploading',
  'uploaded',
  'scanning',
  'preflight_ready',
  'rejected',
  'deleted',
] as const;

export const PAYMENT_STATUSES = [
  'created',
  'pending',
  'authorized',
  'captured',
  'failed',
  'refund_pending',
  'refunded',
] as const;

export const LOCKER_STATUSES = [
  'locked',
  'unlocking',
  'unlocked',
  'door_open',
  'fault',
  'offline',
  'maintenance',
] as const;

export const PRINT_COLOR_MODES = ['bw', 'color'] as const;
export const PRINT_SIDES = ['single', 'double'] as const;
export const PAPER_SIZES = ['A4', 'A3', 'LETTER', 'LEGAL'] as const;

export const ALLOWED_MIME_TYPES = [
  'application/pdf',
  'image/png',
  'image/jpeg',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
] as const;

export const ALLOWED_FILE_EXTENSIONS = [
  '.pdf',
  '.png',
  '.jpg',
  '.jpeg',
  '.docx',
  '.pptx',
  '.xlsx',
] as const;

export const UPLOAD_LIMITS = {
  MAX_FILE_SIZE_BYTES: 5 * 1024 * 1024,
  STAGING_MAX_FILE_SIZE_BYTES: 5 * 1024 * 1024,
  LOCAL_DEV_MAX_FILE_SIZE_BYTES: 10 * 1024 * 1024,
  MIN_PAGES_PER_JOB: 1,
  MAX_PAGES_PER_JOB: 500,
  MIN_COPIES_PER_JOB: 1,
  MAX_COPIES_PER_JOB: 50,
} as const;

export const COLLECTION_LIMITS = {
  QR_TOKEN_TTL_MINUTES: 60,
  PIN_LENGTH: 6,
  MAX_COLLECTION_ATTEMPTS: 5,
  UNCOLLECTED_HOLD_HOURS: 24,
} as const;
