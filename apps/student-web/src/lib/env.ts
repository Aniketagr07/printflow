import { z } from 'zod';

/**
 * Validated public frontend environment variables.
 *
 * Security rule: Only `VITE_`-prefixed public configuration belongs here.
 * Never add payment secrets, API private keys, or signing tokens to frontend env.
 */
const frontendEnvSchema = z.object({
  VITE_API_BASE_URL: z
    .string()
    .url('VITE_API_BASE_URL must be a valid URL')
    .default('http://127.0.0.1:8787'),
  VITE_APP_NAME: z.string().min(1).default('PrintFlow'),
  VITE_DEFAULT_SHOP_ID: z.string().min(1).default('DEMO-SHOP'),
  VITE_APP_ENV: z
    .enum(['development', 'staging', 'production'])
    .default('development'),
  VITE_MAX_UPLOAD_SIZE_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(5 * 1024 * 1024),
});

const rawEnv = {
  VITE_API_BASE_URL: import.meta.env.VITE_API_BASE_URL || undefined,
  VITE_APP_NAME: import.meta.env.VITE_APP_NAME || undefined,
  VITE_DEFAULT_SHOP_ID: import.meta.env.VITE_DEFAULT_SHOP_ID || undefined,
  VITE_APP_ENV: import.meta.env.VITE_APP_ENV || undefined,
  VITE_MAX_UPLOAD_SIZE_BYTES: import.meta.env.VITE_MAX_UPLOAD_SIZE_BYTES || undefined,
};

export const env = frontendEnvSchema.parse(rawEnv);

export type FrontendEnv = z.infer<typeof frontendEnvSchema>;
