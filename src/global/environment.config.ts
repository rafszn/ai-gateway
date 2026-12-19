import { z } from "zod";
import dotenv from "dotenv";

const envFile = `.env.${process.env.NODE_ENV || "development"}`;
dotenv.config({ path: envFile });

const foundryBaseUrlSchema = z.url().refine((value) => {
  const url = new URL(value);

  return (
    url.protocol === "https:" &&
    url.search.length === 0 &&
    url.hash.length === 0 &&
    url.pathname.replace(/\/+$/, "").endsWith("/openai/v1")
  );
}, "FOUNDRY_BASE_URL must be an HTTPS Azure OpenAI v1 URL ending in /openai/v1");

const envSchema = z.object({
  APP_NAME: z.string().default("ai-gateway"),
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),
  PORT: z
    .string()
    .transform((s) => parseInt(s, 10))
    .default(5000),

  /* ---------- mongo ---------- */
  MONGO_URL: z.string(),

  SUPER_ADMIN_USERNAME: z
    .string()
    .trim()
    .min(3)
    .max(64)
    .regex(/^[a-zA-Z0-9._-]+$/)
    .transform((username) => username.toLowerCase()),
  SUPER_ADMIN_PASSWORD: z.string().min(12).max(128),
  ADMIN_JWT_SECRET: z.string().min(32),

  /* ---------- foundry openai ---------- */
  FOUNDRY_BASE_URL: foundryBaseUrlSchema,
  FOUNDRY_API_KEY: z.string().min(1),
  FOUNDRY_MAX_REQUEST_TOKENS: z.coerce
    .number()
    .int()
    .min(16)
    .max(1_200_000)
    .default(150_000),
  FOUNDRY_DEFAULT_OUTPUT_RESERVATION_TOKENS: z.coerce
    .number()
    .int()
    .min(16)
    .max(1_000_000)
    .default(16_384),
  FOUNDRY_UNKNOWN_INPUT_RESERVATION_TOKENS: z.coerce
    .number()
    .int()
    .min(16)
    .max(2_000_000)
    .default(250_000),

  /* ---------- resend ---------- */
  RESEND_API_KEY: z.string().optional(),
  RESEND_FROM: z.string().optional(),

  /* ---------- cloudinary ---------- */
  CLOUDINARY_NAME: z.string().optional(),
  CLOUDINARY_API_KEY: z.string().optional(),
  CLOUDINARY_API_SECRET: z.string().optional(),

  /* ---------- cloudfare r2 ---------- */
  R2_ACCOUNT_ID: z.string().optional(),
  R2_BUCKET_NAME: z.string().optional(),
  R2_ACCESS_KEY_ID: z.string().optional(),
  R2_PUBLIC_BASE_URL: z.string().optional(),
  R2_SECRET_ACCESS_KEY: z.string().optional(),

  /* ---------- cache config ---------- */
  CACHE_DRIVER: z.enum(["redis", "memory"]).default("memory"),
  REDIS_URL: z.string().min(1),

  /* ---------- gateway capacity ---------- */
  REQUEST_BODY_LIMIT: z.string().default("20mb"),
  GATEWAY_LARGE_BODY_BYTES: z.coerce
    .number()
    .int()
    .min(65_536)
    .default(1_048_576),
  STREAM_HEARTBEAT_MS: z.coerce.number().int().min(1_000).default(15_000),
  MEMBER_MAX_CONCURRENT_REQUESTS: z.coerce.number().int().min(1).default(8),
  GATEWAY_MAX_LARGE_BODY_REQUESTS: z.coerce.number().int().min(1).default(20),
  GATEWAY_MAX_CONCURRENT_STREAMS: z.coerce.number().int().min(1).default(150),
  UPSTREAM_IDLE_TIMEOUT_MS: z.coerce.number().int().min(5_000).default(300_000),
  GATEWAY_PROCESSES: z.coerce.number().int().min(1).max(8).default(1),
});

const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
  console.error("Environment validation failed:", parsed.error.format());
  throw new Error("Invalid environment variables");
}

const cfg = parsed.data;

export default cfg;
