import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import {
  registerVetoBoxTools,
  unavailableToolHandlers,
  type McpToolHandlers,
} from "./mcp-tools.js";

export const MCP_SERVER_NAME = "vetobox";

export const MCP_SERVER_VERSION = "0.1.0";

export function createVetoBoxMcpServer(
  handlers: McpToolHandlers = unavailableToolHandlers,
): McpServer {
  const server = new McpServer(
    {
      name: MCP_SERVER_NAME,
      version: MCP_SERVER_VERSION,
    },
    {
      capabilities: {
        tools: {
          listChanged: false,
        },
      },

      maxToolInputElements: 1000,
    },
  );
  registerVetoBoxTools(server, handlers);

  return server;
}
