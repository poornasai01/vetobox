import { Router, type Request, type Response } from "express";

import { ExecutionStatus } from "../execution/execution.types.js";

import { isTerminalStatus } from "../execution/execution-state.js";

import { MAX_EVENT_PAGE_SIZE } from "../persistence/execution-events.js";

import type { ExecutionRepository } from "../persistence/execution-repository.js";

export const SSE_POLL_INTERVAL_MS = 250;

export const SSE_HEARTBEAT_INTERVAL_MS = 15_000;

export const MAX_SSE_SUBSCRIBERS = 64;

export const MAX_SSE_SUBSCRIBERS_PER_SESSION = 8;

export interface ExecutionEventsRouterOptions {
  readonly repository: ExecutionRepository;

  readonly resolveSessionId: (request: Request) => string | null;

  readonly pollIntervalMs?: number;

  readonly heartbeatIntervalMs?: number;
}

function sendStreamError(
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

function parseCursor(value: string | undefined): number | null {
  if (value === undefined) {
    return 0;
  }

  if (!/^(0|[1-9]\d*)$/.test(value)) {
    return null;
  }

  const cursor = Number(value);

  return Number.isSafeInteger(cursor) ? cursor : null;
}

function eventFrame(
  eventType: string,
  payload: unknown,
  eventId?: number,
): string {
  const id = eventId === undefined ? "" : `id: ${eventId}\n`;

  return id + `event: ${eventType}\n` + `data: ${JSON.stringify(payload)}\n\n`;
}

function validInterval(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0 && value <= 60_000;
}

export function createExecutionEventsRouter(
  options: ExecutionEventsRouterOptions,
) {
  const router = Router();

  const { repository, resolveSessionId } = options;

  const pollInterval = options.pollIntervalMs ?? SSE_POLL_INTERVAL_MS;

  const heartbeatInterval =
    options.heartbeatIntervalMs ?? SSE_HEARTBEAT_INTERVAL_MS;

  if (!validInterval(pollInterval) || !validInterval(heartbeatInterval)) {
    throw new Error("Invalid SSE interval configuration");
  }

  const subscribers = new Set<() => void>();

  const sessionCounts = new Map<string, number>();

  let disposed = false;

  router.get("/:runId/events", (request: Request, response: Response) => {
    if (disposed) {
      sendStreamError(
        response,
        503,
        "SERVICE_UNAVAILABLE",
        "Service unavailable.",
      );

      return;
    }

    const sessionId = resolveSessionId(request);

    if (
      typeof sessionId !== "string" ||
      sessionId.length === 0 ||
      sessionId.length > 128
    ) {
      sendStreamError(response, 401, "UNAUTHORIZED", "Unauthorized.");

      return;
    }

    const runId = request.params.runId;

    if (typeof runId !== "string" || runId.length === 0 || runId.length > 128) {
      sendStreamError(response, 400, "INVALID_INPUT", "Invalid input.");

      return;
    }

    const execution = repository.getExecution(sessionId, runId);

    // Identical response for missing and unowned runs.
    if (!execution) {
      sendStreamError(
        response,
        404,
        "EXECUTION_NOT_FOUND",
        "Execution not found.",
      );

      return;
    }

    const initialCursor = parseCursor(request.get("Last-Event-ID"));

    if (initialCursor === null) {
      sendStreamError(response, 400, "INVALID_CURSOR", "Invalid cursor.");

      return;
    }

    const latest = repository.database.connection
      .prepare(
        `
          SELECT COALESCE(MAX(event_id), 0) AS event_id
          FROM audit_events
          WHERE session_id = ? AND run_id = ?
        `,
      )
      .get(sessionId, runId);

    if (initialCursor > Number(latest?.event_id ?? 0)) {
      sendStreamError(response, 400, "INVALID_CURSOR", "Invalid cursor.");

      return;
    }

    const currentSessionCount = sessionCounts.get(sessionId) ?? 0;

    if (
      subscribers.size >= MAX_SSE_SUBSCRIBERS ||
      currentSessionCount >= MAX_SSE_SUBSCRIBERS_PER_SESSION
    ) {
      sendStreamError(
        response,
        429,
        "SUBSCRIBER_LIMIT_EXCEEDED",
        "Subscriber limit exceeded.",
      );

      return;
    }

    let cursor = initialCursor;

    let closed = false;

    let backpressured = false;

    let pollTimer: ReturnType<typeof setInterval> | undefined;

    let heartbeatTimer: ReturnType<typeof setInterval> | undefined;

    function cleanup(): void {
      if (closed) {
        return;
      }

      closed = true;

      if (pollTimer !== undefined) {
        clearInterval(pollTimer);
      }

      if (heartbeatTimer !== undefined) {
        clearInterval(heartbeatTimer);
      }

      response.off("close", cleanup);
      response.off("error", handleError);
      response.off("drain", handleDrain);

      subscribers.delete(shutdown);

      const count = (sessionCounts.get(sessionId!) ?? 1) - 1;

      if (count <= 0) {
        sessionCounts.delete(sessionId!);
      } else {
        sessionCounts.set(sessionId!, count);
      }
    }

    function shutdown(): void {
      cleanup();

      if (!response.destroyed && !response.writableEnded) {
        response.end();
      }
    }

    function handleError(): void {
      cleanup();

      response.destroy();
    }

    function write(frame: string): boolean {
      if (
        closed ||
        response.destroyed ||
        response.writableEnded ||
        backpressured
      ) {
        return false;
      }

      const writable = response.write(frame);

      if (!writable) {
        backpressured = true;
      }

      return true;
    }

    function pump(): void {
      if (closed) {
        return;
      }

      try {
        if (resolveSessionId(request) !== sessionId) {
          handleError();

          return;
        }

        if (backpressured) {
          return;
        }

        const events = repository.listEvents(
          sessionId!,
          runId as string,
          cursor,
          MAX_EVENT_PAGE_SIZE,
        );

        for (const event of events) {
          const written = write(
            eventFrame(
              event.eventType,
              {
                runId: event.runId,
                eventId: event.eventId,
                eventType: event.eventType,
                payload: event.payload,
                occurredAt: event.occurredAt,
              },
              event.eventId,
            ),
          );

          if (!written) {
            return;
          }

          // A false return from response.write()
          // still means Node accepted the frame.
          cursor = event.eventId;

          if (backpressured) {
            return;
          }
        }

        // A full page may have additional events.
        // Drain the next page before terminal closure.
        if (events.length === MAX_EVENT_PAGE_SIZE) {
          return;
        }

        const current = repository.getExecution(sessionId!, runId as string);

        if (!current) {
          shutdown();

          return;
        }

        if (isTerminalStatus(current.status as ExecutionStatus)) {
          shutdown();
        }
      } catch {
        // Never expose raw database exceptions.
        handleError();
      }
    }

    function handleDrain(): void {
      backpressured = false;

      pump();
    }

    subscribers.add(shutdown);

    sessionCounts.set(sessionId, currentSessionCount + 1);

    response.once("close", cleanup);

    response.once("error", handleError);

    response.on("drain", handleDrain);

    try {
      response.status(200);

      response.set({
        "Content-Type": "text/event-stream; charset=utf-8",

        "Cache-Control": "no-cache, no-store, no-transform",

        "X-Accel-Buffering": "no",

        "X-Content-Type-Options": "nosniff",
      });

      response.flushHeaders();

      write("retry: 1000\n\n");

      if (backpressured) {
        // Initial connection cannot safely buffer
        // additional snapshot data.
        handleError();

        return;
      }

      const pending = repository
        .listApprovals(sessionId, runId)
        .find((approval) => approval.status === "PENDING");

      write(
        eventFrame("execution.snapshot", {
          runId,

          status: execution.status,

          createdAt: execution.created_at,

          startedAt: execution.started_at,

          completedAt: execution.completed_at,

          errorCode: execution.error_code,

          latestEventId: Number(latest?.event_id ?? 0),

          pendingApproval: pending
            ? {
                id: pending.id,

                toolId: pending.tool_id,

                policyId: pending.policy_id,

                refundCents: pending.refund_cents,

                affectedRecordCount: pending.affected_record_count,

                recipientCount: pending.recipient_count,

                requestedAt: pending.requested_at,

                expiresAt: pending.expires_at,
              }
            : null,
        }),
      );

      pollTimer = setInterval(pump, pollInterval);

      pollTimer.unref();

      heartbeatTimer = setInterval(() => {
        if (closed) {
          return;
        }

        // Disconnect stalled clients rather than
        // retaining their resources indefinitely.
        if (backpressured) {
          handleError();

          return;
        }

        try {
          if (resolveSessionId(request) !== sessionId) {
            handleError();

            return;
          }

          write(": heartbeat\n\n");
        } catch {
          handleError();
        }
      }, heartbeatInterval);

      heartbeatTimer.unref();

      pump();
    } catch {
      handleError();
    }
  });

  return {
    router,

    get subscriberCount(): number {
      return subscribers.size;
    },

    dispose(): void {
      if (disposed) {
        return;
      }

      disposed = true;

      for (const shutdown of [...subscribers]) {
        shutdown();
      }
    },
  };
}
