import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";

import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { createApplication } from "../../src/application.js";

import { performance } from "node:perf_hooks";

import { EXECUTION_LIMITS } from "../../src/execution/execution-limits.js";

const REFUND_CODE = `
  const marker = "original-mcp-vm";

  const refund = await tools.call(
    "billing.issue_refund",
    {
      chargeId: "CHG-002",
      amountCents: 450000,
      currency: "USD",
      reason: "Duplicate payment"
    }
  );

  return {
    marker,
    refund
  };
`;

describe("Independent MCP HTTP client integration", () => {
  let application: ReturnType<typeof createApplication>;

  let server: Server;

  let baseUrl: string;

  let client: Client;

  let transport: StreamableHTTPClientTransport;

  let cookie: string;

  let accessToken: string;

  let ownerSessionId: string;

  beforeEach(async () => {
    application = createApplication({
      databasePath: ":memory:",
      secureCookies: false,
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

    // Establish an actual browser session.
    const browserResponse = await request("/api/session", "POST", {});

    expect(browserResponse.status).toBe(201);

    cookie = browserResponse.headers.get("set-cookie")!.split(";")[0]!;

    const browser = await browserResponse.json();

    ownerSessionId = browser.sessionId;

    // Generate an actual single-use pairing secret.
    const pairingResponse = await request(
      "/api/session/pairing",
      "POST",
      {},
      {
        Cookie: cookie,
      },
    );

    expect(pairingResponse.status).toBe(201);

    const pairing = await pairingResponse.json();

    // Redeem the secret for an agent credential.
    const redeemResponse = await request("/api/session/redeem", "POST", {
      pairingSecret: pairing.pairingSecret,
    });

    expect(redeemResponse.status).toBe(200);

    const credential = await redeemResponse.json();

    accessToken = credential.accessToken;

    // Use the official SDK client over HTTP.
    client = new Client({
      name: "vetobox-independent-client",
      version: "0.1.0",
    });

    transport = new StreamableHTTPClientTransport(new URL(baseUrl + "/mcp"), {
      requestInit: {
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      },
    });

    await client.connect(transport);
  });

  afterEach(async () => {
    try {
      if (client) {
        try {
          if (transport?.sessionId) {
            await transport.terminateSession();
          }
        } finally {
          await client.close();
        }
      }
    } finally {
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

  async function operatorRequest(path: string, method = "GET", body?: unknown) {
    return request(path, method, body, {
      Cookie: cookie,
    });
  }

  async function execute(code: string, waitMs = 0) {
    return client.callTool(
      {
        name: "execute_guarded_script",

        arguments: {
          code,
          waitMs,
        },
      },

      undefined,

      {
        timeout: 8000,
      },
    );
  }

  async function decide(
    runId: string,
    approvalId: string,
    decision: "APPROVE" | "VETO",
  ) {
    return operatorRequest(
      `/api/runs/${runId}/approvals/${approvalId}`,

      "POST",

      {
        decision,
      },
    );
  }

  async function findPendingRun() {
    let pendingRun:
      | {
          runId: string;
          pendingApproval: {
            id: string;
          };
        }
      | undefined;

    await expect
      .poll(
        async () => {
          const response = await operatorRequest("/api/runs");

          expect(response.status).toBe(200);

          const history = await response.json();

          const pending = history.runs.find(
            (run: { status: string }) => run.status === "AWAITING_APPROVAL",
          );

          if (!pending) {
            return false;
          }

          const detail = await operatorRequest(`/api/runs/${pending.runId}`);

          expect(detail.status).toBe(200);

          const body = await detail.json();

          if (body.status !== "AWAITING_APPROVAL" || !body.pendingApproval) {
            return false;
          }

          pendingRun = body;

          return true;
        },
        {
          interval: 25,
          timeout: 2000,
        },
      )
      .toBe(true);

    return pendingRun!;
  }

  it("initializes a real SDK client and negotiates MCP capabilities", async () => {
    expect(client.getServerVersion()).toEqual({
      name: "vetobox",
      version: "0.1.0",
    });

    expect(client.getServerCapabilities()?.tools).toBeDefined();

    expect(transport.sessionId).toBeTruthy();

    expect(application.gateway.sessionCount).toBe(1);

    await expect(client.ping()).resolves.toEqual({});
  });

  it("lists exactly three public tools through the remote MCP server", async () => {
    const result = await client.listTools();

    expect(result.tools.map((tool) => tool.name).sort()).toEqual([
      "discover_tools",
      "execute_guarded_script",
      "get_execution_status",
    ]);

    for (const tool of result.tools) {
      expect(tool.inputSchema.type).toBe("object");

      expect(tool.description).toBeTruthy();
    }
  });

  it("discovers actual enterprise connector schemas over HTTP", async () => {
    const result = await client.callTool({
      name: "discover_tools",

      arguments: {
        query: "Find and refund duplicate payments",
        limit: 5,
      },
    });

    expect(result.isError).toBe(false);

    expect(result.structuredContent).toMatchObject({
      tools: expect.arrayContaining([
        expect.objectContaining({
          id: "billing.issue_refund",

          argumentSchema: expect.any(Object),

          resultSchema: expect.any(Object),
        }),
      ]),
    });
  });

  it("executes safe JavaScript and returns the actual result", async () => {
    const result = await execute(`
      const numbers = [2, 4, 6, 8];

      return {
        count: numbers.length,
        total: numbers.reduce(
          (sum, number) => sum + number,
          0
        )
      };
    `);

    expect(result.isError).toBe(false);

    expect(result.structuredContent).toMatchObject({
      status: "COMPLETED",

      terminal: true,

      resultAvailable: true,

      result: {
        count: 4,
        total: 20,
      },
    });

    const structuredContent = result.structuredContent as
      Record<string, unknown> | undefined;

    expect(structuredContent?.runId).toEqual(expect.any(String));

    const runId = String(structuredContent?.runId);

    const detail = await operatorRequest(`/api/runs/${runId}`);

    expect(detail.status).toBe(200);

    expect(await detail.json()).toMatchObject({
      status: "COMPLETED",
      terminal: true,
    });
  });

  it("executes a discovered read connector through the governed sandbox", async () => {
    const discovery = await client.callTool({
      name: "discover_tools",

      arguments: {
        query: "Read invoice details",
        limit: 10,
      },
    });

    expect(discovery.structuredContent).toMatchObject({
      tools: expect.arrayContaining([
        expect.objectContaining({
          id: "billing.read_invoice",
        }),
      ]),
    });

    const result = await execute(`
      return await tools.call(
        "billing.read_invoice",
        {
          invoiceId: "INV-001"
        }
      );
    `);

    expect(result.isError).toBe(false);

    expect(result.structuredContent).toMatchObject({
      status: "COMPLETED",

      resultAvailable: true,

      result: expect.anything(),
    });
  });

  it("returns a pending run reference and resumes the original VM after human approval", async () => {
    const result = await execute(REFUND_CODE);

    expect(result.isError).toBe(false);

    expect(result.structuredContent).toMatchObject({
      status: "AWAITING_APPROVAL",

      terminal: false,

      result: null,

      followUpRequired: true,
    });

    const structuredContent = result.structuredContent as
      Record<string, unknown> | undefined;

    expect(structuredContent?.runId).toEqual(expect.any(String));

    const runId = String(structuredContent?.runId);

    const detail = await operatorRequest(`/api/runs/${runId}`);

    const pending = await detail.json();

    expect(pending.status).toBe("AWAITING_APPROVAL");

    // The agent must not approve its own request.
    const unauthorized = await request(
      `/api/runs/${runId}/approvals/${pending.pendingApproval.id}`,

      "POST",

      {
        decision: "APPROVE",
      },

      {
        Authorization: `Bearer ${accessToken}`,
      },
    );

    expect(unauthorized.status).toBe(401);

    const approved = await decide(
      runId,

      pending.pendingApproval.id,

      "APPROVE",
    );

    expect(approved.status).toBe(200);

    expect(await approved.json()).toMatchObject({
      runId,

      status: "COMPLETED",

      terminal: true,

      result: {
        marker: "original-mcp-vm",
      },
    });

    const auditResponse = await operatorRequest(`/api/runs/${runId}/audit`);

    const audit = await auditResponse.json();

    expect(audit.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          eventType: "mutation.committed",

          payload: expect.objectContaining({
            toolId: "billing.issue_refund",
            refundCents: 450000,
          }),
        }),
      ]),
    );
  });

  it("observes human approval during a bounded MCP request", async () => {
    const executing = execute(REFUND_CODE, 5000);

    const pending = await findPendingRun();

    const approved = await decide(
      pending.runId,

      pending.pendingApproval.id,

      "APPROVE",
    );

    expect(approved.status).toBe(200);

    expect(await approved.json()).toMatchObject({
      status: "COMPLETED",

      result: {
        marker: "original-mcp-vm",
      },
    });

    // This is the original, still-running MCP
    // request rather than a second execution.
    const result = await executing;

    expect(result.isError).toBe(false);

    expect(result.structuredContent).toMatchObject({
      runId: pending.runId,

      status: "COMPLETED",

      terminal: true,

      resultAvailable: true,
      result: { marker: "original-mcp-vm" },
      resultMetadata: expect.any(Object),
    });
  });

  it("observes human veto during a bounded MCP request", async () => {
    const executing = execute(REFUND_CODE, 5000);

    const pending = await findPendingRun();

    const vetoed = await decide(
      pending.runId,

      pending.pendingApproval.id,

      "VETO",
    );

    expect(vetoed.status).toBe(200);

    expect(await vetoed.json()).toMatchObject({
      status: "VETOED",

      terminal: true,
    });

    const result = await executing;

    expect(result.isError).toBe(true);

    expect(result.structuredContent).toMatchObject({
      runId: pending.runId,

      status: "VETOED",

      terminal: true,

      error: {
        code: "HUMAN_VETO",
      },
    });

    const auditResponse = await operatorRequest(
      `/api/runs/${pending.runId}/audit`,
    );

    const audit = await auditResponse.json();

    expect(
      audit.events.some(
        (event: { eventType: string }) =>
          event.eventType === "mutation.committed",
      ),
    ).toBe(false);
  });

  it("binds MCP executions to the paired operator session", async () => {
    const result = await execute("return 42;");

    const structuredContent = result.structuredContent as
      Record<string, unknown> | undefined;

    expect(structuredContent?.runId).toEqual(expect.any(String));

    const runId = String(structuredContent?.runId);

    const response = await operatorRequest("/api/runs");

    const history = await response.json();

    expect(history.runs).toEqual([
      expect.objectContaining({
        runId,
        status: "COMPLETED",
      }),
    ]);

    expect(
      application.services.repository.getExecution(ownerSessionId, runId)
        ?.status,
    ).toBe("COMPLETED");
  });

  function expectNoRefund(): void {
    const charge = application.database.connection
      .prepare(
        `
        SELECT refunded_cents
        FROM demo_charges
        WHERE session_id = ?
          AND organization_id = 'ORG-001'
          AND id = 'CHG-002'
      `,
      )
      .get(ownerSessionId);

    expect(charge?.refunded_cents).toBe(0);
  }

  function expectNoMutation(runId: string): void {
    const events = application.services.repository.listEvents(
      ownerSessionId,
      runId,
      0,
      200,
    );

    expect(
      events.some((event) => event.eventType === "mutation.committed"),
    ).toBe(false);

    expectNoRefund();
  }

  async function expectCancelled(runId: string) {
    await expect
      .poll(
        () =>
          application.services.repository.getExecution(ownerSessionId, runId)
            ?.status,
        {
          interval: 20,
          timeout: 2000,
        },
      )
      .toBe("CANCELLED");

    expect(application.services.engine.activeCount).toBe(0);

    expectNoMutation(runId);

    expect(
      application.services.repository.listApprovals(ownerSessionId, runId),
    ).toEqual([
      expect.objectContaining({
        status: "CANCELLED",
      }),
    ]);
  }

  it.each([
    {
      name: "discover_tools",
      args: {
        query: " ",
      },
    },
    {
      name: "discover_tools",
      args: {
        query: "invoice",
        limit: 11,
      },
    },
    {
      name: "execute_guarded_script",
      args: {
        code: " ",
      },
    },
    {
      name: "execute_guarded_script",
      args: {
        code: "return 1;",
        sessionId: "forged-owner",
      },
    },
  ])(
    "rejects malformed $name arguments without creating an execution",
    async ({ name, args }) => {
      const result = await client.callTool({
        name,
        arguments: args,
      });

      expect(result.isError).toBe(true);

      const history = await operatorRequest("/api/runs");

      expect(await history.json()).toMatchObject({
        runs: [],
      });

      expect(application.services.engine.activeCount).toBe(0);
    },
  );

  it("returns a safe JSON-RPC parse error for malformed HTTP JSON", async () => {
    const response = await fetch(baseUrl + "/mcp", {
      method: "POST",

      headers: {
        Authorization: `Bearer ${accessToken}`,

        "Mcp-Session-Id": transport.sessionId!,

        Accept: "application/json, text/event-stream",

        "Content-Type": "application/json",
      },

      body: '{"confidential-input":',

      signal: AbortSignal.timeout(3000),
    });

    expect(response.status).toBe(400);

    const result = await response.json();

    expect(result).toMatchObject({
      jsonrpc: "2.0",
      id: null,

      error: {
        code: -32700,

        data: {
          code: "INVALID_JSON",
        },
      },
    });

    expect(JSON.stringify(result)).not.toContain("confidential-input");
  });

  it("rejects cross-session inspection, streaming, approval and cancellation", async () => {
    await execute(REFUND_CODE);

    const pending = await findPendingRun();

    const stranger = await request("/api/session", "POST", {});

    expect(stranger.status).toBe(201);

    const strangerCookie = stranger.headers.get("set-cookie")!.split(";")[0]!;

    const headers = {
      Cookie: strangerCookie,
    };

    const path = `/api/runs/${pending.runId}`;

    for (const endpoint of [
      path,
      path + "/events",
      path + "/approvals",
      path + "/audit",
    ]) {
      const response = await request(endpoint, "GET", undefined, headers);

      expect(response.status).toBe(404);

      await response.text();
    }

    const approval = await request(
      path + `/approvals/${pending.pendingApproval.id}`,
      "POST",
      { decision: "APPROVE" },
      headers,
    );

    expect(approval.status).toBe(404);

    const cancellation = await request(path + "/cancel", "POST", {}, headers);

    expect(cancellation.status).toBe(404);

    expect(application.services.engine.suspendedCount).toBe(1);

    expectNoMutation(pending.runId);
  });

  it("cancels a suspended execution through the official MCP cancellation signal", async () => {
    const controller = new AbortController();

    const executing = client.callTool(
      {
        name: "execute_guarded_script",

        arguments: {
          code: REFUND_CODE,
          waitMs: 5000,
        },
      },
      undefined,
      {
        timeout: 8000,
        signal: controller.signal,
      },
    );

    // Attach rejection handling immediately.
    const outcome = executing.then(
      () => "resolved",
      () => "cancelled",
    );

    const pending = await findPendingRun();

    controller.abort();

    expect(await outcome).toBe("cancelled");

    await expectCancelled(pending.runId);
  });

  it("cancels a bounded approval wait after abrupt HTTP disconnection", async () => {
    const controller = new AbortController();

    const disconnected = fetch(baseUrl + "/mcp", {
      method: "POST",

      headers: {
        Authorization: `Bearer ${accessToken}`,

        "Mcp-Session-Id": transport.sessionId!,

        Accept: "application/json, text/event-stream",

        "Content-Type": "application/json",
      },

      body: JSON.stringify({
        jsonrpc: "2.0",

        id: 999,

        method: "tools/call",

        params: {
          name: "execute_guarded_script",

          arguments: {
            code: REFUND_CODE,

            waitMs: 5000,
          },
        },
      }),

      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
    }).then(
      () => "resolved",
      () => "disconnected",
    );

    try {
      const pending = await findPendingRun();

      // No MCP cancellation notification is sent.
      // Only the HTTP request is aborted.
      controller.abort();

      expect(await disconnected).toBe("disconnected");

      await expectCancelled(pending.runId);
    } finally {
      controller.abort();

      await disconnected;
    }
  });

  it("preserves a returned pending reference after MCP transport termination", async () => {
    const result = await execute(REFUND_CODE);

    expect(result.structuredContent).toMatchObject({
      status: "AWAITING_APPROVAL",
      terminal: false,
      followUpRequired: true,
    });

    const pending = await findPendingRun();

    await transport.terminateSession();

    expect(application.gateway.sessionCount).toBe(0);

    expect(application.services.engine.suspendedCount).toBe(1);

    expectNoMutation(pending.runId);

    const approved = await decide(
      pending.runId,
      pending.pendingApproval.id,
      "APPROVE",
    );

    expect(approved.status).toBe(200);

    expect(await approved.json()).toMatchObject({
      status: "COMPLETED",

      result: {
        marker: "original-mcp-vm",
      },
    });
  });

  it("allows the owner to cancel a returned pending reference", async () => {
    await execute(REFUND_CODE);

    const pending = await findPendingRun();

    const response = await operatorRequest(
      `/api/runs/${pending.runId}/cancel`,
      "POST",
      {},
    );

    expect(response.status).toBe(200);

    expect(await response.json()).toMatchObject({
      status: "CANCELLED",
      terminal: true,

      error: {
        code: "EXECUTION_CANCELLED",
      },
    });

    await expectCancelled(pending.runId);

    const lateApproval = await decide(
      pending.runId,
      pending.pendingApproval.id,
      "APPROVE",
    );

    expect(lateApproval.status).toBe(409);
  });

  it("rejects approval after the human approval deadline", async () => {
    await execute(REFUND_CODE);

    const pending = await findPendingRun();

    const originalNow = performance.now.bind(performance);

    const clock = vi
      .spyOn(performance, "now")
      .mockImplementation(
        () => originalNow() + EXECUTION_LIMITS.approvalTimeoutMs + 1000,
      );

    try {
      const lateApproval = await decide(
        pending.runId,

        pending.pendingApproval.id,

        "APPROVE",
      );

      expect(lateApproval.status).toBe(409);

      const detail = await operatorRequest(`/api/runs/${pending.runId}`);

      expect(await detail.json()).toMatchObject({
        status: "TIMED_OUT",

        terminal: true,

        error: {
          code: "APPROVAL_EXPIRED",
        },
      });

      const approvals = await operatorRequest(
        `/api/runs/${pending.runId}/approvals`,
      );

      expect(await approvals.json()).toMatchObject({
        approvals: [
          {
            id: pending.pendingApproval.id,

            status: "EXPIRED",
          },
        ],
      });

      expectNoMutation(pending.runId);

      expect(application.services.engine.activeCount).toBe(0);
    } finally {
      clock.mockRestore();
    }
  });

  it("terminates the protocol session using the official client transport", async () => {
    expect(application.gateway.sessionCount).toBe(1);

    await transport.terminateSession();

    await expect.poll(() => application.gateway.sessionCount).toBe(0);
  });
});
