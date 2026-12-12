import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import express from "express";

import type { Server } from "node:http";

import type { AddressInfo } from "node:net";

import { gzipSync } from "node:zlib";

import { createApplication } from "../../src/application.js";

import { createApp } from "../../src/app.js";

import {
  FixedWindowRateLimiter,
  MAX_ANONYMOUS_REQUESTS,
  MAX_SESSION_REQUESTS,
  MAX_RATE_BUCKETS,
  RATE_WINDOW_MS,
  createSecurityMiddleware,
} from "../../src/api/security.middleware.js";

import { BROWSER_SESSION_TTL_MS } from "../../src/auth/session-store.js";

import {
  ExecutionStatus,
  ExecutionErrorCode,
} from "../../src/execution/execution.types.js";

const TRUSTED_ORIGIN = "https://vetobox.example.com";

const UNTRUSTED_ORIGIN = "https://untrusted.example.com";

const REFUND_CODE = `
  return await tools.call(
    "billing.issue_refund",
    {
      chargeId: "CHG-002",
      amountCents: 450000,
      currency: "USD",
      reason: "Duplicate payment"
    }
  );
`;

describe("Bounded request rate limiter", () => {
  it("allows requests within a fixed window", () => {
    const limiter = new FixedWindowRateLimiter(() => 1000);

    expect(limiter.consume("session-a", 2).allowed).toBe(true);

    expect(limiter.consume("session-a", 2).allowed).toBe(true);
  });

  it("rejects requests after the window allowance", () => {
    const limiter = new FixedWindowRateLimiter(() => 1000);

    limiter.consume("session-a", 1);

    expect(limiter.consume("session-a", 1)).toEqual({
      allowed: false,
      retryAfter: 60,
    });
  });

  it("resets the allowance after window expiry", () => {
    let clock = 1000;

    const limiter = new FixedWindowRateLimiter(() => clock);

    limiter.consume("session-a", 1);

    clock += RATE_WINDOW_MS;

    expect(limiter.consume("session-a", 1).allowed).toBe(true);
  });

  it("maintains independent rate buckets", () => {
    const limiter = new FixedWindowRateLimiter(() => 1000);

    limiter.consume("session-a", 1);

    expect(limiter.consume("session-a", 1).allowed).toBe(false);

    expect(limiter.consume("session-b", 1).allowed).toBe(true);
  });

  it("rejects additional buckets when capacity is exhausted", () => {
    const limiter = new FixedWindowRateLimiter(() => 1000);

    for (let index = 0; index < MAX_RATE_BUCKETS; index += 1) {
      expect(limiter.consume("key-" + index, 1).allowed).toBe(true);
    }

    expect(limiter.consume("overflow", 1).allowed).toBe(false);
  });

  it("releases expired buckets when capacity is exhausted", () => {
    let clock = 1000;

    const limiter = new FixedWindowRateLimiter(() => clock);

    for (let index = 0; index < MAX_RATE_BUCKETS; index += 1) {
      limiter.consume("key-" + index, 1);
    }

    clock += RATE_WINDOW_MS;

    expect(limiter.consume("replacement", 1).allowed).toBe(true);
  });

  it.each([
    "*",
    "null",
    "https://example.com/path",
    "https://example.com/",
    "ftp://example.com",
  ])("rejects unsafe origin configuration %s", (origin) => {
    expect(() =>
      createSecurityMiddleware({
        allowedOrigins: [origin],
      }),
    ).toThrow("Invalid allowed origin configuration");
  });
});

