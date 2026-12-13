import { isIP } from "node:net";

import type { Request, Response, RequestHandler } from "express";

export const HTTP_BODY_LIMIT = "512kb";

export const RATE_WINDOW_MS = 60_000;

export const MAX_IP_REQUESTS = 300;

export const MAX_SESSION_REQUESTS = 120;

export const MAX_ANONYMOUS_REQUESTS = 20;

export const MAX_RATE_BUCKETS = 4096;

interface RateBucket {
  count: number;
  expiresAt: number;
}

interface RateDecision {
  allowed: boolean;
  retryAfter: number;
}

export interface SecurityOptions {
  readonly allowedOrigins: readonly string[];

  readonly proxyMode?: "direct" | "railway";

  readonly resolveSessionId?: (request: Request) => string | null;

  readonly now?: () => number;
}

export class FixedWindowRateLimiter {
  readonly #buckets = new Map<string, RateBucket>();

  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  consume(key: string, limit: number): RateDecision {
    const now = this.#now();

    let bucket = this.#buckets.get(key);

    if (bucket && bucket.expiresAt <= now) {
      this.#buckets.delete(key);

      bucket = undefined;
    }

    if (!bucket) {
      if (this.#buckets.size >= MAX_RATE_BUCKETS) {
        for (const [entry, value] of this.#buckets) {
          if (value.expiresAt <= now) {
            this.#buckets.delete(entry);
          }
        }
      }

      if (this.#buckets.size >= MAX_RATE_BUCKETS) {
        return {
          allowed: false,
          retryAfter: 60,
        };
      }

      bucket = {
        count: 0,
        expiresAt: now + RATE_WINDOW_MS,
      };

      this.#buckets.set(key, bucket);
    }

    const retryAfter = Math.max(1, Math.ceil((bucket.expiresAt - now) / 1000));

    if (bucket.count >= limit) {
      return {
        allowed: false,
        retryAfter,
      };
    }

    bucket.count += 1;

    return {
      allowed: true,
      retryAfter: 0,
    };
  }
}

function fail(
  request: Request,
  response: Response,
  status: number,
  code: string,
  message: string,
): void {
  if (request.path === "/mcp" || request.path.startsWith("/mcp/")) {
    response.status(status).json({
      jsonrpc: "2.0",
      id: null,
      error: {
        code: -32000,
        message,
        data: {
          code,
          requestId: response.locals.requestId,
        },
      },
    });

    return;
  }

  response.status(status).json({
    error: {
      code,
      message,
      requestId: response.locals.requestId,
    },
  });
}

function isProtectedPath(path: string): boolean {
  const normalized = path.toLowerCase();

  return (
    normalized === "/api" ||
    normalized.startsWith("/api/") ||
    normalized === "/mcp" ||
    normalized.startsWith("/mcp/") ||
    normalized === "/authorize" ||
    normalized.startsWith("/authorize/") ||
    normalized === "/token" ||
    normalized.startsWith("/token/") ||
    normalized === "/oauth" ||
    normalized.startsWith("/oauth/") ||
    normalized.startsWith("/.well-known/oauth-")
  );
}

function isSafeMethod(method: string): boolean {
  return method === "GET" || method === "HEAD" || method === "OPTIONS";
}

function validateOrigins(origins: readonly string[]): ReadonlySet<string> {
  const validated = new Set<string>();

  for (const origin of origins) {
    let url: URL;

    try {
      url = new URL(origin);
    } catch {
      throw new Error("Invalid allowed origin configuration");
    }

    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.origin !== origin ||
      url.username ||
      url.password
    ) {
      throw new Error("Invalid allowed origin configuration");
    }

    validated.add(origin);
  }

  return validated;
}

export const securityHeaders: RequestHandler = (_request, response, next) => {
  response.set({
    "X-Content-Type-Options": "nosniff",

    "X-Frame-Options": "DENY",

    "Referrer-Policy": "no-referrer",

    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",

    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",

    "Cache-Control": "no-store",
  });

  next();
};

// Railway mode is only for a service reachable exclusively through trusted HTTP ingress.
// Never enable it with untrusted private callers or a public TCP proxy.
export function resolveRateLimitIp(
  request: Pick<Request, "socket" | "headers">,
  mode: "direct" | "railway",
): string {
  const forwarded = request.headers["x-real-ip"];
  if (mode === "railway" && typeof forwarded === "string" && !forwarded.includes("%") && isIP(forwarded)) {
    // Normalize equivalent IPv6 spellings so they share a bucket.
    return isIP(forwarded) === 6
      ? new URL(`http://[${forwarded}]/`).hostname
      : forwarded;
  }
  return request.socket.remoteAddress ?? "unknown";
}

export function createSecurityMiddleware(
  options: SecurityOptions,
): RequestHandler {
  const origins = validateOrigins(options.allowedOrigins);

  const limiter = new FixedWindowRateLimiter(options.now);

  function enforceRate(
    request: Request,
    response: Response,
    key: string,
    limit: number,
  ): boolean {
    const decision = limiter.consume(key, limit);

    if (decision.allowed) {
      return true;
    }

    response.set("Retry-After", String(decision.retryAfter));

    fail(
      request,
      response,
      429,
      "RATE_LIMIT_EXCEEDED",
      "Request rate limit exceeded.",
    );

    return false;
  }

  return (request, response, next) => {
    if (!isProtectedPath(request.path)) {
      next();
      return;
    }

    const path = request.path.toLowerCase();

    const ip = resolveRateLimitIp(request, options.proxyMode ?? "direct");

    if (!enforceRate(request, response, "ip:" + ip, MAX_IP_REQUESTS)) {
      return;
    }

    const origin = request.get("origin");

    if (origin !== undefined && !origins.has(origin)) {
      fail(
        request,
        response,
        403,
        "ORIGIN_NOT_ALLOWED",
        "Request origin is not allowed.",
      );

      return;
    }

    const authorizationNavigation =
      path === "/authorize" &&
      request.method === "GET" &&
      request.get("sec-fetch-mode") === "navigate";

    if (
      request.get("sec-fetch-site") === "cross-site" &&
      !authorizationNavigation
    ) {
      fail(
        request,
        response,
        403,
        "CROSS_SITE_REQUEST",
        "Cross-site requests are not allowed.",
      );

      return;
    }

    if (
      path.startsWith("/api/") &&
      !isSafeMethod(request.method) &&
      !request.is("application/json")
    ) {
      fail(
        request,
        response,
        415,
        "UNSUPPORTED_MEDIA_TYPE",
        "A JSON request body is required.",
      );

      return;
    }

    if (
      path.startsWith("/api/") &&
      !isSafeMethod(request.method) &&
      request.get("sec-fetch-site") !== undefined &&
      origin === undefined
    ) {
      fail(
        request,
        response,
        403,
        "ORIGIN_REQUIRED",
        "A trusted browser origin is required.",
      );

      return;
    }

    const sessionId = options.resolveSessionId?.(request) ?? null;

    if (sessionId) {
      if (
        !enforceRate(
          request,
          response,
          "session:" + sessionId,
          MAX_SESSION_REQUESTS,
        )
      ) {
        return;
      }
    } else if (
      !enforceRate(request, response, "anonymous:" + ip, MAX_ANONYMOUS_REQUESTS)
    ) {
      return;
    }

    next();
  };
}
