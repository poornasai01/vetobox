import {
  Router,
  type Request,
  type Response,
  type RequestHandler,
} from "express";

import { z } from "zod";

import type { ExecutionEngine } from "../execution/execution-engine.js";
import type { ExecutionRepository } from "../persistence/execution-repository.js";

import {
  ExecutionStatus,
  type ExecutionSnapshot,
} from "../execution/execution.types.js";

import { isTerminalStatus } from "../execution/execution-state.js";
import { EXECUTION_LIMITS } from "../execution/execution-limits.js";

import { POLICY_THRESHOLDS } from "../governance/policy-rules.js";
import { ApprovalDecision } from "../governance/approval.types.js";

import { MockToolRegistry } from "../tools/mock-tool-registry.js";
import { getCanonicalToolIds } from "../tools/tool-catalog.js";

import { MAX_EVENT_PAGE_SIZE } from "../persistence/execution-events.js";

import { createExecutionEventsRouter } from "./execution-events.router.js";

export interface OperatorScope {
  readonly sessionId: string;
  readonly allowedToolIds: ReadonlySet<string>;
}

export interface OperatorRouterOptions {
  readonly engine: ExecutionEngine;
  readonly repository: ExecutionRepository;
  readonly resolveScope: (request: Request) => OperatorScope | null;
}

const identifierSchema = z.string().min(1).max(128);

const scriptSchema = z.strictObject({
  code: z
    .string()
    .min(1)
    .max(EXECUTION_LIMITS.maxScriptBytes)
    .refine(
      (code) =>
        code.trim().length > 0 &&
        Buffer.byteLength(code, "utf8") <= EXECUTION_LIMITS.maxScriptBytes,
    ),
});

const approvalSchema = z.strictObject({
  decision: z.enum(ApprovalDecision),
});

const cancelSchema = z.strictObject({});

function integerQuery(
  value: unknown,
  fallback: number,
  minimum: number,
  maximum: number,
): number | null {
  if (value === undefined) {
    return fallback;
  }

  if (typeof value !== "string" || !/^(0|[1-9]\d*)$/.test(value)) {
    return null;
  }

  const parsed = Number(value);

  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    return null;
  }

  return parsed;
}

function fail(
  response: Response,
  status: number,
  code: string,
  message: string,
): void {
  response.status(status).json({
    error: {
      code,
      message,
      requestId: response.locals.requestId,
    },
  });
}

function invalidInput(response: Response): void {
  fail(response, 400, "INVALID_INPUT", "The request contains invalid input.");
}

function missingRun(response: Response): void {
  fail(response, 404, "EXECUTION_NOT_FOUND", "Execution not found.");
}

function conflict(response: Response): void {
  fail(
    response,
    409,
    "EXECUTION_CONFLICT",
    "The execution or approval is no longer actionable.",
  );
}

function persistedRun(
  row: NonNullable<ReturnType<ExecutionRepository["getExecution"]>>,
) {
  const status = row.status as ExecutionStatus;

  return {
    runId: String(row.id),
    connectionId:
      typeof row.connection_id === "string" ? row.connection_id : null,
    source:
      typeof row.connection_id === "string" ? "mcp" : "operator_or_legacy",
    status,
    terminal: isTerminalStatus(status),
    createdAt: row.created_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,

    result: null,
    resultAvailable: false,

    resultMetadata:
      typeof row.result_metadata_json === "string"
        ? JSON.parse(row.result_metadata_json)
        : null,

    error: row.error_code ? { code: row.error_code } : null,
  };
}

function liveRun(snapshot: ExecutionSnapshot) {
  const pending = snapshot.pendingApproval;

  return {
    runId: snapshot.id,
    connectionId: snapshot.connectionId ?? null,
    source: snapshot.connectionId ? "mcp" : "operator_or_legacy",
    status: snapshot.status,
    terminal: isTerminalStatus(snapshot.status),
    createdAt: snapshot.createdAt,
    startedAt: snapshot.startedAt,
    completedAt: snapshot.completedAt,

    result:
      snapshot.status === ExecutionStatus.COMPLETED ? snapshot.result : null,

    resultAvailable: snapshot.status === ExecutionStatus.COMPLETED,

    error: snapshot.error ? { code: snapshot.error.code } : null,

    pendingApproval: pending
      ? {
          id: pending.id,
          toolId: pending.toolName,

          // Exact live arguments are available only
          // to the authenticated owner/operator.
          arguments: pending.arguments,

          policyId: pending.policyId ?? null,
          reason: pending.reason ?? null,
          impact: pending.impact ?? null,
          requestedAt: pending.requestedAt,
          expiresAt: pending.expiresAt ?? null,
        }
      : null,
  };
}

