import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";

import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { createVetoBoxMcpServer } from "../../src/mcp/mcp-server.js";

import {
  DiscoverToolsSchema,
  ExecuteGuardedScriptSchema,
  MCP_TOOL_NAMES,
} from "../../src/mcp/mcp-tools.js";

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

describe("VetoBox public MCP primitives", () => {
  let server: McpServer;

  let client: Client;

  const discoverTools = vi.fn();

  const executeGuardedScript = vi.fn();

  beforeEach(async () => {
    discoverTools.mockReset();

    executeGuardedScript.mockReset();

    discoverTools.mockResolvedValue({
      content: [
        {
          type: "text",
          text: "Discovery response",
        },
      ],
    });

    executeGuardedScript.mockResolvedValue({
      content: [
        {
          type: "text",
          text: "Execution response",
        },
      ],
    });

    server = createVetoBoxMcpServer({
      discoverTools,

      executeGuardedScript,
      getExecutionStatus: vi
        .fn()
        .mockResolvedValue({
          content: [{ type: "text", text: "Status response" }],
        }),
    });

    client = new Client({
      name: "vetobox-tool-test",
      version: "0.1.0",
    });

    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();

    await server.connect(serverTransport);

    await client.connect(clientTransport);
  });

  afterEach(async () => {
    try {
      await client.close();
    } finally {
      await server.close();
    }
  });

  it("exposes exactly three public MCP tools", async () => {
    const result = await client.listTools();

    expect(result.tools.map((tool) => tool.name).sort()).toEqual(
      [
        MCP_TOOL_NAMES.DISCOVER,
        MCP_TOOL_NAMES.EXECUTE,
        MCP_TOOL_NAMES.STATUS,
      ].sort(),
    );
  });

  it("does not expose individual enterprise connectors", async () => {
    const result = await client.listTools();

    expect(
      result.tools.some(
        (tool) =>
          tool.name.startsWith("billing.") ||
          tool.name.startsWith("database.") ||
          tool.name.startsWith("email."),
      ),
    ).toBe(false);
  });

  it("advertises discovery as read-only", async () => {
    const result = await client.listTools();

    const tool = result.tools.find(
      (entry) => entry.name === MCP_TOOL_NAMES.DISCOVER,
    );

    expect(tool?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
  });

  it("advertises execution as potentially destructive", async () => {
    const result = await client.listTools();

    const tool = result.tools.find(
      (entry) => entry.name === MCP_TOOL_NAMES.EXECUTE,
    );

    expect(tool?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    });
  });

  it("publishes the discovery input schema", async () => {
    const result = await client.listTools();

    const tool = result.tools.find(
      (entry) => entry.name === MCP_TOOL_NAMES.DISCOVER,
    );

    expect(tool?.inputSchema).toMatchObject({
      type: "object",

      properties: {
        query: {
          type: "string",
        },

        limit: {
          type: "integer",
        },
      },

      required: expect.arrayContaining(["query"]),
    });
  });

  it("publishes the guarded script input schema", async () => {
    const result = await client.listTools();

    const tool = result.tools.find(
      (entry) => entry.name === MCP_TOOL_NAMES.EXECUTE,
    );

    expect(tool?.inputSchema).toMatchObject({
      type: "object",

      properties: {
        code: {
          type: "string",
        },
      },

      required: ["code"],
    });
  });

  it("delegates validated discovery arguments", async () => {
    const result = await client.callTool({
      name: MCP_TOOL_NAMES.DISCOVER,

      arguments: {
        query: "  Find duplicate payments  ",
        limit: 3,
      },
    });

    expect(discoverTools).toHaveBeenCalledWith({
      query: "Find duplicate payments",
      limit: 3,
    });

    expect(result.content).toEqual([
      {
        type: "text",
        text: "Discovery response",
      },
    ]);

    expect(executeGuardedScript).not.toHaveBeenCalled();
  });

  it("applies the default discovery limit", async () => {
    await client.callTool({
      name: MCP_TOOL_NAMES.DISCOVER,

      arguments: {
        query: "Find customers",
      },
    });

    expect(discoverTools).toHaveBeenCalledWith({
      query: "Find customers",
      limit: 5,
    });
  });

  it("delegates validated script arguments", async () => {
    const code = "return 42;";

    const result = await client.callTool({
      name: MCP_TOOL_NAMES.EXECUTE,

      arguments: {
        code,
      },
    });

    expect(executeGuardedScript).toHaveBeenCalledWith(
      {
        code,

        waitMs: 0,
      },
      expect.anything(),
    );

    expect(result.content).toEqual([
      {
        type: "text",
        text: "Execution response",
      },
    ]);

    expect(discoverTools).not.toHaveBeenCalled();
  });

  it("rejects invalid discovery input before delegation", async () => {
    const result = await client.callTool({
      name: MCP_TOOL_NAMES.DISCOVER,

      arguments: {
        query: " ",
      },
    });

    expect(result.isError).toBe(true);

    expect(discoverTools).not.toHaveBeenCalled();
  });

  it("rejects blank scripts before delegation", async () => {
    const result = await client.callTool({
      name: MCP_TOOL_NAMES.EXECUTE,

      arguments: {
        code: "   ",
      },
    });

    expect(result.isError).toBe(true);

    expect(executeGuardedScript).not.toHaveBeenCalled();
  });

  it("does not reveal internal discovery exceptions", async () => {
    discoverTools.mockRejectedValue(new Error("Confidential internal detail"));

    const result = await client.callTool({
      name: MCP_TOOL_NAMES.DISCOVER,

      arguments: {
        query: "Find invoices",
      },
    });

    expect(result.isError).toBe(true);

    expect(JSON.stringify(result)).not.toContain(
      "Confidential internal detail",
    );
  });

  it("does not reveal internal execution exceptions", async () => {
    executeGuardedScript.mockRejectedValue(
      new Error("Confidential provider credential"),
    );

    const result = await client.callTool({
      name: MCP_TOOL_NAMES.EXECUTE,

      arguments: {
        code: "return 1;",
      },
    });

    expect(result.isError).toBe(true);

    expect(JSON.stringify(result)).not.toContain(
      "Confidential provider credential",
    );
  });
});

