import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

import { createApp } from "../../src/app.js";

import { createOperatorRouter } from "../../src/api/operator.router.js";

import { SqliteDatabase } from "../../src/persistence/sqlite-database.js";

import { createPersistentExecutionEngine } from "../../src/persistence/persistent-execution-engine.js";

import { MockToolRegistry } from "../../src/tools/mock-tool-registry.js";

import { getCanonicalToolIds } from "../../src/tools/tool-catalog.js";

const SESSION = "operator-session";
const OTHER_SESSION = "another-operator";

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

describe("Operator REST API", () => {
  let database: SqliteDatabase;

  let services: ReturnType<typeof createPersistentExecutionEngine>;

  let operator: ReturnType<typeof createOperatorRouter>;

  let server: Server;

  let baseUrl: string;

  let allowedToolIds: ReadonlySet<string>;

  beforeEach(async () => {
    database = new SqliteDatabase({
      path: ":memory:",
    });

    services = createPersistentExecutionEngine(database);

    allowedToolIds = getCanonicalToolIds(new MockToolRegistry());

    operator = createOperatorRouter({
      engine: services.engine,
      repository: services.repository,

      // Test-only authentication resolver.
      resolveScope: (request) => {
        const sessionId = request.get("x-test-session");

        if (sessionId !== SESSION && sessionId !== OTHER_SESSION) {
          return null;
        }

        return {
          sessionId,
          allowedToolIds,
        };
      },
    });

    const app = createApp({
      operatorRouter: operator.router,
    });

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

    baseUrl = `http://127.0.0.1:${address.port}/api`;
  });

  afterEach(async () => {
    operator.dispose();

    try {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());

        server.closeAllConnections();
      });
    } finally {
      try {
        services.dispose();
      } finally {
        database.close();
      }
    }
  });

  async function request(
    path: string,
    method = "GET",
    body?: unknown,
    sessionId: string | null = SESSION,
  ) {
    const headers: Record<string, string> = {};

    if (sessionId !== null) {
      headers["x-test-session"] = sessionId;
    }

    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    return fetch(baseUrl + path, {
      method,
      headers,

      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),

      signal: AbortSignal.timeout(3000),
    });
  }

  async function execute(code = REFUND_CODE, sessionId = SESSION) {
    const response = await request("/runs", "POST", { code }, sessionId);

    const body = await response.json();

    return {
      response,
      body,
    };
  }

  async function decide(
    runId: string,
    approvalId: string,
    decision: "APPROVE" | "VETO",
    sessionId = SESSION,
  ) {
    return request(
      `/runs/${runId}/approvals/${approvalId}`,
      "POST",
      { decision },
      sessionId,
    );
  }

  function refundedCents() {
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
      .get(SESSION)?.refunded_cents;
  }

  it("rejects unauthenticated operator requests", async () => {
    const response = await request("/runs", "GET", undefined, null);

    expect(response.status).toBe(401);

    expect(await response.json()).toMatchObject({
      error: {
        code: "UNAUTHORIZED",
        requestId: expect.any(String),
      },
    });
  });

  it("executes a script through the persistent engine", async () => {
    const { response, body } = await execute("return { answer: 42 };");

    expect(response.status).toBe(201);

    expect(body).toMatchObject({
      status: "COMPLETED",
      terminal: true,
      resultAvailable: true,
      result: {
        answer: 42,
      },
    });

    expect(services.repository.getExecution(SESSION, body.runId)?.status).toBe(
      "COMPLETED",
    );
  });

  it("returns HTTP 202 for pending approval", async () => {
    const { response, body } = await execute();

    expect(response.status).toBe(202);

    expect(body).toMatchObject({
      status: "AWAITING_APPROVAL",
      terminal: false,

      pendingApproval: {
        toolId: "billing.issue_refund",

        arguments: {
          chargeId: "CHG-002",
          amountCents: 450000,
        },

        impact: {
          refundCents: 450000,
        },
      },
    });

    expect(refundedCents()).toBe(0);
  });

  it("rejects blank scripts", async () => {
    const { response } = await execute(" ");

    expect(response.status).toBe(400);
  });

  it("rejects oversized scripts", async () => {
    const { response } = await execute("a".repeat(65537));

    expect(response.status).toBe(400);
  });

  it("rejects caller-supplied session ownership", async () => {
    const response = await request("/runs", "POST", {
      code: "return 1;",
      sessionId: OTHER_SESSION,
    });

    expect(response.status).toBe(400);
  });

  it("lists only executions owned by the operator", async () => {
    const first = await execute("return 1;", SESSION);

    await execute("return 2;", OTHER_SESSION);

    const response = await request("/runs");

    expect(await response.json()).toMatchObject({
      runs: [
        {
          runId: first.body.runId,
        },
      ],
    });
  });

  it("supports bounded run pagination", async () => {
    await execute("return 1;");
    await execute("return 2;");

    const first = await request("/runs?limit=1");

    const firstBody = await first.json();

    expect(firstBody.runs).toHaveLength(1);
    expect(firstBody.hasMore).toBe(true);

    const second = await request("/runs?limit=1&offset=1");

    const secondBody = await second.json();

    expect(secondBody.runs).toHaveLength(1);

    expect(secondBody.runs[0].runId).not.toBe(firstBody.runs[0].runId);

    expect(secondBody.hasMore).toBe(false);
  });

  it("lists active work independently of history and removes terminal work", async () => {
    const pending = await execute();
    await execute("return 1;");
    await execute("return 2;", OTHER_SESSION);
    const other = await execute(REFUND_CODE, OTHER_SESSION);
    const response = await request("/runs/active");
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.pendingApprovalCount).toBe(1);
    expect(body.runs).toHaveLength(1);
    expect(body.runs[0]).toMatchObject({
      runId: pending.body.runId,
      source: "operator_or_legacy",
      connectionId: null,
      status: "AWAITING_APPROVAL",
      pendingApproval: { id: pending.body.pendingApproval.id },
    });
    expect(body.runs[0].latestEventId).toBeGreaterThan(0);
    expect(
      (
        await (
          await request("/runs/active", "GET", undefined, OTHER_SESSION)
        ).json()
      ).runs,
    ).toMatchObject([{ runId: other.body.runId }]);
    expect(
      (
        await decide(
          pending.body.runId,
          pending.body.pendingApproval.id,
          "VETO",
        )
      ).status,
    ).toBe(200);
    expect(await (await request("/runs/active")).json()).toEqual({
      runs: [],
      pendingApprovalCount: 0,
    });
  });

  it("protects the active execution endpoint and rejects unexpected query parameters", async () => {
    expect((await request("/runs/active", "GET", undefined, null)).status).toBe(
      401,
    );
    expect((await request("/runs/active?limit=0")).status).toBe(400);
    expect(
      (await request("/runs/active?sessionId=another-operator")).status,
    ).toBe(400);
  });

  it("returns the current pending execution", async () => {
    const { body } = await execute();

    const response = await request(`/runs/${body.runId}`);

    expect(await response.json()).toMatchObject({
      runId: body.runId,
      status: "AWAITING_APPROVAL",

      pendingApproval: {
        id: body.pendingApproval.id,
      },
    });
  });

  it("does not retain raw completed execution results", async () => {
    const { body } = await execute(`
      return {
        secret: "confidential-result"
      };
    `);

    const response = await request(`/runs/${body.runId}`);

    const saved = await response.json();

    expect(saved).toMatchObject({
      status: "COMPLETED",
      result: null,
      resultAvailable: false,

      resultMetadata: {
        type: "object",
        fieldCount: 1,
      },
    });

    expect(JSON.stringify(saved)).not.toContain("confidential-result");
  });

  it("does not expose another operator's execution", async () => {
    const { body } = await execute();

    const response = await request(
      `/runs/${body.runId}`,
      "GET",
      undefined,
      OTHER_SESSION,
    );

    expect(response.status).toBe(404);

    expect(await response.json()).toMatchObject({
      error: {
        code: "EXECUTION_NOT_FOUND",
      },
    });
  });

  it("returns 404 for nonexistent executions", async () => {
    const response = await request("/runs/nonexistent");

    expect(response.status).toBe(404);
  });

  it("returns live approval details to the owner", async () => {
    const { body } = await execute();

    const response = await request(`/runs/${body.runId}/approvals`);

    expect(await response.json()).toMatchObject({
      approvals: [
        {
          id: body.pendingApproval.id,
          status: "PENDING",

          arguments: {
            chargeId: "CHG-002",
            amountCents: 450000,
          },
        },
      ],
    });
  });

  it("approves the original suspended execution", async () => {
    const { body } = await execute();

    const response = await decide(
      body.runId,
      body.pendingApproval.id,
      "APPROVE",
    );

    expect(response.status).toBe(200);

    expect(await response.json()).toMatchObject({
      status: "COMPLETED",
      terminal: true,
      pendingApproval: null,
    });

    expect(refundedCents()).toBe(450000);

    expect(services.engine.activeCount).toBe(0);
  });

  it("vetoes the pending operation without mutation", async () => {
    const { body } = await execute();

    const response = await decide(body.runId, body.pendingApproval.id, "VETO");

    expect(await response.json()).toMatchObject({
      status: "VETOED",
      terminal: true,

      error: {
        code: "HUMAN_VETO",
      },
    });

    expect(refundedCents()).toBe(0);
  });

  it("returns authoritative event revisions across approval and history responses", async () => {
    const { body: pending } = await execute();

    expect(pending.status).toBe("AWAITING_APPROVAL");

    expect(pending.latestEventId).toBeGreaterThan(0);

    const detailResponse = await request(`/runs/${pending.runId}`);

    const detail = await detailResponse.json();

    expect(detail.latestEventId).toBe(pending.latestEventId);

    const approvalResponse = await decide(
      pending.runId,
      pending.pendingApproval.id,
      "APPROVE",
    );

    expect(approvalResponse.status).toBe(200);

    const completed = await approvalResponse.json();

    expect(completed.status).toBe("COMPLETED");

    expect(completed.latestEventId).toBeGreaterThan(pending.latestEventId);

    const persistedResponse = await request(`/runs/${pending.runId}`);

    const persisted = await persistedResponse.json();

    expect(persisted.latestEventId).toBe(completed.latestEventId);

    const historyResponse = await request("/runs");

    const history = await historyResponse.json();

    expect(history.runs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          runId: pending.runId,
          latestEventId: completed.latestEventId,
          status: "COMPLETED",
        }),
      ]),
    );

    const events = services.repository.listEvents(
      SESSION,
      pending.runId,
      0,
      200,
    );

    expect(events.at(-1)?.eventId).toBe(completed.latestEventId);

    expect(refundedCents()).toBe(450000);
  });

  it("rejects duplicate approval decisions", async () => {
    const { body } = await execute();

    await decide(body.runId, body.pendingApproval.id, "APPROVE");

    const duplicate = await decide(
      body.runId,
      body.pendingApproval.id,
      "APPROVE",
    );

    expect(duplicate.status).toBe(409);

    expect(refundedCents()).toBe(450000);
  });

  it("rejects approvals submitted by another operator", async () => {
    const { body } = await execute();

    const response = await decide(
      body.runId,
      body.pendingApproval.id,
      "APPROVE",
      OTHER_SESSION,
    );

    expect(response.status).toBe(404);

    expect(refundedCents()).toBe(0);
  });

  it("rejects mismatched approval identifiers", async () => {
    const { body } = await execute();

    const response = await decide(body.runId, "wrong-approval", "APPROVE");

    expect(response.status).toBe(409);

    expect(refundedCents()).toBe(0);
  });

  it("rejects approval requests with modified arguments", async () => {
    const { body } = await execute();

    const response = await request(
      `/runs/${body.runId}/approvals/${body.pendingApproval.id}`,
      "POST",
      {
        decision: "APPROVE",

        arguments: {
          amountCents: 1,
        },
      },
    );

    expect(response.status).toBe(400);

    expect(refundedCents()).toBe(0);
  });

  it("rejects approval when the pending tool is no longer authorized", async () => {
    const { body } = await execute();

    allowedToolIds = new Set(["billing.read_invoice"]);

    const response = await decide(
      body.runId,
      body.pendingApproval.id,
      "APPROVE",
    );

    expect(response.status).toBe(403);

    expect(await response.json()).toMatchObject({
      error: {
        code: "TOOL_NOT_AUTHORIZED",
      },
    });

    expect(refundedCents()).toBe(0);
  });

  it("does not expose raw historical approval arguments", async () => {
    const { body } = await execute();

    await decide(body.runId, body.pendingApproval.id, "VETO");

    const response = await request(`/runs/${body.runId}/approvals`);

    const history = await response.json();

    expect(history.approvals[0]).toMatchObject({
      status: "VETOED",
    });

    expect(history.approvals[0].arguments).toBeUndefined();

    expect(JSON.stringify(history)).not.toContain("Confidential refund reason");
  });

  it("cancels a suspended execution", async () => {
    const { body } = await execute();

    const response = await request(`/runs/${body.runId}/cancel`, "POST", {});

    expect(response.status).toBe(200);

    expect(await response.json()).toMatchObject({
      status: "CANCELLED",
      terminal: true,
    });

    expect(refundedCents()).toBe(0);
    expect(services.engine.activeCount).toBe(0);
  });

  it("prevents cross-session cancellation", async () => {
    const { body } = await execute();

    const response = await request(
      `/runs/${body.runId}/cancel`,
      "POST",
      {},
      OTHER_SESSION,
    );

    expect(response.status).toBe(404);

    expect(services.engine.suspendedCount).toBe(1);
  });

  it("rejects cancellation of a terminal execution", async () => {
    const { body } = await execute("return 1;");

    const response = await request(`/runs/${body.runId}/cancel`, "POST", {});

    expect(response.status).toBe(409);
  });

  it("returns ordered and redacted audit history", async () => {
    const { body } = await execute();

    await decide(body.runId, body.pendingApproval.id, "APPROVE");

    const response = await request(`/runs/${body.runId}/audit`);

    const history = await response.json();

    expect(
      history.events.map((event: { eventId: number }) => event.eventId),
    ).toEqual(
      history.events.map((_event: unknown, index: number) => index + 1),
    );

    expect(history.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          eventType: "mutation.committed",
        }),
      ]),
    );

    expect(JSON.stringify(history)).not.toContain("Confidential refund reason");
  });

  it("supports cursor-based audit pagination", async () => {
    const { body } = await execute();

    const response = await request(
      `/runs/${body.runId}/audit?afterEventId=2&limit=2`,
    );

    const history = await response.json();

    expect(
      history.events.map((event: { eventId: number }) => event.eventId),
    ).toEqual([3, 4]);

    expect(history.nextCursor).toBe(4);
  });

  it("prevents cross-session audit access", async () => {
    const { body } = await execute();

    const response = await request(
      `/runs/${body.runId}/audit`,
      "GET",
      undefined,
      OTHER_SESSION,
    );

    expect(response.status).toBe(404);
  });

  it("mounts the existing SSE router", async () => {
    const { body } = await execute("return 1;");

    const response = await request(`/runs/${body.runId}/events`);

    expect(response.status).toBe(200);

    expect(response.headers.get("content-type")).toContain("text/event-stream");

    const text = await response.text();

    expect(text).toContain("event: execution.snapshot");

    expect(text).toContain("id: 3");
  });

  it("prevents cross-session SSE subscriptions", async () => {
    const { body } = await execute();

    const response = await request(
      `/runs/${body.runId}/events`,
      "GET",
      undefined,
      OTHER_SESSION,
    );

    expect(response.status).toBe(404);

    expect(await response.json()).toMatchObject({
      error: {
        code: "EXECUTION_NOT_FOUND",
      },
    });

    expect(operator.subscriberCount).toBe(0);
  });

  it("returns the canonical authorized catalog", async () => {
    const response = await request("/catalog");

    const catalog = await response.json();

    expect(catalog.returnedCount).toBe(12);

    expect(catalog.tools).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "billing.issue_refund",
          argumentSchema: expect.any(Object),
          resultSchema: expect.any(Object),
        }),
      ]),
    );
  });

  it("filters the catalog using operator authorization", async () => {
    allowedToolIds = new Set(["billing.read_invoice", "billing.get_invoice"]);

    const response = await request("/catalog");

    expect(await response.json()).toMatchObject({
      returnedCount: 1,

      tools: [
        {
          id: "billing.read_invoice",
        },
      ],
    });
  });

  it("enforces the operator tool allowlist during execution", async () => {
    allowedToolIds = new Set(["billing.read_invoice"]);

    const { body } = await execute();

    expect(body).toMatchObject({
      status: "DENIED",

      error: {
        code: "POLICY_DENIED",
      },
    });

    expect(refundedCents()).toBe(0);
  });

  it("returns the actual governance policy thresholds", async () => {
    const response = await request("/policies");

    expect(await response.json()).toMatchObject({
      thresholds: {
        refundCents: 50000,
        updatedRecords: 3,
        notificationRecipients: 10,
      },

      rules: {
        deletions: "ALWAYS_REQUIRE_APPROVAL",
        cumulativeImpact: true,
      },
    });
  });

  it.each([
    "/runs?limit=0",
    "/runs?limit=101",
    "/runs?offset=-1",
    "/runs?offset=1.5",
  ])("rejects invalid pagination: %s", async (path) => {
    const response = await request(path);

    expect(response.status).toBe(400);
  });

  it("rejects an invalid audit cursor", async () => {
    const { body } = await execute();

    const response = await request(`/runs/${body.runId}/audit?afterEventId=-1`);

    expect(response.status).toBe(400);
  });

  it("rejects requests after operator router disposal", async () => {
    operator.dispose();

    const response = await request("/runs");

    expect(response.status).toBe(503);
  });
});
