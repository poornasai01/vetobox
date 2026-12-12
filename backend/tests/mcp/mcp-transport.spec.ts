import { afterEach, beforeEach, describe, expect, it } from "vitest";

import express from "express";

import type { Server } from "node:http";

import type { AddressInfo } from "node:net";

import {
  createMcpTransportRouter,
  MAX_MCP_REQUESTS_PER_TRANSPORT,
} from "../../src/mcp/mcp-transport.router.js";

import {
  MCP_SERVER_NAME,
  MCP_SERVER_VERSION,
  createVetoBoxMcpServer,
} from "../../src/mcp/mcp-server.js";

import { unavailableToolHandlers } from "../../src/mcp/mcp-tools.js";

const PROTOCOL_VERSION = "2025-03-26";

const INITIALIZE_REQUEST = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: {
      name: "vetobox-transport-test",
      version: "0.1.0",
    },
  },
};

describe("MCP Streamable HTTP transport", () => {
  let server: Server;

  let endpoint: string;

  let gateway: ReturnType<typeof createMcpTransportRouter>;

  let clock: number;

  let holdGate: Promise<void>;

  let releaseHold: () => void;

  let heldRequests: number;

  beforeEach(async () => {
    clock = 1000;

    heldRequests = 0;

    holdGate = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });

    gateway = createMcpTransportRouter({
      maxSessions: 2,

      idleTimeoutMs: 1000,

      getStreamTimeoutMs: 100,

      now: () => clock,

      createServer: () =>
        createVetoBoxMcpServer({
          ...unavailableToolHandlers,

          async discoverTools(input) {
            if (input.query === "hold") {
              heldRequests += 1;

              await holdGate;
            }

            return {
              content: [
                {
                  type: "text",
                  text: "Discovery completed",
                },
              ],
            };
          },
        }),
    });

    const app = express();

    app.use(
      express.json({
        limit: "1mb",
      }),
    );

    app.use("/mcp", gateway.router);

    await new Promise<void>((resolve, reject) => {
      server = app.listen(0, "127.0.0.1", (error?: Error) => {
        if (error) {
          reject(error);
          return;
        }

        resolve();
      });
    });

    const address = server.address() as AddressInfo;

    endpoint = `http://127.0.0.1:${address.port}/mcp`;
  });

  afterEach(async () => {
    releaseHold();
    try {
      await gateway.dispose();
    } finally {
      server.closeAllConnections();

      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  });

  async function post(body: unknown, sessionId?: string) {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",

      Accept: "application/json, text/event-stream",

      "MCP-Protocol-Version": PROTOCOL_VERSION,
    };

    if (sessionId !== undefined) {
      headers["Mcp-Session-Id"] = sessionId;
    }

    return fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(3000),
    });
  }

  async function initialize() {
    const response = await post(INITIALIZE_REQUEST);

    expect(response.status).toBe(200);

    const sessionId = response.headers.get("Mcp-Session-Id");

    expect(sessionId).toBeTruthy();

    const body = await response.json();

    return {
      sessionId: sessionId!,
      body,
    };
  }

  async function notifyInitialized(sessionId: string) {
    const response = await post(
      {
        jsonrpc: "2.0",
        method: "notifications/initialized",
      },
      sessionId,
    );

    expect(response.status).toBe(202);
  }

  async function ping(sessionId?: string) {
    return post(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "ping",
      },
      sessionId,
    );
  }

  async function terminate(sessionId: string) {
    return fetch(endpoint, {
      method: "DELETE",

      headers: {
        "Mcp-Session-Id": sessionId,

        "MCP-Protocol-Version": PROTOCOL_VERSION,

        Accept: "application/json, text/event-stream",
      },

      signal: AbortSignal.timeout(3000),
    });
  }

  it("initializes a genuine MCP protocol session", async () => {
    const { body, sessionId } = await initialize();

    expect(body).toMatchObject({
      jsonrpc: "2.0",

      id: 1,

      result: {
        protocolVersion: PROTOCOL_VERSION,

        serverInfo: {
          name: MCP_SERVER_NAME,
          version: MCP_SERVER_VERSION,
        },
      },
    });

    expect(sessionId).toMatch(/^[0-9a-f-]{36}$/i);

    expect(gateway.sessionCount).toBe(1);
  });

  it("generates independent transport session identifiers", async () => {
    const first = await initialize();

    const second = await initialize();

    expect(first.sessionId).not.toBe(second.sessionId);

    expect(gateway.sessionCount).toBe(2);
  });

  it("accepts the initialized notification", async () => {
    const { sessionId } = await initialize();

    await notifyInitialized(sessionId);

    expect(gateway.sessionCount).toBe(1);
  });

  it("handles protocol ping on an initialized session", async () => {
    const { sessionId } = await initialize();

    await notifyInitialized(sessionId);

    const response = await ping(sessionId);

    expect(response.status).toBe(200);

    expect(await response.json()).toMatchObject({
      jsonrpc: "2.0",

      id: 2,

      result: {},
    });
  });

  it("rejects non-initialization requests without a session", async () => {
    const response = await ping();

    expect(response.status).toBe(400);

    expect(await response.json()).toMatchObject({
      jsonrpc: "2.0",

      error: {
        code: -32600,
      },
    });

    expect(gateway.sessionCount).toBe(0);
  });

  it("rejects unknown session identifiers", async () => {
    const response = await ping("nonexistent-session");

    expect(response.status).toBe(404);

    expect(gateway.sessionCount).toBe(0);
  });

  it("rejects GET requests without a session", async () => {
    const response = await fetch(endpoint, {
      headers: {
        Accept: "text/event-stream",
      },
    });

    expect(response.status).toBe(400);
  });

  it("rejects DELETE requests without a session", async () => {
    const response = await fetch(endpoint, {
      method: "DELETE",
    });

    expect(response.status).toBe(400);
  });

  it("supports the MCP standalone GET stream", async () => {
    const { sessionId } = await initialize();

    await notifyInitialized(sessionId);

    const controller = new AbortController();

    try {
      const response = await fetch(endpoint, {
        headers: {
          Accept: "text/event-stream",

          "Mcp-Session-Id": sessionId,

          "MCP-Protocol-Version": PROTOCOL_VERSION,
        },

        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(3000)]),
      });

      expect(response.status).toBe(200);

      expect(response.headers.get("content-type")).toContain(
        "text/event-stream",
      );
    } finally {
      controller.abort();
    }
  });

  it("terminates an MCP session through DELETE", async () => {
    const { sessionId } = await initialize();

    const response = await terminate(sessionId);

    expect(response.ok).toBe(true);

    await expect.poll(() => gateway.sessionCount).toBe(0);

    expect((await ping(sessionId)).status).toBe(404);
  });

  it("does not terminate unrelated MCP sessions", async () => {
    const first = await initialize();

    const second = await initialize();

    await notifyInitialized(second.sessionId);

    await terminate(first.sessionId);

    expect(gateway.sessionCount).toBe(1);

    expect((await ping(second.sessionId)).status).toBe(200);
  });

  it("enforces the configured session capacity", async () => {
    await initialize();

    await initialize();

    const excessive = await post(INITIALIZE_REQUEST);

    expect(excessive.status).toBe(503);

    expect(gateway.sessionCount).toBe(2);
  });

  it("releases capacity after session termination", async () => {
    const first = await initialize();

    await initialize();

    await terminate(first.sessionId);

    const replacement = await initialize();

    expect(replacement.sessionId).not.toBe(first.sessionId);

    expect(gateway.sessionCount).toBe(2);
  });

  it("rejects unsupported HTTP methods", async () => {
    const response = await fetch(endpoint, {
      method: "PUT",
    });

    expect(response.status).toBe(405);

    expect(response.headers.get("allow")).toBe("POST, GET, DELETE");
  });

  it("expires idle sessions during cleanup", async () => {
    const { sessionId } = await initialize();

    clock += 1001;

    expect(await gateway.sweepExpiredSessions()).toBe(1);

    expect(gateway.sessionCount).toBe(0);

    expect((await ping(sessionId)).status).toBe(404);
  });

  it("refreshes idle lifetime when a session is used", async () => {
    const { sessionId } = await initialize();

    clock += 500;

    await notifyInitialized(sessionId);

    clock += 500;

    expect(await gateway.sweepExpiredSessions()).toBe(0);

    clock += 501;

    expect(await gateway.sweepExpiredSessions()).toBe(1);
  });

  it("rejects an expired session even before periodic cleanup", async () => {
    const { sessionId } = await initialize();

    clock += 1001;

    expect((await ping(sessionId)).status).toBe(404);

    expect(gateway.sessionCount).toBe(0);
  });

  it("closes all sessions on gateway disposal", async () => {
    await initialize();

    await initialize();

    await gateway.dispose();

    expect(gateway.sessionCount).toBe(0);

    expect((await post(INITIALIZE_REQUEST)).status).toBe(503);

    await expect(gateway.dispose()).resolves.toBeUndefined();
  });

  it("does not allocate sessions for malformed initialization requests", async () => {
    const response = await post({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
    });

    expect(response.status).toBe(400);

    expect(gateway.sessionCount).toBe(0);
  });

  it("enforces concurrent request capacity and releases completed request slots", async () => {
    const { sessionId } = await initialize();

    await notifyInitialized(sessionId);

    const requests = Array.from(
      {
        length: MAX_MCP_REQUESTS_PER_TRANSPORT,
      },
      (_, index) =>
        post(
          {
            jsonrpc: "2.0",

            id: 100 + index,

            method: "tools/call",

            params: {
              name: "discover_tools",

              arguments: {
                query: "hold",
              },
            },
          },
          sessionId,
        ),
    );

    const completed = Promise.all(requests);

    // Prevent unhandled rejection if setup fails.
    void completed.catch(() => {});

    try {
      await expect
        .poll(() => heldRequests, {
          interval: 10,
          timeout: 1000,
        })
        .toBe(MAX_MCP_REQUESTS_PER_TRANSPORT);

      const excessive = await ping(sessionId);

      expect(excessive.status).toBe(429);

      expect(excessive.headers.get("retry-after")).toBe("1");
    } finally {
      releaseHold();
    }

    const responses = await completed;

    for (const response of responses) {
      expect(response.status).toBe(200);

      expect(await response.json()).toMatchObject({
        result: {
          content: [
            {
              type: "text",
              text: "Discovery completed",
            },
          ],
        },
      });
    }

    expect((await ping(sessionId)).status).toBe(200);
  });

  it("bounds GET stream lifetime without terminating the protocol session", async () => {
    const { sessionId } = await initialize();

    await notifyInitialized(sessionId);

    const signal = AbortSignal.timeout(3000);

    const response = await fetch(endpoint, {
      headers: {
        Accept: "text/event-stream",

        "Mcp-Session-Id": sessionId,

        "MCP-Protocol-Version": PROTOCOL_VERSION,
      },

      signal,
    });

    expect(response.status).toBe(200);

    // Depending on transport shutdown semantics,
    // the stream may end or its socket may close.
    await response.text().catch(() => undefined);

    // The server must close the stream before
    // the client's independent timeout expires.
    expect(signal.aborted).toBe(false);

    expect(gateway.sessionCount).toBe(1);

    expect((await ping(sessionId)).status).toBe(200);
  });

  it("rejects invalid session configuration", () => {
    expect(() =>
      createMcpTransportRouter({
        maxSessions: 0,
      }),
    ).toThrow("Invalid MCP configuration");
  });
});