describe("MCP public input validation", () => {
  it.each([0, -1, 1.5, 11])("rejects invalid discovery limit %s", (limit) => {
    expect(
      DiscoverToolsSchema.safeParse({
        query: "Find invoices",
        limit,
      }).success,
    ).toBe(false);
  });

  it("rejects oversized discovery queries", () => {
    expect(
      DiscoverToolsSchema.safeParse({
        query: "a".repeat(257),
      }).success,
    ).toBe(false);
  });

  it("rejects oversized ASCII scripts", () => {
    expect(
      ExecuteGuardedScriptSchema.safeParse({
        code: "a".repeat(65537),
      }).success,
    ).toBe(false);
  });

  it("enforces the UTF-8 script byte limit", () => {
    expect(
      ExecuteGuardedScriptSchema.safeParse({
        code: "€".repeat(22000),
      }).success,
    ).toBe(false);
  });

  it("accepts scripts at the permitted byte boundary", () => {
    expect(
      ExecuteGuardedScriptSchema.safeParse({
        code: "a".repeat(65536),
      }).success,
    ).toBe(true);
  });

  it("rejects caller-supplied discovery ownership", () => {
    expect(
      DiscoverToolsSchema.safeParse({
        query: "Find invoices",

        sessionId: "another-session",
      }).success,
    ).toBe(false);
  });

  it("rejects caller-supplied execution ownership", () => {
    expect(
      ExecuteGuardedScriptSchema.safeParse({
        code: "return 1;",

        sessionId: "another-session",
      }).success,
    ).toBe(false);
  });

  it("rejects caller-supplied approval bypass", () => {
    expect(
      ExecuteGuardedScriptSchema.safeParse({
        code: "return 1;",

        skipApproval: true,
      }).success,
    ).toBe(false);
  });

  it("fails closed when execution handlers are not configured", async () => {
    const server = createVetoBoxMcpServer();

    const client = new Client({
      name: "unconfigured-server-test",

      version: "0.1.0",
    });

    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();

    try {
      await server.connect(serverTransport);

      await client.connect(clientTransport);

      const result = await client.callTool({
        name: MCP_TOOL_NAMES.EXECUTE,

        arguments: {
          code: "return 42;",
        },
      });

      expect(result.isError).toBe(true);
    } finally {
      try {
        await client.close();
      } finally {
        await server.close();
      }
    }
  });

  it.each([-1, 1.5, 5001])("rejects invalid approval wait %s", (waitMs) => {
    expect(
      ExecuteGuardedScriptSchema.safeParse({
        code: "return 1;",
        waitMs,
      }).success,
    ).toBe(false);
  });
});
