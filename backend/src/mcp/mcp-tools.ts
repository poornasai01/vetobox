import { z } from "zod";

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import { discoverToolsInputSchema } from "../tools/tool-discovery.service.js";

import { EXECUTION_LIMITS } from "../execution/execution-limits.js";

import { mcpRequestContext } from "./mcp-request-context.js";

export const MCP_TOOL_NAMES = {
  DISCOVER: "discover_tools",
  EXECUTE: "execute_guarded_script",
  STATUS: "get_execution_status",
} as const;

export const MAX_MCP_APPROVAL_WAIT_MS = 5000;

export const DiscoverToolsSchema = discoverToolsInputSchema;

export const ExecuteGuardedScriptSchema = z.strictObject({
  code: z
    .string()
    .min(1)
    .max(EXECUTION_LIMITS.maxScriptBytes)
    .refine(
      (code) =>
        code.trim().length > 0 &&
        Buffer.byteLength(code, "utf8") <= EXECUTION_LIMITS.maxScriptBytes,
      {
        message: "Invalid script size or content",
      },
    ),

  waitMs: z.number().int().min(0).max(MAX_MCP_APPROVAL_WAIT_MS).default(0),
});

export type DiscoverToolsInput = z.output<typeof DiscoverToolsSchema>;

export type ExecuteGuardedScriptInput = z.output<
  typeof ExecuteGuardedScriptSchema
>;

export const ExecutionStatusSchema = z.strictObject({
  runId: z.string().uuid(),
});

export interface McpToolHandlers {
  getExecutionStatus(
    input: z.output<typeof ExecutionStatusSchema>,
  ): CallToolResult | Promise<CallToolResult>;
  discoverTools(
    input: DiscoverToolsInput,
  ): CallToolResult | Promise<CallToolResult>;

  executeGuardedScript(
    input: ExecuteGuardedScriptInput,
    signal?: AbortSignal,
  ): CallToolResult | Promise<CallToolResult>;
}

function toolError(message: string): CallToolResult {
  return {
    isError: true,

    content: [
      {
        type: "text",
        text: message,
      },
    ],
  };
}

export const unavailableToolHandlers: McpToolHandlers = Object.freeze({
  getExecutionStatus() {
    return toolError("Execution status service is unavailable.");
  },
  discoverTools() {
    return toolError("Discovery service is unavailable.");
  },

  executeGuardedScript() {
    return toolError("Execution service is unavailable.");
  },
});

export function registerVetoBoxTools(
  server: McpServer,
  handlers: McpToolHandlers,
): void {
  server.registerTool(
    MCP_TOOL_NAMES.DISCOVER,
    {
      title: "Discover enterprise tools",

      description:
        "Discover relevant enterprise connector capabilities " +
        "and their input schemas using a natural-language query. " +
        "Discovery does not execute any connector or authorize mutations.",

      inputSchema: DiscoverToolsSchema,

      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },

    async (input) => {
      try {
        return await handlers.discoverTools(input);
      } catch {
        return toolError("Tool discovery failed.");
      }
    },
  );

  server.registerTool(
    MCP_TOOL_NAMES.STATUS,
    {
      title: "Get execution status",
      description:
        "Read the status and available result of your existing execution by runId. Poll sparingly after human approval; never resubmit a pending script. Simulated enterprise tools only.",
      inputSchema: ExecutionStatusSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        return await handlers.getExecutionStatus(input);
      } catch {
        return toolError("Execution status retrieval failed.");
      }
    },
  );

  server.registerTool(
    MCP_TOOL_NAMES.EXECUTE,
    {
      title: "Execute governed JavaScript",

      description:
        "Execute JavaScript in VetoBox's isolated sandbox. " +
        "Use discovered connector schemas and call connectors " +
        "through await tools.call(toolId, arguments). " +
        "Return a JSON-compatible result. " +
        "Every connector invocation is subject to policy enforcement. " +
        "Sensitive operations may suspend execution for human approval. " +
        "A veto prevents the pending operation and remaining script execution. " +
        "For a pending run, use get_execution_status with its runId; never resubmit. Tools are simulated.",

      inputSchema: ExecuteGuardedScriptSchema,

      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },

    async (input, extra) => {
      try {
        const requestSignal = mcpRequestContext.getStore();

        const signal = requestSignal
          ? AbortSignal.any([extra.signal, requestSignal])
          : extra.signal;

        return await handlers.executeGuardedScript(input, signal);
      } catch {
        return toolError("Guarded execution failed.");
      }
    },
  );
}