export function createOperatorRouter(options: OperatorRouterOptions) {
  const { engine, repository, resolveScope } = options;

  const router = Router();

  const registry = new MockToolRegistry();
  const canonicalIds = getCanonicalToolIds(registry);

  let disposed = false;

  function withRevision<T extends { runId: string }>(
    sessionId: string,
    run: T,
  ): T & { latestEventId: number } {
    const row = repository.database.connection
      .prepare(
        `
      SELECT COALESCE(MAX(event_id), 0) AS event_id
      FROM audit_events
      WHERE session_id = ? AND run_id = ?
    `,
      )
      .get(sessionId, run.runId);

    return {
      ...run,
      latestEventId: Number(row?.event_id ?? 0),
    };
  }

  function authorizedScope(request: Request): OperatorScope | null {
    const scope = resolveScope(request);

    if (
      !scope ||
      typeof scope.sessionId !== "string" ||
      scope.sessionId.trim().length === 0 ||
      scope.sessionId.length > 128
    ) {
      return null;
    }

    const allowedToolIds = new Set<string>();

    for (const id of canonicalIds) {
      if (scope.allowedToolIds.has(id)) {
        allowedToolIds.add(id);
      }
    }

    return {
      sessionId: scope.sessionId,
      allowedToolIds,
    };
  }

  function authorized(
    handler: (
      request: Request,
      response: Response,
      scope: OperatorScope,
    ) => void | Promise<void>,
  ): RequestHandler {
    return async (request, response) => {
      if (disposed) {
        fail(
          response,
          503,
          "SERVICE_UNAVAILABLE",
          "Operator service unavailable.",
        );

        return;
      }

      response.set("Cache-Control", "no-store");

      try {
        const scope = authorizedScope(request);

        if (!scope) {
          fail(
            response,
            401,
            "UNAUTHORIZED",
            "An authorized operator session is required.",
          );

          return;
        }

        await handler(request, response, scope);
      } catch {
        if (response.headersSent) {
          response.destroy();
          return;
        }

        fail(
          response,
          500,
          "INTERNAL_ERROR",
          "The operator request could not be completed.",
        );
      }
    };
  }

  function ownedRunId(
    request: Request,
    response: Response,
    scope: OperatorScope,
  ): string | null {
    const parsed = identifierSchema.safeParse(request.params.runId);

    if (!parsed.success) {
      invalidInput(response);
      return null;
    }

    if (!repository.getExecution(scope.sessionId, parsed.data)) {
      missingRun(response);
      return null;
    }

    return parsed.data;
  }

  const streaming = createExecutionEventsRouter({
    repository,

    resolveSessionId: (request) => authorizedScope(request)?.sessionId ?? null,
  });

  router.use("/runs", streaming.router);

  router.post(
    "/runs",
    authorized(async (request, response, scope) => {
      const parsed = scriptSchema.safeParse(request.body);

      if (!parsed.success) {
        invalidInput(response);
        return;
      }

      const controller = new AbortController();

      const disconnect = () => {
        if (!response.writableEnded) {
          controller.abort();
        }
      };

      response.once("close", disconnect);

      try {
        const result = await engine.execute(
          {
            sessionId: scope.sessionId,
            code: parsed.data.code,
          },
          {
            allowedToolIds: scope.allowedToolIds,

            enforceSessionLimit: true,

            signal: controller.signal,
          },
        );

        if (controller.signal.aborted) {
          if (result.status === ExecutionStatus.AWAITING_APPROVAL) {
            engine.cancelSuspended(result.id, scope.sessionId);
          }

          return;
        }

        response
          .status(
            result.status === ExecutionStatus.AWAITING_APPROVAL ? 202 : 201,
          )
          .json(withRevision(scope.sessionId, liveRun(result)));
      } finally {
        response.off("close", disconnect);
      }
    }),
  );

  router.get(
    "/runs",
    authorized((request, response, scope) => {
      const limit = integerQuery(request.query.limit, 25, 1, 100);

      const offset = integerQuery(request.query.offset, 0, 0, 10000);

      if (limit === null || offset === null) {
        invalidInput(response);
        return;
      }

      const rows = repository.database.connection
        .prepare(
          `
          SELECT *
          FROM executions
          WHERE session_id = ?
          ORDER BY created_at DESC, id DESC
          LIMIT ? OFFSET ?
        `,
        )
        .all(scope.sessionId, limit + 1, offset);

      response.json({
        runs: rows
          .slice(0, limit)
          .map((row) => withRevision(scope.sessionId, persistedRun(row))),
        limit,
        offset,
        hasMore: rows.length > limit,
      });
    }),
  );

  // Active executions are queried independently of historical pagination.
  router.get(
    "/runs/active",
    authorized((request, response, scope) => {
      if (Object.keys(request.query).length !== 0) {
        invalidInput(response);
        return;
      }

      const rows = repository.database.connection
        .prepare(
          `
          SELECT * FROM executions
          WHERE session_id = ?
            AND status IN ('CREATED', 'RUNNING', 'AWAITING_APPROVAL')
          ORDER BY created_at DESC, id DESC
          LIMIT ?
        `,
        )
        .all(scope.sessionId, EXECUTION_LIMITS.maxConcurrentExecutions + 1);

      // Never silently omit pending work if the runtime invariant is violated.
      if (rows.length > EXECUTION_LIMITS.maxConcurrentExecutions) {
        fail(
          response,
          503,
          "SERVICE_UNAVAILABLE",
          "Active execution limit exceeded.",
        );
        return;
      }

      const runs = rows.flatMap<
        (ReturnType<typeof liveRun> | ReturnType<typeof persistedRun>) & {
          latestEventId: number;
        }
      >((row) => {
        const runId = String(row.id);
        const pending = engine.getSuspended(runId, scope.sessionId);
        if (pending) {
          return [withRevision(scope.sessionId, liveRun(pending))];
        }
        // getSuspended can reconcile expiry or invalid authorization.
        const current = repository.getExecution(scope.sessionId, runId);
        if (!current || isTerminalStatus(current.status as ExecutionStatus)) {
          return [];
        }
        return [withRevision(scope.sessionId, persistedRun(current))];
      });

      response.json({
        runs,
        pendingApprovalCount: runs.filter(
          (run) => run.status === ExecutionStatus.AWAITING_APPROVAL,
        ).length,
      });
    }),
  );

  router.get(
    "/runs/:runId",
    authorized((request, response, scope) => {
      const runId = ownedRunId(request, response, scope);

      if (!runId) {
        return;
      }

      const pending = engine.getSuspended(runId, scope.sessionId);

      if (pending) {
        response.json(withRevision(scope.sessionId, liveRun(pending)));
        return;
      }

      // Refresh after getSuspended(), which may
      // expire an overdue pending execution.
      const row = repository.getExecution(scope.sessionId, runId);

      if (!row) {
        missingRun(response);
        return;
      }

      response.json(withRevision(scope.sessionId, persistedRun(row)));
    }),
  );

  router.post(
    "/runs/:runId/cancel",
    authorized((request, response, scope) => {
      const runId = ownedRunId(request, response, scope);

      if (!runId) {
        return;
      }

      if (!cancelSchema.safeParse(request.body ?? {}).success) {
        invalidInput(response);
        return;
      }

      const result = engine.cancelSuspended(runId, scope.sessionId);

      if (!result) {
        conflict(response);
        return;
      }

      response.json(withRevision(scope.sessionId, liveRun(result)));
    }),
  );

  router.get(
    "/runs/:runId/approvals",
    authorized((request, response, scope) => {
      const runId = ownedRunId(request, response, scope);

      if (!runId) {
        return;
      }

      // Reconcile expiration before reading history.
      const pending = engine.getSuspended(
        runId,
        scope.sessionId,
      )?.pendingApproval;

      const approvals = repository
        .listApprovals(scope.sessionId, runId)
        .map((row) => ({
          id: row.id,
          toolId: row.tool_id,
          policyId: row.policy_id,
          status: row.status,
          requestedAt: row.requested_at,
          expiresAt: row.expires_at,
          resolvedAt: row.resolved_at,

          impact: {
            refundCents: row.refund_cents,
            affectedRecordCount: row.affected_record_count,
            recipientCount: row.recipient_count,
          },

          ...(pending && pending.id === row.id
            ? {
                arguments: pending.arguments,
                reason: pending.reason ?? null,
              }
            : {}),
        }));

      response.json({ approvals });
    }),
  );

  router.post(
    "/runs/:runId/approvals/:approvalId",
    authorized((request, response, scope) => {
      const runId = ownedRunId(request, response, scope);

      if (!runId) {
        return;
      }

      const approvalId = identifierSchema.safeParse(request.params.approvalId);

      const parsed = approvalSchema.safeParse(request.body);

      if (!approvalId.success || !parsed.success) {
        invalidInput(response);
        return;
      }

      const pending = engine.getSuspended(
        runId,
        scope.sessionId,
      )?.pendingApproval;

      if (!pending || pending.id !== approvalId.data) {
        conflict(response);
        return;
      }

      if (
        parsed.data.decision === ApprovalDecision.APPROVE &&
        !scope.allowedToolIds.has(pending.toolName)
      ) {
        fail(
          response,
          403,
          "TOOL_NOT_AUTHORIZED",
          "The pending tool is not authorized.",
        );

        return;
      }

      const result =
        parsed.data.decision === ApprovalDecision.APPROVE
          ? engine.approve(runId, scope.sessionId, approvalId.data)
          : engine.veto(runId, scope.sessionId, approvalId.data);

      if (!result) {
        conflict(response);
        return;
      }

      response.json(withRevision(scope.sessionId, liveRun(result)));
    }),
  );

  router.get(
    "/runs/:runId/audit",
    authorized((request, response, scope) => {
      const runId = ownedRunId(request, response, scope);

      if (!runId) {
        return;
      }

      const afterEventId = integerQuery(
        request.query.afterEventId,
        0,
        0,
        Number.MAX_SAFE_INTEGER,
      );

      const limit = integerQuery(
        request.query.limit,
        100,
        1,
        MAX_EVENT_PAGE_SIZE,
      );

      if (afterEventId === null || limit === null) {
        invalidInput(response);
        return;
      }

      const events = repository
        .listEvents(scope.sessionId, runId, afterEventId, limit)
        .map((event) => ({
          runId: event.runId,
          eventId: event.eventId,
          eventType: event.eventType,
          payload: event.payload,
          occurredAt: event.occurredAt,
        }));

      response.json({
        events,

        nextCursor: events.at(-1)?.eventId ?? afterEventId,
      });
    }),
  );

  router.get(
    "/catalog",
    authorized((_request, response, scope) => {
      const tools = [...scope.allowedToolIds]
        .map((id) => registry.describe(id))
        .filter((tool) => tool !== undefined);

      response.json({
        returnedCount: tools.length,
        tools,
      });
    }),
  );

  router.get(
    "/policies",
    authorized((_request, response) => {
      response.json({
        thresholds: POLICY_THRESHOLDS,

        rules: {
          readOperations: "ALLOW_IF_AUTHORIZED",

          refunds: "APPROVAL_ABOVE_THRESHOLD",

          updates: "APPROVAL_ABOVE_THRESHOLD",

          deletions: "ALWAYS_REQUIRE_APPROVAL",

          notifications: "APPROVAL_ABOVE_THRESHOLD",

          cumulativeImpact: true,
        },

        limits: EXECUTION_LIMITS,
      });
    }),
  );

  return {
    router,

    get subscriberCount(): number {
      return streaming.subscriberCount;
    },

    dispose(): void {
      if (disposed) {
        return;
      }

      disposed = true;
      streaming.dispose();
    },
  };
}
