import type { NextFunction, Request, Response } from "express";
import { StatusCodes } from "http-status-codes";
import { getRedisClient, isRedisAvailable } from "../../libs/redis.lib.js";

interface RateLimitRule {
  name: string;
  windowSeconds: number;
  maxRequests: number;
  message: string;
}

interface MemoryBucket {
  count: number;
  expiresAt: number;
}

const memoryBuckets = new Map<string, MemoryBucket>();

// Periodically prune expired fallback buckets to prevent unbounded memory growth
setInterval(() => {
  const now = Date.now();
  for (const [key, bucket] of memoryBuckets.entries()) {
    if (now > bucket.expiresAt) {
      memoryBuckets.delete(key);
    }
  }
}, 5 * 60 * 1000).unref();

async function incrementCounter(
  key: string,
  windowSeconds: number
): Promise<{ count: number; ttlSeconds: number }> {
  if (isRedisAvailable()) {
    try {
      const client = getRedisClient()!;
      const count = await client.incr(key);
      if (count === 1) {
        await client.expire(key, windowSeconds);
      }
      const ttl = await client.ttl(key);
      return {
        count,
        ttlSeconds: ttl > 0 ? ttl : windowSeconds,
      };
    } catch (err: any) {
      console.warn(
        `[SupportChatRateLimit] Redis error, using memory fallback: ${err.message}`
      );
    }
  }

  const now = Date.now();
  const existing = memoryBuckets.get(key);
  if (!existing || now > existing.expiresAt) {
    memoryBuckets.set(key, {
      count: 1,
      expiresAt: now + windowSeconds * 1000,
    });
    return { count: 1, ttlSeconds: windowSeconds };
  }

  existing.count += 1;
  return {
    count: existing.count,
    ttlSeconds: Math.max(1, Math.ceil((existing.expiresAt - now) / 1000)),
  };
}

function createDistributedRateLimiter(rules: RateLimitRule[]) {
  return async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    const clientIp = req.ip || req.socket.remoteAddress || "unknown";

    for (const rule of rules) {
      const key = `ratelimit:support-chat:${rule.name}:${clientIp}`;
      const { count, ttlSeconds } = await incrementCounter(
        key,
        rule.windowSeconds
      );

      res.setHeader("X-RateLimit-Limit", String(rule.maxRequests));
      res.setHeader(
        "X-RateLimit-Remaining",
        String(Math.max(0, rule.maxRequests - count))
      );

      if (count > rule.maxRequests) {
        res.setHeader("Retry-After", String(ttlSeconds));
        res.status(StatusCodes.TOO_MANY_REQUESTS).json({
          success: false,
          message: rule.message,
          retryAfter: ttlSeconds,
        });
        return;
      }
    }

    next();
  };
}

/**
 * Normal-user limits for sending/retrying messages:
 * - Max 12 messages per minute (prevents rapid bot spam)
 * - Max 60 messages per hour (prevents sustained abuse)
 */
export const chatSendLimiter = createDistributedRateLimiter([
  {
    name: "send-1m",
    windowSeconds: 60,
    maxRequests: 12,
    message:
      "You are sending messages too quickly. Please wait a moment before trying again.",
  },
  {
    name: "send-1h",
    windowSeconds: 60 * 60,
    maxRequests: 60,
    message:
      "Hourly chat message limit reached. Please try again later or call helpline 1100.",
  },
]);

/**
 * Limits for SSE stream connections (allows normal tab refreshes/reconnects).
 */
export const chatStreamLimiter = createDistributedRateLimiter([
  {
    name: "stream-1m",
    windowSeconds: 60,
    maxRequests: 20,
    message: "Too many stream connection attempts. Please wait a moment.",
  },
]);

/**
 * Limits for read/rating endpoints (welcome, history, rate).
 */
export const chatReadLimiter = createDistributedRateLimiter([
  {
    name: "read-1m",
    windowSeconds: 60,
    maxRequests: 60,
    message: "Too many requests. Please slow down.",
  },
]);
