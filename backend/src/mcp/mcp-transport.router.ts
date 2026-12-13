import { randomUUID } from "node:crypto";

import { mcpRequestContext } from "./mcp-request-context.js";

import { Router, type Request, type Response } from "express";

import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { createVetoBoxMcpServer } from "./mcp-server.js";

export const MAX_MCP_SESSIONS = 64;

export const MCP_SESSION_IDLE_TIMEOUT_MS = 30 * 60 * 1000;

export const MCP_SESSION_SWEEP_INTERVAL_MS = 60 * 1000;

export const MAX_MCP_REQUESTS_PER_TRANSPORT = 8;

export const MCP_GET_STREAM_TIMEOUT_MS = 60_000;

interface McpSession {
  readonly id: string;

  readonly principal: string;
  readonly clientName: string;

  readonly server: McpServer;

  readonly transport: StreamableHTTPServerTransport;

  lastActivityAt: number;

  activeRequests: number;
}

export interface McpTransportRouterOptions {
  readonly createServer?: (principal: string) => McpServer;

  readonly authenticate?: (request: Request) => string | null;

  readonly isPrincipalValid?: (principal: string) => boolean;

  readonly maxSessions?: number;

  readonly idleTimeoutMs?: number;

  readonly now?: () => number;

  readonly getStreamTimeoutMs?: number;

  readonly resourceMetadataUrl?: string;
  readonly onInitialized?: (principal: string, clientName: string) => void;
  readonly onActivity?: (principal: string) => void;
}

function sendProtocolError(
  response: Response,
  status: number,
  code: number,
  message: string,
): void {
  if (response.headersSent) {
    if (!response.writableEnded) {
      response.destroy();
    }

    return;
  }

  response.status(status).json({
    jsonrpc: "2.0",
    error: {
      code,
      message,
    },
    id: null,
  });
}

function validatePositiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error("Invalid MCP configuration: " + name);
  }

  return value;
}

