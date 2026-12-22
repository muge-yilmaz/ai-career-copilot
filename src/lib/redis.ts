import { Redis } from "@upstash/redis";
import { Ratelimit } from "@upstash/ratelimit";

const WINDOW_MS = 60_000;
const MAX_REQUESTS = 10;
const REDIS_COOLDOWN_MS = 60_000;
const memoryHits = new Map<string, number[]>();
let redisUnavailableUntil = 0;

function hasUpstashConfig() {
  return Boolean(process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN);
}

function isDevelopment() {
  return process.env.NODE_ENV !== "production";
}

function rateLimitedResponse(reset: number) {
  return Response.json(
    {
      error: "Too many requests. Please try again later.",
      code: "rate_limited",
      reset,
    },
    { status: 429 },
  );
}

function unavailableResponse() {
  return Response.json({ error: "Rate limiting is unavailable." }, { status: 503 });
}

function enforceMemoryRateLimit(identifier: string): Response | null {
  const now = Date.now();
  const recent = (memoryHits.get(identifier) ?? []).filter((timestamp) => now - timestamp < WINDOW_MS);
  recent.push(now);
  memoryHits.set(identifier, recent);

  if (recent.length > MAX_REQUESTS) {
    return rateLimitedResponse((recent[0] ?? now) + WINDOW_MS);
  }

  return null;
}

function fallbackWhenRedisUnavailable(identifier: string, reason: string): Response | null {
  if (isDevelopment()) {
    console.warn(`${reason} Using in-memory rate limiting.`);
    return enforceMemoryRateLimit(identifier);
  }

  return unavailableResponse();
}

// Upstash Redis istemcisi
export const redis = new Redis({
  url: process.env.UPSTASH_REDIS_REST_URL || "",
  token: process.env.UPSTASH_REDIS_REST_TOKEN || "",
  retry: isDevelopment() ? { retries: 1 } : undefined,
});

// Dakikada maksimum 10 isteğe izin veren Rate Limiter konfigürasyonu
export const ratelimit = new Ratelimit({
  redis: redis,
  limiter: Ratelimit.slidingWindow(MAX_REQUESTS, "1 m"), // 1 dakikalık pencerede 10 istek
  analytics: true,
});

export async function enforceRateLimit(identifier: string): Promise<Response | null> {
  if (!hasUpstashConfig()) {
    return fallbackWhenRedisUnavailable(identifier, "Upstash Redis is not configured.");
  }

  if (Date.now() < redisUnavailableUntil) {
    return fallbackWhenRedisUnavailable(identifier, "Upstash Redis is unreachable.");
  }

  try {
    const { success, reset } = await ratelimit.limit(identifier);
    redisUnavailableUntil = 0;
    if (!success) {
      return rateLimitedResponse(reset);
    }
    return null;
  } catch (error) {
    redisUnavailableUntil = Date.now() + REDIS_COOLDOWN_MS;
    console.error("Rate limit Redis error:", error);
    return fallbackWhenRedisUnavailable(identifier, "Upstash Redis is unreachable.");
  }
}
