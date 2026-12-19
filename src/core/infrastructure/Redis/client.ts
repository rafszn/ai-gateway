import { Redis } from "ioredis";
import cfg from "../../../global/environment.config.js";
import { AppError } from "../../../global/middlewares/error-handler.js";
import { HTTP_STATUS } from "../../../global/constants/http-status-codes.js";

function createRedisClient(): Redis {
  if (!cfg.REDIS_URL) {
    throw new AppError(
      "[Redis] REDIS_URL is not set. Redis client was not created.",
      HTTP_STATUS.FORBIDDEN,
    );
  }
  const redis = new Redis(cfg.REDIS_URL, {
    lazyConnect: true,
    commandTimeout: 5_000,
    enableReadyCheck: true,
    maxRetriesPerRequest: 3,
  });

  redis.on("connect", () => {
    console.info("[Redis] Connected.");
  });

  redis.on("ready", () => {
    console.info("[Redis] Ready.");
  });

  redis.on("error", (error) => {
    console.error("[Redis] Error:", error.message);
  });

  redis.on("close", () => {
    console.warn("[Redis] Connection closed.");
  });

  return redis;
}

export const redisClient = createRedisClient();
