import { z } from 'zod';
import {
  ALLOWED_MIME_TYPES,
  DOCUMENT_STATUSES,
  JOB_STATUSES,
  LOCKER_STATUSES,
  ORDER_STATUSES,
  PAPER_SIZES,
  PAYMENT_STATUSES,
  PRINT_COLOR_MODES,
  PRINT_SIDES,
  UPLOAD_LIMITS,
} from '../constants/index.js';

export const OrderStatusSchema = z.enum(ORDER_STATUSES);
export const JobStatusSchema = z.enum(JOB_STATUSES);
export const DocumentStatusSchema = z.enum(DOCUMENT_STATUSES);
export const PaymentStatusSchema = z.enum(PAYMENT_STATUSES);
export const LockerStatusSchema = z.enum(LOCKER_STATUSES);

export const PrintColorModeSchema = z.enum(PRINT_COLOR_MODES);
export const PrintSideSchema = z.enum(PRINT_SIDES);
export const PaperSizeSchema = z.enum(PAPER_SIZES);
export const AllowedMimeTypeSchema = z.enum(ALLOWED_MIME_TYPES);

export const ShopIdSchema = z
  .string()
  .trim()
  .min(3)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/, 'Shop ID must contain only letters, numbers, underscores, or hyphens');

export const PrintOptionsSchema = z.object({
  colorMode: PrintColorModeSchema,
  sides: PrintSideSchema,
  paperSize: PaperSizeSchema.default('A4'),
  copies: z
    .number()
    .int()
    .min(UPLOAD_LIMITS.MIN_COPIES_PER_JOB)
    .max(UPLOAD_LIMITS.MAX_COPIES_PER_JOB)
    .default(1),
  pageRange: z.string().trim().min(1).max(100).optional(),
});

export const DocumentMetadataSchema = z.object({
  fileName: z.string().trim().min(1).max(255),
  mimeType: AllowedMimeTypeSchema,
  sizeBytes: z.number().int().positive().max(UPLOAD_LIMITS.MAX_FILE_SIZE_BYTES),
  pageCount: z
    .number()
    .int()
    .min(UPLOAD_LIMITS.MIN_PAGES_PER_JOB)
    .max(UPLOAD_LIMITS.MAX_PAGES_PER_JOB)
    .optional(),
});

export const QuoteRequestSchema = z.object({
  shopId: ShopIdSchema,
  documentId: z.string().trim().min(1).max(128),
  options: PrintOptionsSchema,
});

export const CreateJobRequestSchema = z.object({
  shopId: ShopIdSchema,
  documentId: z.string().trim().min(1).max(128),
  quoteId: z.string().trim().min(1).max(128),
  options: PrintOptionsSchema,
  idempotencyKey: z.string().trim().min(8).max(128),
});

export const ApiErrorSchema = z.object({
  error: z.object({
    code: z.string().min(1),
    message: z.string().min(1),
    requestId: z.string().optional(),
  }),
});

export const HealthResponseSchema = z.object({
  status: z.enum(['ok', 'degraded']),
  service: z.string().min(1),
  version: z.string().min(1),
  environment: z.string().min(1),
  timestamp: z.string().datetime(),
});
