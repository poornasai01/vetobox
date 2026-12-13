import { performance } from "node:perf_hooks";

import { setTimeout as delay } from "node:timers/promises";

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import {
  ExecutionStatus,
  type ExecutionSnapshot,
} from "../execution/execution.types.js";

import { isTerminalStatus } from "../execution/execution-state.js";

import type {
  ExecutionEngine,
  ExecutionAuthorization,
} from "../execution/execution-engine.js";

import type { ExecutionRepository } from "../persistence/execution-repository.js";

import { MockToolRegistry } from "../tools/mock-tool-registry.js";

import { getCanonicalToolIds } from "../tools/tool-catalog.js";

import { ToolDiscoveryService } from "../tools/tool-discovery.service.js";

import {
  DiscoverToolsSchema,
  ExecuteGuardedScriptSchema,
  ExecutionStatusSchema,
  type McpToolHandlers,
} from "./mcp-tools.js";

export const MCP_APPROVAL_POLL_INTERVAL_MS = 100;

export interface McpExecutionScope {
  readonly connectionId?: string;
  readonly authorization?: ExecutionAuthorization;
  readonly sessionId: string;

  readonly allowedToolIds: ReadonlySet<string>;
}

export interface McpServiceHandlerOptions {
  readonly engine: ExecutionEngine;

  readonly repository: ExecutionRepository;

  readonly resolveScope: () => McpExecutionScope | null;
}

function response(
  payload: Record<string, unknown>,
  isError = false,
): CallToolResult {
  return {
    isError,

    structuredContent: payload,

    content: [
      {
        type: "text",
        text: JSON.stringify(payload),
      },
    ],
  };
}

function unauthorized(): CallToolResult {
  return response(
    {
      error: {
        code: "UNAUTHORIZED",
        message: "An authorized execution scope is required.",
      },
    },
    true,
  );
}

function snapshotResponse(snapshot: ExecutionSnapshot): CallToolResult {
  const pending = snapshot.pendingApproval;

  return response(
    {
      runId: snapshot.id,

      status: snapshot.status,

      terminal: isTerminalStatus(snapshot.status),

      createdAt: snapshot.createdAt,

      completedAt: snapshot.completedAt,

      result:
        snapshot.status === ExecutionStatus.COMPLETED ? snapshot.result : null,

      resultAvailable: snapshot.status === ExecutionStatus.COMPLETED,

      error: snapshot.error
        ? {
            code: snapshot.error.code,
          }
        : null,

      pendingApproval: pending
        ? {
            id: pending.id,

            toolId: pending.toolName,

            policyId: pending.policyId ?? null,

            expiresAt: pending.expiresAt ?? null,

            refundCents: pending.impact?.refundCents ?? null,

            affectedRecordCount:
              pending.impact?.affectedRecordIds.length ?? null,

            recipientCount: pending.impact?.recipientCount ?? null,
          }
        : null,

      followUpRequired: snapshot.status === ExecutionStatus.AWAITING_APPROVAL,
    },

    snapshot.status !== ExecutionStatus.COMPLETED &&
      snapshot.status !== ExecutionStatus.AWAITING_APPROVAL,
  );
}

function persistedResponse(
  repository: ExecutionRepository,
  sessionId: string,
  runId: string,
  engine?: ExecutionEngine,
  connectionId?: string,
): CallToolResult {
  const row = repository.getExecution(sessionId, runId);

  if (!row) {
    return response(
      {
        runId,

        error: {
          code: "EXECUTION_NOT_FOUND",
        },
      },
      true,
    );
  }

  const status = row.status as ExecutionStatus;
  const cached =
    connectionId && status === ExecutionStatus.COMPLETED
      ? engine?.getResult(sessionId, connectionId, runId)
      : null;

  return response(
    {
      runId,

      status,

      terminal: isTerminalStatus(status),

      createdAt: row.created_at,

      completedAt: row.completed_at,

      result: cached?.result ?? null,

      resultAvailable: cached != null,

      resultMetadata:
        typeof row.result_metadata_json === "string"
          ? JSON.parse(row.result_metadata_json)
          : null,

      error: row.error_code
        ? {
            code: row.error_code,
          }
        : null,

      followUpRequired: !isTerminalStatus(status),
    },

    isTerminalStatus(status) && status !== ExecutionStatus.COMPLETED,
  );
}

