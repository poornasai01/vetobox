import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { Server } from "node:http";

import type { AddressInfo } from "node:net";

import { createApplication } from "../../src/application.js";

import {
  AGENT_SESSION_TTL_MS,
  BROWSER_SESSION_TTL_MS,
  PAIRING_TTL_MS,
  MAX_CONNECTIONS_PER_GUEST,
} from "../../src/auth/session-store.js";

const PROTOCOL_VERSION = "2025-03-26";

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

describe("Authenticated browser and MCP pairing", () => {
  let application: ReturnType<typeof createApplication>;

  let server: Server;

  let baseUrl: string;

  let clock: number;

  beforeEach(async () => {
    clock = Date.now();

    application = createApplication({
      databasePath: ":memory:",

      secureCookies: false,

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

    const setCookie = response.headers.get("set-cookie")!;

    expect(setCookie).toBeTruthy();

    const body = await response.json();

    return {
      cookie: setCookie.split(";")[0]!,

      setCookie,

      sessionId: body.sessionId as string,

      body,
    };
  }

  async function pairing(cookie: string) {
    const response = await request(
      "/api/session/pairing",
      "POST",
      {},
      { Cookie: cookie },
    );

    expect(response.status).toBe(201);

    return response.json();
  }

  async function redeem(pairingSecret: string) {
    return request("/api/session/redeem", "POST", { pairingSecret });
  }

  async function agent(cookie: string) {
    const created = await pairing(cookie);

    const response = await redeem(created.pairingSecret);

    expect(response.status).toBe(200);

    const body = await response.json();

    return body.accessToken as string;
  }

  async function mcp(
    body: unknown,
    accessToken?: string,
    transportSessionId?: string,
  ) {
    return request("/mcp", "POST", body, {
      Accept: "application/json, text/event-stream",

      "MCP-Protocol-Version": PROTOCOL_VERSION,

      ...(accessToken
        ? {
            Authorization: `Bearer ${accessToken}`,
          }
        : {}),

      ...(transportSessionId
        ? {
            "Mcp-Session-Id": transportSessionId,
          }
        : {}),
    });
  }

  const initializeRequest = {
    jsonrpc: "2.0",

    id: 1,

    method: "initialize",

    params: {
      protocolVersion: PROTOCOL_VERSION,

      capabilities: {},

      clientInfo: {
        name: "authenticated-mcp-test",

        version: "0.1.0",
      },
    },
  };

  async function initialize(accessToken: string) {
    const response = await mcp(initializeRequest, accessToken);

    expect(response.status).toBe(200);

    const sessionId = response.headers.get("Mcp-Session-Id")!;

    expect(sessionId).toBeTruthy();

    const initialized = await mcp(
      {
        jsonrpc: "2.0",

        method: "notifications/initialized",
      },
      accessToken,
      sessionId,
    );

    expect(initialized.status).toBe(202);

    return sessionId;
  }

  async function callTool(
    accessToken: string,
    transportSessionId: string,
    name: string,
    args: Record<string, unknown>,
  ) {
    const response = await mcp(
      {
        jsonrpc: "2.0",

        id: 2,

        method: "tools/call",

        params: {
          name,
          arguments: args,
        },
      },
      accessToken,
      transportSessionId,
    );

    expect(response.status).toBe(200);

    return response.json();
  }

  async function connections(cookie: string) {
    const response = await request(
      "/api/session/connections",
      "GET",
      undefined,
      { Cookie: cookie },
    );
    expect(response.status).toBe(200);
    return (await response.json()).connections;
  }

  function revoke(cookie: string, connectionId: string) {
    return request(
      `/api/session/connections/${connectionId}`,
      "DELETE",
      {},
      { Cookie: cookie },
    );
  }

  it("lists separate grants and only marks a confirmed initialization", async () => {
    const owner = await browser();
    const stranger = await browser();
    const a = await agent(owner.cookie);
    await agent(owner.cookie);
    const before = await connections(owner.cookie);
    expect(before).toHaveLength(2);
    expect(before[0].connectionId).not.toBe(before[1].connectionId);
    expect(before[0]).toMatchObject({
      status: "authorized",
      initializedAt: null,
      lastSeenAt: null,
    });
    expect(await connections(stranger.cookie)).toEqual([]);
    expect(JSON.stringify(before)).not.toContain(a);
    expect(Object.keys(before[0]).sort()).toEqual(
      [
        "authenticationMethod",
        "clientName",
        "connectionId",
        "createdAt",
        "expiresAt",
        "identityVerification",
        "initializedAt",
        "lastSeenAt",
        "status",
      ].sort(),
    );
    const transportId = await initialize(a);
    const after = await connections(owner.cookie);
    expect(after[0]).toMatchObject({
      connectionId: before[0].connectionId,
      status: "initialized",
      clientName: "authenticated-mcp-test",
      identityVerification: "self_reported",
    });
    expect(after[1].status).toBe("authorized");
    expect(after[0].initializedAt).toBe(new Date(clock).toISOString());
    clock += 1000;
    await callTool(a, transportId, "discover_tools", { query: "billing" });
    expect((await connections(owner.cookie))[0].lastSeenAt).toBe(
      new Date(clock).toISOString(),
    );
  });

  it("revokes only the owned grant and closes its transports", async () => {
    const owner = await browser();
    const stranger = await browser();
    const a = await agent(owner.cookie);
    const b = await agent(owner.cookie);
    const aTransport = await initialize(a);
    const aSecondTransport = await initialize(a);
    const bTransport = await initialize(b);
    expect(application.gateway.sessionCount).toBe(3);
    const [first, second] = await connections(owner.cookie);
    expect((await revoke(stranger.cookie, first.connectionId)).status).toBe(
      404,
    );
    expect(
      (
        await request("/api/session/connections", "GET", undefined, {
          Authorization: `Bearer ${a}`,
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await request(
          `/api/session/connections/${first.connectionId}`,
          "DELETE",
          {},
          { Authorization: `Bearer ${a}` },
        )
      ).status,
    ).toBe(401);
    expect((await revoke(owner.cookie, first.connectionId)).status).toBe(204);
    expect(application.gateway.sessionCount).toBe(1);
    expect((await revoke(owner.cookie, first.connectionId)).status).toBe(404);
    expect(
      (await mcp({ jsonrpc: "2.0", id: 3, method: "ping" }, a, aTransport))
        .status,
    ).toBe(401);
    expect(
      (
        await mcp(
          { jsonrpc: "2.0", id: 4, method: "ping" },
          a,
          aSecondTransport,
        )
      ).status,
    ).toBe(401);
    expect(
      (await mcp({ jsonrpc: "2.0", id: 3, method: "ping" }, b, bTransport))
        .status,
    ).toBe(200);
    expect(
      (await connections(owner.cookie)).map(
        (item: { connectionId: string }) => item.connectionId,
      ),
    ).toEqual([second.connectionId]);
  });

  it("retrieves results only for the originating grant without executing again", async () => {
    const owner = await browser();
    const stranger = await browser();
    const a = await agent(owner.cookie);
    const b = await agent(owner.cookie);
    const c = await agent(stranger.cookie);
    const at = await initialize(a);
    const bt = await initialize(b);
    const ct = await initialize(c);
    const result = (
      await callTool(a, at, "execute_guarded_script", { code: REFUND_CODE })
    ).result.structuredContent;
    const runId = result.runId;
    const read = async (token: string, transport: string) =>
      (await callTool(token, transport, "get_execution_status", { runId }))
        .result.structuredContent;
    expect(await read(a, at)).toMatchObject({
      status: "AWAITING_APPROVAL",
      resultAvailable: false,
    });
    expect(await read(b, bt)).toMatchObject({
      error: { code: "EXECUTION_NOT_FOUND" },
    });
    expect(await read(c, ct)).toMatchObject({
      error: { code: "EXECUTION_NOT_FOUND" },
    });
    const approved = await request(
      `/api/runs/${runId}/approvals/${result.pendingApproval.id}`,
      "POST",
      { decision: "APPROVE" },
      { Cookie: owner.cookie },
    );
    expect(approved.status).toBe(200);
    const completed = await approved.json();
    expect(await read(a, at)).toMatchObject({
      status: "COMPLETED",
      resultAvailable: true,
      result: completed.result,
    });
    expect(await read(a, at)).toMatchObject({
      status: "COMPLETED",
      resultAvailable: true,
      result: completed.result,
    });
    expect(await read(b, bt)).toMatchObject({
      error: { code: "EXECUTION_NOT_FOUND" },
    });
    const row = application.services.repository.getExecution(
      owner.sessionId,
      runId,
    );
    expect(row?.connection_id).toBe(
      (await connections(owner.cookie))[0].connectionId,
    );
    expect(
      application.database.connection
        .prepare(
          "SELECT COUNT(*) AS count FROM executions WHERE session_id = ?",
        )
        .get(owner.sessionId)?.count,
    ).toBe(1);
    expect(
      application.database.connection
        .prepare(
          "SELECT refunded_cents FROM demo_charges WHERE session_id = ? AND organization_id = 'ORG-001' AND id = 'CHG-002'",
        )
        .get(owner.sessionId)?.refunded_cents,
    ).toBe(450000);
    expect(
      (
        await revoke(
          owner.cookie,
          (await connections(owner.cookie))[0].connectionId,
        )
      ).status,
    ).toBe(204);
    expect(
      (
        await mcp(
          {
            jsonrpc: "2.0",
            id: 99,
            method: "tools/call",
            params: { name: "get_execution_status", arguments: { runId } },
          },
          a,
          at,
        )
      ).status,
    ).toBe(401);
  });

  it("cancels the revoked agent's pending run without cancelling the other agent's run", async () => {
    const owner = await browser();
    const a = await agent(owner.cookie);
    const b = await agent(owner.cookie);
    const aTransport = await initialize(a);
    const bTransport = await initialize(b);
    const first = (await connections(owner.cookie))[0];
    const pendingA = (
      await callTool(a, aTransport, "execute_guarded_script", {
        code: REFUND_CODE,
      })
    ).result.structuredContent;
    const pendingB = (
      await callTool(b, bTransport, "execute_guarded_script", {
        code: REFUND_CODE,
      })
    ).result.structuredContent;
    expect(pendingA.status).toBe("AWAITING_APPROVAL");
    expect(pendingB.status).toBe("AWAITING_APPROVAL");
    const active = async () => {
      const response = await request("/api/runs/active", "GET", undefined, {
        Cookie: owner.cookie,
      });
      expect(response.status).toBe(200);
      return response.json();
    };
    const initial = await active();
    expect(initial.pendingApprovalCount).toBe(2);
    const grants = await connections(owner.cookie);
    expect(initial.runs).toHaveLength(2);
    expect(initial.runs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          runId: pendingA.runId,
          source: "mcp",
          connectionId: grants[0].connectionId,
          latestEventId: expect.any(Number),
          pendingApproval: expect.objectContaining({
            id: pendingA.pendingApproval.id,
          }),
        }),
        expect.objectContaining({
          runId: pendingB.runId,
          source: "mcp",
          connectionId: grants[1].connectionId,
          latestEventId: expect.any(Number),
        }),
      ]),
    );
    expect((await revoke(owner.cookie, first.connectionId)).status).toBe(204);
    expect(application.services.engine.suspendedCount).toBe(1);
    expect(await active()).toMatchObject({
      pendingApprovalCount: 1,
      runs: [{ runId: pendingB.runId }],
    });
    const headers = { Cookie: owner.cookie };
    expect(
      await (
        await request(`/api/runs/${pendingA.runId}`, "GET", undefined, headers)
      ).json(),
    ).toMatchObject({ status: "CANCELLED" });
    expect(
      (
        await request(
          `/api/runs/${pendingA.runId}/approvals/${pendingA.pendingApproval.id}`,
          "POST",
          { decision: "APPROVE" },
          headers,
        )
      ).status,
    ).toBe(409);
    const charge = () =>
      application.database.connection
        .prepare(
          "SELECT refunded_cents FROM demo_charges WHERE session_id = ? AND organization_id = 'ORG-001' AND id = 'CHG-002'",
        )
        .get(owner.sessionId);
    expect(charge()?.refunded_cents).toBe(0);
    const approved = await request(
      `/api/runs/${pendingB.runId}/approvals/${pendingB.pendingApproval.id}`,
      "POST",
      { decision: "APPROVE" },
      headers,
    );
    expect(approved.status).toBe(200);
    expect(await approved.json()).toMatchObject({ status: "COMPLETED" });
    expect(await active()).toEqual({ runs: [], pendingApprovalCount: 0 });
    expect(charge()?.refunded_cents).toBe(450000);
  });

  it("prevents approval after agent expiry even while the guest remains valid", async () => {
    const owner = await browser();
    const a = await agent(owner.cookie);
    const transportId = await initialize(a);
    const pending = (
      await callTool(a, transportId, "execute_guarded_script", {
        code: REFUND_CODE,
      })
    ).result.structuredContent;
    expect(pending.status).toBe("AWAITING_APPROVAL");
    clock += AGENT_SESSION_TTL_MS;
    // The engine must reject the stale grant even before HTTP cleanup runs.
    expect(
      application.services.engine.approve(
        pending.runId,
        owner.sessionId,
        pending.pendingApproval.id,
      ),
    ).toBeNull();
    const headers = { Cookie: owner.cookie };
    expect(
      (
        await request(
          `/api/runs/${pending.runId}/approvals/${pending.pendingApproval.id}`,
          "POST",
          { decision: "APPROVE" },
          headers,
        )
      ).status,
    ).toBe(409);
    expect(await connections(owner.cookie)).toEqual([]);
    expect(
      await (
        await request(`/api/runs/${pending.runId}`, "GET", undefined, headers)
      ).json(),
    ).toMatchObject({ status: "CANCELLED" });
    expect(application.services.engine.suspendedCount).toBe(0);
  });

  it("bounds the number of grants per guest and frees capacity on revoke", async () => {
    const owner = await browser();
    for (let index = 0; index < MAX_CONNECTIONS_PER_GUEST; index++)
      await agent(owner.cookie);
    const extra = await pairing(owner.cookie);
    expect((await redeem(extra.pairingSecret)).status).toBe(503);
    const first = (await connections(owner.cookie))[0];
    expect((await revoke(owner.cookie, first.connectionId)).status).toBe(204);
    expect((await redeem(extra.pairingSecret)).status).toBe(200);
    expect(await connections(owner.cookie)).toHaveLength(
      MAX_CONNECTIONS_PER_GUEST,
    );
  });

  it("creates independent random browser sessions", async () => {
    const first = await browser();

    const second = await browser();

    expect(first.sessionId).not.toBe(second.sessionId);

    expect(first.cookie).not.toBe(second.cookie);
  });

  it("protects the browser credential with cookie attributes", async () => {
    const owner = await browser();

    expect(owner.setCookie).toContain("HttpOnly");

    expect(owner.setCookie).toContain("SameSite=Strict");

    expect(owner.setCookie).toContain("Path=/api");

    expect(owner.body.token).toBeUndefined();

    expect(owner.body.accessToken).toBeUndefined();
  });

  it("reuses an existing authorized browser session", async () => {
    const owner = await browser();

    const response = await request(
      "/api/session",
      "POST",
      {},
      { Cookie: owner.cookie },
    );

    expect(response.status).toBe(200);

    expect(await response.json()).toEqual({
      sessionId: owner.sessionId,
    });
  });

  it("does not accept a session identifier as a credential", async () => {
    const owner = await browser();

    const response = await request("/api/runs", "GET", undefined, {
      Cookie: `vetobox_session=${owner.sessionId}`,
    });

    expect(response.status).toBe(401);
  });

  it("requires an operator credential to create a pairing", async () => {
    const response = await request("/api/session/pairing", "POST", {});

    expect(response.status).toBe(401);
  });

  it("consumes pairing secrets only once", async () => {
    const owner = await browser();

    const created = await pairing(owner.cookie);

    const first = await redeem(created.pairingSecret);

    expect(first.status).toBe(200);

    const second = await redeem(created.pairingSecret);

    expect(second.status).toBe(401);
  });

  it("invalidates the previous unused pairing secret", async () => {
    const owner = await browser();

    const first = await pairing(owner.cookie);

    const second = await pairing(owner.cookie);

    expect((await redeem(first.pairingSecret)).status).toBe(401);

    expect((await redeem(second.pairingSecret)).status).toBe(200);
  });

  it("rejects expired pairing secrets", async () => {
    const owner = await browser();

    const created = await pairing(owner.cookie);

    clock += PAIRING_TTL_MS;

    expect((await redeem(created.pairingSecret)).status).toBe(401);
  });

  it("rejects unauthenticated MCP initialization", async () => {
    const response = await mcp(initializeRequest);

    expect(response.status).toBe(401);

    expect(application.gateway.sessionCount).toBe(0);
  });

  it("does not accept a pairing secret as an MCP bearer credential", async () => {
    const owner = await browser();

    const created = await pairing(owner.cookie);

    const response = await mcp(initializeRequest, created.pairingSecret);

    expect(response.status).toBe(401);
  });

  it("does not accept a browser credential as an MCP bearer credential", async () => {
    const owner = await browser();

    const token = owner.cookie.slice(owner.cookie.indexOf("=") + 1);

    const response = await mcp(initializeRequest, token);

    expect(response.status).toBe(401);
  });

  it("does not accept agent credentials for operator endpoints", async () => {
    const owner = await browser();

    const token = await agent(owner.cookie);

    const response = await request("/api/runs", "GET", undefined, {
      Authorization: `Bearer ${token}`,

      Cookie: `vetobox_session=${token}`,
    });

    expect(response.status).toBe(401);
  });

  it("initializes MCP using a redeemed agent credential", async () => {
    const owner = await browser();

    const token = await agent(owner.cookie);

    await initialize(token);

    expect(application.gateway.sessionCount).toBe(1);
  });

  it("requires credentials on subsequent MCP requests", async () => {
    const owner = await browser();

    const token = await agent(owner.cookie);

    const transportId = await initialize(token);

    const response = await mcp(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "ping",
      },

      undefined,

      transportId,
    );

    expect(response.status).toBe(401);
  });

  it("rejects transport session reuse by another operator's agent", async () => {
    const first = await browser();

    const second = await browser();

    const firstToken = await agent(first.cookie);

    const secondToken = await agent(second.cookie);

    const transportId = await initialize(firstToken);

    const response = await mcp(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "ping",
      },

      secondToken,

      transportId,
    );

    expect(response.status).toBe(404);
  });

  it("binds a transport to a specific agent credential", async () => {
    const owner = await browser();

    const first = await agent(owner.cookie);

    const second = await agent(owner.cookie);

    const transportId = await initialize(first);

    const response = await mcp(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "ping",
      },

      second,

      transportId,
    );

    expect(response.status).toBe(404);
  });

  it("supports real discovery through the authenticated MCP gateway", async () => {
    const owner = await browser();

    const token = await agent(owner.cookie);

    const transportId = await initialize(token);

    const result = await callTool(token, transportId, "discover_tools", {
      query: "refund duplicate payment",
    });

    expect(result.result).toMatchObject({
      isError: false,

      structuredContent: {
        tools: expect.arrayContaining([
          expect.objectContaining({
            id: "billing.issue_refund",
          }),
        ]),
      },
    });
  });

  it("allows the paired operator to approve an MCP-created execution", async () => {
    const owner = await browser();

    const token = await agent(owner.cookie);

    const transportId = await initialize(token);

    const result = await callTool(
      token,
      transportId,
      "execute_guarded_script",
      {
        code: REFUND_CODE,
      },
    );

    const pending = result.result.structuredContent;

    expect(pending.status).toBe("AWAITING_APPROVAL");

    const approvalPath = `/api/runs/${pending.runId}/approvals/${pending.pendingApproval.id}`;

    const agentApproval = await request(
      approvalPath,
      "POST",
      { decision: "APPROVE" },
      {
        Authorization: `Bearer ${token}`,
      },
    );

    expect(agentApproval.status).toBe(401);

    const operatorApproval = await request(
      approvalPath,
      "POST",
      { decision: "APPROVE" },
      {
        Cookie: owner.cookie,
      },
    );

    expect(operatorApproval.status).toBe(200);

    expect(await operatorApproval.json()).toMatchObject({
      status: "COMPLETED",
    });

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
      .get(owner.sessionId);

    expect(charge?.refunded_cents).toBe(450000);
  });

  it("prevents another browser from inspecting or approving an MCP run", async () => {
    const owner = await browser();

    const stranger = await browser();

    const token = await agent(owner.cookie);

    const transportId = await initialize(token);

    const result = await callTool(
      token,
      transportId,
      "execute_guarded_script",
      {
        code: REFUND_CODE,
      },
    );

    const pending = result.result.structuredContent;

    const path = `/api/runs/${pending.runId}`;

    const headers = {
      Cookie: stranger.cookie,
    };

    const read = await request(path, "GET", undefined, headers);

    expect(read.status).toBe(404);

    const events = await request(path + "/events", "GET", undefined, headers);

    expect(events.status).toBe(404);

    const approval = await request(
      path + `/approvals/${pending.pendingApproval.id}`,
      "POST",
      { decision: "APPROVE" },
      headers,
    );

    expect(approval.status).toBe(404);

    expect(application.services.engine.suspendedCount).toBe(1);
  });

  it("rejects expired agent credentials and closes their transports", async () => {
    const owner = await browser();

    const token = await agent(owner.cookie);

    const transportId = await initialize(token);

    clock += AGENT_SESSION_TTL_MS;

    const response = await mcp(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "ping",
      },

      token,

      transportId,
    );

    expect(response.status).toBe(401);

    expect(await application.gateway.sweepExpiredSessions()).toBe(1);

    expect(application.gateway.sessionCount).toBe(0);
  });

  it("rejects expired browser sessions", async () => {
    const owner = await browser();

    clock += BROWSER_SESSION_TTL_MS;

    const response = await request("/api/runs", "GET", undefined, {
      Cookie: owner.cookie,
    });

    expect(response.status).toBe(401);
  });

  it("never lets an agent credential outlive its operator session", async () => {
    const owner = await browser();

    clock += BROWSER_SESSION_TTL_MS - 1000;

    const token = await agent(owner.cookie);

    clock += 1000;

    const response = await mcp(initializeRequest, token);

    expect(response.status).toBe(401);
  });

  it("ignores caller-controlled session headers in production composition", async () => {
    const owner = await browser();

    const response = await request("/api/runs", "GET", undefined, {
      "x-test-session": owner.sessionId,

      "x-session-id": owner.sessionId,
    });

    expect(response.status).toBe(401);
  });
});
