import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";

import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { SqliteDatabase } from "../../src/persistence/sqlite-database.js";

import { createPersistentExecutionEngine } from "../../src/persistence/persistent-execution-engine.js";

import { createVetoBoxMcpServer } from "../../src/mcp/mcp-server.js";

import {
  createMcpServiceHandlers,
  type McpExecutionScope,
} from "../../src/mcp/mcp-service-handlers.js";

import { MockToolRegistry } from "../../src/tools/mock-tool-registry.js";

import { getCanonicalToolIds } from "../../src/tools/tool-catalog.js";

import type { McpToolHandlers } from "../../src/mcp/mcp-tools.js";

const SESSION = "authorized-mcp-session";

const OTHER_SESSION = "another-mcp-session";

const REFUND_CODE = `
  return await tools.call(
    "billing.issue_refund",
    {
      chargeId: "CHG-002",
      amountCents: 450000,
      currency: "USD",
      reason: "Confidential refund reason"
    }
  );
`;

const READ_CODE = `
  return await tools.call(
    "billing.read_invoice",
    {
      invoiceId: "INV-001"
    }
  );
`;

describe("MCP service integration", () => {
  let database: SqliteDatabase;

  let services: ReturnType<typeof createPersistentExecutionEngine>;

  let handlers: McpToolHandlers;

  let scope: McpExecutionScope | null;

  beforeEach(() => {
    database = new SqliteDatabase({
      path: ":memory:",
    });

    services = createPersistentExecutionEngine(database);

    scope = {
      sessionId: SESSION,

      allowedToolIds: getCanonicalToolIds(new MockToolRegistry()),
    };

    handlers = createMcpServiceHandlers({
      engine: services.engine,

      repository: services.repository,

      resolveScope: () => scope,
    });
  });

  afterEach(() => {
    try {
      services.dispose();
    } finally {
      database.close();
    }
  });

  async function execute(code: string, waitMs = 0, signal?: AbortSignal) {
    return handlers.executeGuardedScript(
      {
        code,
        waitMs,
      },
      signal,
    );
  }

  function refundedCents(sessionId = SESSION) {
    return database.connection
      .prepare(
        `
      SELECT refunded_cents
      FROM demo_charges
      WHERE session_id = ?
        AND organization_id = 'ORG-001'
        AND id = 'CHG-002'
    `,
      )
      .get(sessionId)?.refunded_cents;
  }

  async function findPendingRun() {
    await expect
      .poll(
        () =>
          database.connection
            .prepare(
              `
          SELECT COUNT(*) AS count
          FROM executions
          WHERE
            session_id = ?
            AND status = 'AWAITING_APPROVAL'
        `,
            )
            .get(SESSION)?.count,

        {
          interval: 10,

          timeout: 1000,
        },
      )
      .toBe(1);

    const run = database.connection
      .prepare(
        `
      SELECT id
      FROM executions
      WHERE
        session_id = ?
        AND status = 'AWAITING_APPROVAL'
    `,
      )
      .get(SESSION);

    const snapshot = services.engine.getSuspended(String(run?.id), SESSION);

    expect(snapshot).not.toBeNull();

    return snapshot!;
  }

  it("discovers real connector definitions and schemas", async () => {
    const result = await handlers.discoverTools({
      query: "refund duplicate payment",
      limit: 5,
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

  it("filters discovery using the trusted allowlist", async () => {
    scope = {
      sessionId: SESSION,

      allowedToolIds: new Set(["billing.read_invoice"]),
    };

    const result = await handlers.discoverTools({
      query: "invoice",
      limit: 10,
    });

    expect(result.structuredContent).toMatchObject({
      returnedCount: 1,

      tools: [
        expect.objectContaining({
          id: "billing.read_invoice",
        }),
      ],
    });
  });

  it("excludes legacy compatibility connectors", async () => {
    scope = {
      sessionId: SESSION,

      allowedToolIds: new Set(["billing.get_invoice"]),
    };

    const result = await handlers.discoverTools({
      query: "invoice",
      limit: 10,
    });

    expect(result.structuredContent).toMatchObject({
      returnedCount: 0,
      tools: [],
    });
  });

  it("rejects discovery without an authorized scope", async () => {
    scope = null;

    const result = await handlers.discoverTools({
      query: "invoice",
      limit: 5,
    });

    expect(result.isError).toBe(true);

    expect(result.structuredContent).toMatchObject({
      error: {
        code: "UNAUTHORIZED",
      },
    });
  });

  it("rejects execution without an authorized scope", async () => {
    scope = null;

    const result = await execute("return 1;");

    expect(result.isError).toBe(true);

    expect(
      database.connection
        .prepare(
          `
        SELECT COUNT(*) AS count
        FROM executions
      `,
        )
        .get()?.count,
    ).toBe(0);
  });

  it("executes JavaScript through the actual persistent engine", async () => {
    const result = await execute(`
      return {
        answer: 42
      };
    `);

    expect(result.isError).toBe(false);

    expect(result.structuredContent).toMatchObject({
      status: "COMPLETED",

      terminal: true,

      resultAvailable: true,

      result: {
        answer: 42,
      },
    });

    const runId = String(result.structuredContent?.runId);

    expect(services.repository.getExecution(SESSION, runId)?.status).toBe(
      "COMPLETED",
    );
  });

  it("executes an authorized read connector", async () => {
    const result = await execute(READ_CODE);

    expect(result.structuredContent).toMatchObject({
      status: "COMPLETED",

      terminal: true,

      resultAvailable: true,
    });
  });

  it("blocks known tool identifiers outside the trusted allowlist", async () => {
    scope = {
      sessionId: SESSION,

      allowedToolIds: new Set(["billing.read_invoice"]),
    };

    const result = await execute(REFUND_CODE);

    expect(result.isError).toBe(true);

    expect(result.structuredContent).toMatchObject({
      status: "DENIED",

      terminal: true,

      error: {
        code: "POLICY_DENIED",
      },
    });

    expect(refundedCents()).toBe(0);
  });

  it("blocks legacy connector execution through the public gateway", async () => {
    scope = {
      sessionId: SESSION,

      allowedToolIds: new Set(["billing.get_invoice"]),
    };

    const result = await execute(`
      return await tools.call(
        "billing.get_invoice",
        { invoiceId: "INV-001" }
      );
    `);

    expect(result.structuredContent).toMatchObject({
      status: "DENIED",
    });
  });

  it("returns a pending run reference without executing the mutation", async () => {
    const result = await execute(REFUND_CODE);

    expect(result.isError).toBe(false);

    expect(result.structuredContent).toMatchObject({
      status: "AWAITING_APPROVAL",

      terminal: false,

      result: null,

      resultAvailable: false,

      followUpRequired: true,

      pendingApproval: {
        toolId: "billing.issue_refund",

        refundCents: 450000,
      },
    });

    expect(refundedCents()).toBe(0);

    expect(services.engine.suspendedCount).toBe(1);

    expect(JSON.stringify(result)).not.toContain("Confidential refund reason");
  });

  it("retains the original VM for operator approval", async () => {
    const result = await execute(REFUND_CODE);

    const runId = String(result.structuredContent?.runId);

    const pending = services.engine.getSuspended(runId, SESSION);

    const approved = services.engine.approve(
      runId,
      SESSION,
      pending!.pendingApproval!.id,
    );

    expect(approved?.status).toBe("COMPLETED");

    expect(refundedCents()).toBe(450000);

    expect(services.engine.activeCount).toBe(0);
  });

  it("prevents another session from approving the pending run", async () => {
    const result = await execute(REFUND_CODE);

    const runId = String(result.structuredContent?.runId);

    const pending = services.engine.getSuspended(runId, SESSION);

    expect(
      services.engine.approve(
        runId,
        OTHER_SESSION,
        pending!.pendingApproval!.id,
      ),
    ).toBeNull();

    expect(refundedCents()).toBe(0);
  });

  it("returns a pending reference after the bounded approval wait", async () => {
    const result = await execute(REFUND_CODE, 50);

    expect(result.structuredContent).toMatchObject({
      status: "AWAITING_APPROVAL",

      terminal: false,
    });

    expect(services.engine.suspendedCount).toBe(1);

    expect(refundedCents()).toBe(0);
  });

  it("observes an operator approval during the bounded wait", async () => {
    const executing = execute(REFUND_CODE, 1000);

    const pending = await findPendingRun();

    services.engine.approve(pending.id, SESSION, pending.pendingApproval!.id);

    const result = await executing;

    expect(result.structuredContent).toMatchObject({
      status: "COMPLETED",

      terminal: true,

      resultAvailable: false,

      resultMetadata: expect.any(Object),
    });

    expect(refundedCents()).toBe(450000);
  });

  it("observes a veto during the bounded wait", async () => {
    const executing = execute(REFUND_CODE, 1000);

    const pending = await findPendingRun();

    services.engine.veto(pending.id, SESSION, pending.pendingApproval!.id);

    const result = await executing;

    expect(result.isError).toBe(true);

    expect(result.structuredContent).toMatchObject({
      status: "VETOED",

      terminal: true,
    });

    expect(refundedCents()).toBe(0);
  });

  it("cancels a suspended run when the MCP request is aborted", async () => {
    const controller = new AbortController();

    const executing = execute(REFUND_CODE, 1000, controller.signal);

    const pending = await findPendingRun();

    controller.abort();

    const result = await executing;

    expect(result.structuredContent).toMatchObject({
      status: "CANCELLED",

      terminal: true,
    });

    expect(services.repository.getExecution(SESSION, pending.id)?.status).toBe(
      "CANCELLED",
    );

    expect(refundedCents()).toBe(0);

    expect(services.engine.activeCount).toBe(0);
  });

  it("rejects a pre-cancelled execution request without allocating a run", async () => {
    const controller = new AbortController();

    controller.abort();

    const result = await execute("return 42;", 0, controller.signal);

    expect(result.structuredContent).toMatchObject({
      status: "CANCELLED",
    });

    expect(
      database.connection
        .prepare(
          `
        SELECT COUNT(*) AS count
        FROM executions
      `,
        )
        .get()?.count,
    ).toBe(0);
  });

  it("handles cancellation during asynchronous runtime initialization", async () => {
    const controller = new AbortController();

    const executing = services.engine.execute(
      {
        sessionId: SESSION,
        code: REFUND_CODE,
      },
      {
        signal: controller.signal,
      },
    );

    controller.abort();

    const result = await executing;

    expect(result.status).toBe("CANCELLED");

    expect(refundedCents()).toBe(0);

    expect(services.engine.activeCount).toBe(0);
  });

  it("maintains independent fixture state for different trusted sessions", async () => {
    await execute(`
      return await tools.call(
        "billing.issue_refund",
        {
          chargeId: "CHG-002",
          amountCents: 10000,
          currency: "USD",
          reason: "Partial refund"
        }
      );
    `);

    scope = {
      sessionId: OTHER_SESSION,

      allowedToolIds: getCanonicalToolIds(new MockToolRegistry()),
    };

    await execute(READ_CODE);

    expect(refundedCents(SESSION)).toBe(10000);

    expect(refundedCents(OTHER_SESSION)).toBe(0);
  });

  it("connects the actual services through the official MCP protocol", async () => {
    const server = createVetoBoxMcpServer(handlers);

    const client = new Client({
      name: "vetobox-service-test",

      version: "0.1.0",
    });

    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();

    try {
      await server.connect(serverTransport);

      await client.connect(clientTransport);

      const discovery = await client.callTool({
        name: "discover_tools",

        arguments: {
          query: "invoice",
        },
      });

      expect(discovery.isError).toBe(false);

      expect(discovery.structuredContent).toMatchObject({
        tools: expect.any(Array),
      });

      const execution = await client.callTool({
        name: "execute_guarded_script",

        arguments: {
          code: "return 42;",
        },
      });

      expect(execution.structuredContent).toMatchObject({
        status: "COMPLETED",

        result: 42,
      });
    } finally {
      try {
        await client.close();
      } finally {
        await server.close();
      }
    }
  });
});