export function createMcpTransportRouter(
  options: McpTransportRouterOptions = {},
) {
  const router = Router();

  const createServer = options.createServer ?? (() => createVetoBoxMcpServer());

  const authenticate = options.authenticate;

  const isPrincipalValid = options.isPrincipalValid ?? (() => true);

  const maxSessions = validatePositiveInteger(
    options.maxSessions ?? MAX_MCP_SESSIONS,
    "maxSessions",
  );

  const idleTimeoutMs = validatePositiveInteger(
    options.idleTimeoutMs ?? MCP_SESSION_IDLE_TIMEOUT_MS,
    "idleTimeoutMs",
  );

  const getStreamTimeoutMs = validatePositiveInteger(
    options.getStreamTimeoutMs ?? MCP_GET_STREAM_TIMEOUT_MS,
    "getStreamTimeoutMs",
  );

  const now = options.now ?? Date.now;

  const sessions = new Map<string, McpSession>();

  let disposed = false;

  async function closeSession(session: McpSession): Promise<void> {
    sessions.delete(session.id);

    await session.server.close();
  }

  async function sweepExpiredSessions(): Promise<number> {
    let expired = 0;

    for (const session of [...sessions.values()]) {
      if (!sessions.has(session.id)) {
        continue;
      }

      if (
        !isPrincipalValid(session.principal) ||
        (session.activeRequests === 0 &&
          now() - session.lastActivityAt >= idleTimeoutMs)
      ) {
        expired += 1;

        await closeSession(session);
      }
    }

    return expired;
  }

  const sweepTimer = setInterval(() => {
    void sweepExpiredSessions().catch(() => {
      console.error("MCP session cleanup failed");
    });
  }, MCP_SESSION_SWEEP_INTERVAL_MS);

  sweepTimer.unref();

  async function handleExistingSession(
    session: McpSession,
    request: Request,
    response: Response,
  ): Promise<void> {
    if (
      session.activeRequests >= MAX_MCP_REQUESTS_PER_TRANSPORT &&
      request.method !== "DELETE"
    ) {
      response.set("Retry-After", "1");

      sendProtocolError(
        response,
        429,
        -32000,
        "MCP concurrent request limit exceeded",
      );

      return;
    }

    if (response.destroyed) {
      return;
    }

    session.lastActivityAt = now();

    session.activeRequests += 1;

    const requestController = new AbortController();

    let released = false;

    let streamTimer: ReturnType<typeof setTimeout> | undefined;

    function release(): void {
      if (released) {
        return;
      }

      released = true;

      if (!response.writableFinished) {
        requestController.abort();
      }

      if (streamTimer !== undefined) {
        clearTimeout(streamTimer);

        streamTimer = undefined;
      }

      session.activeRequests -= 1;

      session.lastActivityAt = now();

      response.off("finish", release);
      response.off("close", release);
    }

    response.once("finish", release);
    response.once("close", release);

    if (request.method === "GET") {
      streamTimer = setTimeout(() => {
        try {
          session.transport.closeStandaloneSSEStream();
        } catch {
          // Transport closure errors must not
          // expose internal exception details.
        } finally {
          if (!response.destroyed && !response.writableEnded) {
            response.destroy();
          }

          release();
        }
      }, getStreamTimeoutMs);

      streamTimer.unref();
    }

    try {
      await mcpRequestContext.run(
        requestController.signal,

        () =>
          session.transport.handleRequest(
            request,
            response,
            request.method === "POST" ? request.body : undefined,
          ),
      );
    } catch {
      release();

      sendProtocolError(response, 500, -32603, "MCP request failed");
    }
  }

  async function initializeSession(
    principal: string,
    request: Request,
    response: Response,
  ): Promise<void> {
    if (sessions.size >= maxSessions) {
      sendProtocolError(response, 503, -32000, "MCP session capacity exceeded");

      return;
    }

    const server = createServer(principal);

    const id = randomUUID();

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => id,

      enableJsonResponse: true,
    });

    const session: McpSession = {
      id,
      principal,
      clientName: isInitializeRequest(request.body)
        ? request.body.params.clientInfo.name
        : "MCP client",
      server,
      transport,

      lastActivityAt: now(),

      activeRequests: 0,
    };

    sessions.set(id, session);

    try {
      await server.connect(transport);

      if (disposed || !sessions.has(id) || !isPrincipalValid(principal)) {
        await closeSession(session);

        sendProtocolError(response, 503, -32000, "MCP service unavailable");

        return;
      }

      const previousOnClose = transport.onclose;

      transport.onclose = () => {
        sessions.delete(id);

        previousOnClose?.();
      };

      await handleExistingSession(session, request, response);

      if (transport.sessionId !== id || response.statusCode >= 400) {
        await closeSession(session);
      }
    } catch {
      try {
        await closeSession(session);
      } catch {
        console.error("MCP initialization cleanup failed");
      }

      sendProtocolError(response, 500, -32603, "MCP initialization failed");
    }
  }

  router.all("/", async (request: Request, response: Response) => {
    response.set("Cache-Control", "no-store");

    if (disposed) {
      sendProtocolError(response, 503, -32000, "MCP service unavailable");

      return;
    }

    // The unauthenticated default is retained
    // only for isolated transport tests.
    // Application composition always supplies
    // a real authentication resolver.
    const principal = authenticate
      ? authenticate(request)
      : "internal-transport";

    if (!principal || !isPrincipalValid(principal)) {
      response.set(
        "WWW-Authenticate",

        options.resourceMetadataUrl
          ? `Bearer resource_metadata="${options.resourceMetadataUrl}"`
          : "Bearer",
      );

      sendProtocolError(response, 401, -32000, "MCP authentication required");

      return;
    }

    if (
      request.method !== "POST" &&
      request.method !== "GET" &&
      request.method !== "DELETE"
    ) {
      response.set("Allow", "POST, GET, DELETE");

      sendProtocolError(response, 405, -32600, "Unsupported MCP HTTP method");

      return;
    }

    const sessionId = request.get("Mcp-Session-Id");

    if (sessionId !== undefined) {
      const session = sessions.get(sessionId);

      if (
        !session ||
        session.principal !== principal ||
        session.transport.sessionId !== sessionId
      ) {
        sendProtocolError(response, 404, -32000, "MCP session not found");

        return;
      }

      if (
        session.activeRequests === 0 &&
        now() - session.lastActivityAt >= idleTimeoutMs
      ) {
        await closeSession(session);

        sendProtocolError(response, 404, -32000, "MCP session not found");

        return;
      }

      options.onActivity?.(principal);
      await handleExistingSession(session, request, response);
      if (
        request.method === "POST" &&
        request.body?.method === "notifications/initialized" &&
        response.statusCode === 202 &&
        sessions.has(sessionId) &&
        isPrincipalValid(principal)
      ) {
        options.onInitialized?.(principal, session.clientName);
      }
      return;
    }

    if (request.method !== "POST" || !isInitializeRequest(request.body)) {
      sendProtocolError(response, 400, -32600, "MCP initialization required");

      return;
    }

    await initializeSession(principal, request, response);
  });

  return {
    router,

    get sessionCount(): number {
      return sessions.size;
    },

    sweepExpiredSessions,

    async closePrincipal(principal: string): Promise<void> {
      const results = await Promise.allSettled(
        [...sessions.values()]
          .filter((session) => session.principal === principal)
          .map(closeSession),
      );
      if (results.some((result) => result.status === "rejected")) {
        throw new Error("MCP connection shutdown failed");
      }
    },

    async dispose(): Promise<void> {
      if (disposed) {
        return;
      }

      disposed = true;

      clearInterval(sweepTimer);

      const results = await Promise.allSettled(
        [...sessions.values()].map(closeSession),
      );

      sessions.clear();

      if (results.some((result) => result.status === "rejected")) {
        throw new Error("MCP session shutdown failed");
      }
    },
  };
}
