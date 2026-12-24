import type { z } from 'zod';
import type {
  ALLOWED_FILE_EXTENSIONS,
  ALLOWED_MIME_TYPES,
} from '../constants/index.js';
import type {
  ApiErrorSchema,
  CreateJobRequestSchema,
  DocumentMetadataSchema,
  DocumentStatusSchema,
  HealthResponseSchema,
  JobStatusSchema,
  LockerStatusSchema,
  OrderStatusSchema,
  PaperSizeSchema,
  PaymentStatusSchema,
  PrintColorModeSchema,
  PrintOptionsSchema,
  PrintSideSchema,
  QuoteRequestSchema,
} from '../schemas/index.js';

export type OrderStatus = z.infer<typeof OrderStatusSchema>;
export type JobStatus = z.infer<typeof JobStatusSchema>;
export type DocumentStatus = z.infer<typeof DocumentStatusSchema>;
export type PaymentStatus = z.infer<typeof PaymentStatusSchema>;
export type LockerStatus = z.infer<typeof LockerStatusSchema>;

export type PrintColorMode = z.infer<typeof PrintColorModeSchema>;
export type PrintSide = z.infer<typeof PrintSideSchema>;
export type PaperSize = z.infer<typeof PaperSizeSchema>;

export type AllowedMimeType = (typeof ALLOWED_MIME_TYPES)[number];
export type AllowedFileExtension = (typeof ALLOWED_FILE_EXTENSIONS)[number];

export type PrintOptions = z.infer<typeof PrintOptionsSchema>;
export type DocumentMetadata = z.infer<typeof DocumentMetadataSchema>;
export type QuoteRequest = z.infer<typeof QuoteRequestSchema>;
export type CreateJobRequest = z.infer<typeof CreateJobRequestSchema>;
export type ApiError = z.infer<typeof ApiErrorSchema>;
export type HealthResponse = z.infer<typeof HealthResponseSchema>;