export function createMcpServiceHandlers(
  options: McpServiceHandlerOptions,
): McpToolHandlers {
  const { engine, repository, resolveScope } = options;

  const registry = new MockToolRegistry();

  const discovery = new ToolDiscoveryService(registry);

  const canonicalIds = getCanonicalToolIds(registry);

  function authorizedScope(): McpExecutionScope | null {
    const scope = resolveScope();

    if (
      !scope ||
      typeof scope.sessionId !== "string" ||
      scope.sessionId.trim().length === 0 ||
      scope.sessionId.length > 128
    ) {
      return null;
    }

    // Exclude legacy compatibility connectors and
    // any identifiers outside the supported catalog.
    const allowedToolIds = new Set<string>();

    for (const id of canonicalIds) {
      if (scope.allowedToolIds.has(id)) {
        allowedToolIds.add(id);
      }
    }

    return {
      sessionId: scope.sessionId,
      ...(scope.connectionId !== undefined
        ? { connectionId: scope.connectionId }
        : {}),
      ...(scope.authorization !== undefined
        ? { authorization: scope.authorization }
        : {}),
      allowedToolIds,
    };
  }

  function cancelRun(sessionId: string, runId: string): CallToolResult {
    const cancelled = engine.cancelSuspended(runId, sessionId);

    if (cancelled) {
      return snapshotResponse(cancelled);
    }

    return persistedResponse(repository, sessionId, runId);
  }

  return {
    getExecutionStatus(input) {
      const scope = authorizedScope();
      if (
        !scope?.connectionId ||
        (scope.authorization && !scope.authorization.isValid())
      )
        return unauthorized();
      const { runId } = ExecutionStatusSchema.parse(input);
      const row = repository.getExecution(scope.sessionId, runId);
      if (!row || row.connection_id !== scope.connectionId) {
        return response(
          { runId, error: { code: "EXECUTION_NOT_FOUND" } },
          true,
        );
      }
      const pending = engine.getSuspended(runId, scope.sessionId);
      return pending
        ? snapshotResponse(pending)
        : persistedResponse(
            repository,
            scope.sessionId,
            runId,
            engine,
            scope.connectionId,
          );
    },
    discoverTools(input) {
      const scope = authorizedScope();

      if (!scope) {
        return unauthorized();
      }

      const validated = DiscoverToolsSchema.parse(input);

      const discovered = discovery.discoverTools(
        validated,
        scope.allowedToolIds,
      );

      return response({
        returnedCount: discovered.returnedCount,

        tools: discovered.tools,
      });
    },

    async executeGuardedScript(input, signal) {
      const scope = authorizedScope();

      if (!scope) {
        return unauthorized();
      }

      const validated = ExecuteGuardedScriptSchema.parse(input);

      if (signal?.aborted) {
        return response(
          {
            status: ExecutionStatus.CANCELLED,

            terminal: true,

            error: {
              code: "EXECUTION_CANCELLED",
            },
          },
          true,
        );
      }

      const initial = await engine.execute(
        {
          sessionId: scope.sessionId,

          code: validated.code,
          ...(scope.connectionId !== undefined
            ? { connectionId: scope.connectionId }
            : {}),
        },
        {
          allowedToolIds: scope.allowedToolIds,

          enforceSessionLimit: true,
          ...(scope.authorization
            ? { authorization: scope.authorization }
            : {}),
          ...(signal ? { signal } : {}),
        },
      );

      if (scope.authorization && !scope.authorization.isValid())
        return unauthorized();
      if (initial.status !== ExecutionStatus.AWAITING_APPROVAL) {
        return snapshotResponse(initial);
      }

      const runId = initial.id;

      if (signal?.aborted) {
        return cancelRun(scope.sessionId, runId);
      }

      if (validated.waitMs === 0) {
        return snapshotResponse(initial);
      }

      const deadline = performance.now() + validated.waitMs;

      try {
        while (performance.now() < deadline) {
          if (signal?.aborted) {
            return cancelRun(scope.sessionId, runId);
          }

          const remaining = deadline - performance.now();

          await delay(
            Math.min(MCP_APPROVAL_POLL_INTERVAL_MS, Math.max(1, remaining)),

            undefined,

            signal ? { signal } : {},
          );

          if (signal?.aborted) {
            return cancelRun(scope.sessionId, runId);
          }

          const pending = engine.getSuspended(runId, scope.sessionId);

          if (!pending) {
            if (scope.authorization && !scope.authorization.isValid())
              return unauthorized();
            return persistedResponse(
              repository,
              scope.sessionId,
              runId,
              engine,
              scope.connectionId,
            );
          }
        }
      } catch (error) {
        if (signal?.aborted) {
          return cancelRun(scope.sessionId, runId);
        }

        // Fail closed if the approval wait fails.
        engine.cancelSuspended(runId, scope.sessionId);

        throw error;
      }

      if (signal?.aborted) {
        return cancelRun(scope.sessionId, runId);
      }

      if (scope.authorization && !scope.authorization.isValid())
        return unauthorized();
      const latest = engine.getSuspended(runId, scope.sessionId);

      if (latest) {
        return snapshotResponse(latest);
      }

      return persistedResponse(
        repository,
        scope.sessionId,
        runId,
        engine,
        scope.connectionId,
      );
    },
  };
}