describe("Application security hardening", () => {
  let application: ReturnType<typeof createApplication>;

  let server: Server;

  let baseUrl: string;

  let clock: number;

  beforeEach(async () => {
    clock = Date.now();

    application = createApplication({
      databasePath: ":memory:",

      secureCookies: false,

      allowedOrigins: [TRUSTED_ORIGIN],

      now: () => clock,
    });

    await new Promise<void>((resolve, reject) => {
      server = application.app.listen(0, "127.0.0.1", (error?: Error) => {
        if (error) {
          reject(error);
          return;
        }

        resolve();
      });
    });

    const address = server.address() as AddressInfo;

    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    try {
      await application.stopAcceptingRequests();
    } finally {
      try {
        await new Promise<void>((resolve) => {
          server.close(() => resolve());

          server.closeAllConnections();
        });
      } finally {
        await application.dispose();
      }
    }
  });

  async function request(
    path: string,
    method = "GET",
    body?: unknown,
    headers: Record<string, string> = {},
  ) {
    return fetch(baseUrl + path, {
      method,

      headers: {
        ...(body !== undefined
          ? {
              "Content-Type": "application/json",
            }
          : {}),

        ...headers,
      },

      ...(body !== undefined
        ? {
            body: JSON.stringify(body),
          }
        : {}),

      signal: AbortSignal.timeout(3000),
    });
  }

  async function browser() {
    const response = await request("/api/session", "POST", {});

    expect(response.status).toBe(201);

    const body = await response.json();

    return {
      cookie: response.headers.get("set-cookie")!.split(";")[0]!,

      sessionId: body.sessionId as string,
    };
  }

  async function execute(cookie: string, code = REFUND_CODE) {
    const response = await request(
      "/api/runs",
      "POST",
      { code },
      { Cookie: cookie },
    );

    return {
      response,
      body: await response.json(),
    };
  }

  it("adds security headers to HTTP responses", async () => {
    const response = await request("/health");

    expect(response.headers.get("x-content-type-options")).toBe("nosniff");

    expect(response.headers.get("x-frame-options")).toBe("DENY");

    expect(response.headers.get("referrer-policy")).toBe("no-referrer");

    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("accepts an explicitly trusted browser origin", async () => {
    const response = await request(
      "/api/session",
      "POST",
      {},
      {
        Origin: TRUSTED_ORIGIN,

        "Sec-Fetch-Site": "same-origin",
      },
    );

    expect(response.status).toBe(201);
  });

  it("rejects untrusted browser origins", async () => {
    const response = await request(
      "/api/session",
      "POST",
      {},
      {
        Origin: UNTRUSTED_ORIGIN,
      },
    );

    expect(response.status).toBe(403);

    expect(await response.json()).toMatchObject({
      error: {
        code: "ORIGIN_NOT_ALLOWED",
      },
    });
  });

  it("rejects null origins", async () => {
    const response = await request(
      "/api/session",
      "POST",
      {},
      {
        Origin: "null",
      },
    );

    expect(response.status).toBe(403);
  });

  it("rejects cross-site mutation requests", async () => {
    const owner = await browser();

    const response = await request(
      "/api/runs",
      "POST",
      {
        code: REFUND_CODE,
      },
      {
        Cookie: owner.cookie,

        Origin: TRUSTED_ORIGIN,

        "Sec-Fetch-Site": "cross-site",
      },
    );

    expect(response.status).toBe(403);

    expect(application.services.engine.activeCount).toBe(0);
  });

  it("requires a trusted origin for browser mutations", async () => {
    const owner = await browser();

    const response = await request(
      "/api/runs",
      "POST",
      {
        code: REFUND_CODE,
      },
      {
        Cookie: owner.cookie,

        "Sec-Fetch-Site": "same-origin",
      },
    );

    expect(response.status).toBe(403);

    expect(await response.json()).toMatchObject({
      error: {
        code: "ORIGIN_REQUIRED",
      },
    });
  });

  it("rejects non-JSON mutation requests", async () => {
    const owner = await browser();

    const response = await fetch(baseUrl + "/api/runs", {
      method: "POST",

      headers: {
        Cookie: owner.cookie,

        "Content-Type": "text/plain",
      },

      body: REFUND_CODE,
    });

    expect(response.status).toBe(415);
  });

  it("allows authenticated non-browser clients without Origin", async () => {
    const owner = await browser();

    const { response, body } = await execute(owner.cookie, "return 42;");

    expect(response.status).toBe(201);

    expect(body.status).toBe("COMPLETED");
  });

  it("does not trust forwarded host headers as allowed origins", async () => {
    const response = await request(
      "/api/session",
      "POST",
      {},
      {
        Origin: UNTRUSTED_ORIGIN,

        "X-Forwarded-Host": "untrusted.example.com",
      },
    );

    expect(response.status).toBe(403);
  });

  it("rejects untrusted MCP origins", async () => {
    const response = await request(
      "/mcp",
      "POST",
      {
        jsonrpc: "2.0",
        id: 1,
        method: "ping",
      },
      {
        Origin: UNTRUSTED_ORIGIN,
      },
    );

    expect(response.status).toBe(403);

    expect(await response.json()).toMatchObject({
      jsonrpc: "2.0",

      error: {
        data: {
          code: "ORIGIN_NOT_ALLOWED",
        },
      },
    });
  });

  it("rejects oversized JSON payloads before execution", async () => {
    const owner = await browser();

    const response = await request(
      "/api/runs",
      "POST",
      {
        code: "x".repeat(512 * 1024 + 1),
      },
      {
        Cookie: owner.cookie,
      },
    );

    expect(response.status).toBe(413);

    expect(application.services.engine.activeCount).toBe(0);
  });

  it("rejects compressed JSON request bodies", async () => {
    const owner = await browser();

    const compressed = gzipSync(
      JSON.stringify({
        code: "return 42;",
      }),
    );

    const response = await fetch(baseUrl + "/api/runs", {
      method: "POST",

      headers: {
        Cookie: owner.cookie,

        "Content-Type": "application/json",

        "Content-Encoding": "gzip",
      },

      body: new Uint8Array(compressed),
    });

    expect(response.status).toBe(415);

    expect(application.services.engine.activeCount).toBe(0);
  });

  it("rate limits anonymous session requests", async () => {
    for (let index = 0; index < MAX_ANONYMOUS_REQUESTS; index += 1) {
      const response = await request("/api/session");

      expect(response.status).toBe(401);

      await response.text();
    }

    const excessive = await request("/api/session");

    expect(excessive.status).toBe(429);

    expect(excessive.headers.get("retry-after")).toBeTruthy();
  });

  it("prevents anonymous rate-limit bypass using forwarded IP headers", async () => {
    for (let index = 0; index < MAX_ANONYMOUS_REQUESTS; index += 1) {
      const response = await request("/api/session", "GET", undefined, {
        "X-Forwarded-For": "192.0.2." + index,
      });

      expect(response.status).toBe(401);

      await response.text();
    }

    const excessive = await request("/api/session", "GET", undefined, {
      "X-Forwarded-For": "198.51.100.10",
    });

    expect(excessive.status).toBe(429);
  });

  it("resets anonymous allowance after window expiry", async () => {
    for (let index = 0; index < MAX_ANONYMOUS_REQUESTS; index += 1) {
      const response = await request("/api/session");

      await response.text();
    }

    clock += RATE_WINDOW_MS;

    const response = await request("/api/session");

    expect(response.status).toBe(401);
  });

  it("rate limits authenticated session requests", async () => {
    const owner = await browser();

    for (let index = 0; index < MAX_SESSION_REQUESTS; index += 1) {
      const response = await request("/api/session", "GET", undefined, {
        Cookie: owner.cookie,
      });

      expect(response.status).toBe(200);

      await response.text();
    }

    const excessive = await request("/api/session", "GET", undefined, {
      Cookie: owner.cookie,
    });

    expect(excessive.status).toBe(429);
  });

  it("enforces independent authenticated session allowances", async () => {
    const first = await browser();

    const second = await browser();

    for (let index = 0; index < MAX_SESSION_REQUESTS; index += 1) {
      const response = await request("/api/session", "GET", undefined, {
        Cookie: first.cookie,
      });

      await response.text();
    }

    const firstResponse = await request("/api/session", "GET", undefined, {
      Cookie: first.cookie,
    });

    expect(firstResponse.status).toBe(429);

    const secondResponse = await request("/api/session", "GET", undefined, {
      Cookie: second.cookie,
    });

    expect(secondResponse.status).toBe(200);
  });

  it("limits one operator to two concurrent suspended executions", async () => {
    const owner = await browser();

    const first = await execute(owner.cookie);

    const second = await execute(owner.cookie);

    const third = await execute(owner.cookie);

    expect(first.body.status).toBe("AWAITING_APPROVAL");

    expect(second.body.status).toBe("AWAITING_APPROVAL");

    expect(third.body).toMatchObject({
      status: "FAILED",

      error: {
        code: "RESOURCE_LIMIT_EXCEEDED",
      },
    });

    expect(application.services.engine.activeCount).toBe(2);
  });

  it("releases session capacity after cancellation", async () => {
    const owner = await browser();

    const first = await execute(owner.cookie);

    await execute(owner.cookie);

    const cancelled = await request(
      `/api/runs/${first.body.runId}/cancel`,
      "POST",
      {},
      {
        Cookie: owner.cookie,
      },
    );

    expect(cancelled.status).toBe(200);

    const replacement = await execute(owner.cookie);

    expect(replacement.body.status).toBe("AWAITING_APPROVAL");

    expect(application.services.engine.activeCount).toBe(2);
  });

  it("maintains independent execution capacity for separate sessions", async () => {
    const first = await browser();

    const second = await browser();

    await execute(first.cookie);

    await execute(first.cookie);

    const result = await execute(second.cookie);

    expect(result.body.status).toBe("AWAITING_APPROVAL");

    expect(application.services.engine.activeCount).toBe(3);
  });

  it("reserves session capacity before asynchronous runtime initialization", async () => {
    const owner = await browser();

    const results = await Promise.all(
      Array.from({ length: 3 }, () =>
        application.services.engine.execute(
          {
            sessionId: owner.sessionId,

            code: REFUND_CODE,
          },
          {
            enforceSessionLimit: true,
          },
        ),
      ),
    );

    expect(
      results.filter(
        (result) => result.status === ExecutionStatus.AWAITING_APPROVAL,
      ),
    ).toHaveLength(2);

    expect(
      results.filter(
        (result) =>
          result.error?.code === ExecutionErrorCode.RESOURCE_LIMIT_EXCEEDED,
      ),
    ).toHaveLength(1);
  });

  it("terminates an existing SSE stream when browser authorization expires", async () => {
    const owner = await browser();

    const pending = await execute(owner.cookie);

    const controller = new AbortController();

    try {
      const response = await fetch(
        baseUrl + `/api/runs/${pending.body.runId}/events`,
        {
          headers: {
            Cookie: owner.cookie,

            Accept: "text/event-stream",
          },

          signal: controller.signal,
        },
      );

      expect(response.status).toBe(200);

      expect(application.operator.subscriberCount).toBe(1);

      clock += BROWSER_SESSION_TTL_MS;

      await expect
        .poll(() => application.operator.subscriberCount, {
          interval: 25,

          timeout: 2000,
        })
        .toBe(0);
    } finally {
      controller.abort();
    }
  });
});

describe("Safe HTTP error logging", () => {
  it("never logs raw exceptions or request credentials", async () => {
    const router = express.Router();

    router.get("/failure", () => {
      throw new Error("sensitive-provider-credential");
    });

    const app = createApp({
      operatorRouter: router,
    });

    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    const server = await new Promise<Server>((resolve, reject) => {
      const instance = app.listen(0, "127.0.0.1", (error?: Error) => {
        if (error) {
          reject(error);
          return;
        }

        resolve(instance);
      });
    });

    try {
      const address = server.address() as AddressInfo;

      const response = await fetch(
        `http://127.0.0.1:${address.port}/api/failure`,
        {
          headers: {
            Authorization: "Bearer confidential-token",

            Cookie: "vetobox_session=secret-cookie",
          },
        },
      );

      expect(response.status).toBe(500);

      const body = await response.json();

      expect(body.error.code).toBe("INTERNAL_ERROR");

      const logs = JSON.stringify(log.mock.calls);

      expect(logs).not.toContain("sensitive-provider-credential");

      expect(logs).not.toContain("confidential-token");

      expect(logs).not.toContain("secret-cookie");

      expect(logs).toContain("INTERNAL_ERROR");

      expect(JSON.stringify(body)).not.toContain(
        "sensitive-provider-credential",
      );
    } finally {
      log.mockRestore();

      await new Promise<void>((resolve) => {
        server.close(() => resolve());

        server.closeAllConnections();
      });
    }
  });
});
