import { createHash } from "node:crypto";

import {
  ExecutionStatus,
  type ExecutionSnapshot,
  type JsonValue,
} from "../execution/execution.types.js";

import {
  assertTransition,
  isTerminalStatus,
} from "../execution/execution-state.js";

import {
  ApprovalStatus,
  type BoundApproval,
  type ImmutableJsonValue,
} from "../governance/approval.types.js";

import {
  ExecutionEventType,
  MAX_EVENT_PAGE_SIZE,
  validateEventPayload,
  type ExecutionEvent,
} from "./execution-events.js";

import type { PolicyDecision } from "../governance/policy.types.js";

import type { SqliteDatabase } from "./sqlite-database.js";

export function argumentDigest(value: ImmutableJsonValue): string {
  const serialized = JSON.stringify(value, (_key, entry: unknown) => {
    if (entry !== null && typeof entry === "object" && !Array.isArray(entry)) {
      return Object.fromEntries(
        Object.entries(entry).sort(([left], [right]) =>
          left < right ? -1 : left > right ? 1 : 0,
        ),
      );
    }

    return entry;
  });

  return createHash("sha256").update(serialized).digest("hex");
}

function metadata(value: ImmutableJsonValue): JsonValue {
  if (value === null) {
    return { type: "null" };
  }

  if (Array.isArray(value)) {
    return {
      type: "array",
      length: value.length,
    };
  }

  if (typeof value === "object") {
    return {
      type: "object",
      fieldCount: Object.keys(value).length,
    };
  }

  return {
    type: typeof value,
  };
}

export class ExecutionRepository {
  constructor(readonly database: SqliteDatabase) {}

  transaction<T>(operation: () => T): T {
    const db = this.database.connection;

    db.exec("BEGIN IMMEDIATE");

    try {
      const result = operation();

      db.exec("COMMIT");

      return result;
    } catch (error) {
      db.exec("ROLLBACK");

      throw error;
    }
  }

  getExecution(sessionId: string, runId: string) {
    return this.database.connection
      .prepare(
        `
        SELECT *
        FROM executions
        WHERE session_id = ? AND id = ?
      `,
      )
      .get(sessionId, runId);
  }

  listApprovals(sessionId: string, runId: string) {
    return this.database.connection
      .prepare(
        `
        SELECT *
        FROM approvals
        WHERE session_id = ? AND run_id = ?
        ORDER BY requested_at, id
      `,
      )
      .all(sessionId, runId);
  }

  assertRunning(sessionId: string, runId: string): void {
    const execution = this.getExecution(sessionId, runId);

    if (execution?.status !== ExecutionStatus.RUNNING) {
      throw new Error("Persistent execution is not running");
    }
  }

  save(snapshot: ExecutionSnapshot): void {
    this.transaction(() => {
      const db = this.database.connection;

      const current = this.getExecution(snapshot.sessionId, snapshot.id);

      if (!current) {
        if (snapshot.status !== ExecutionStatus.CREATED) {
          throw new Error("Execution must be created before transition");
        }

        db.prepare(
          `
          INSERT INTO executions (
            id,
            session_id,
            status,
            created_at,
            connection_id
          )
          VALUES (?, ?, ?, ?, ?)
        `,
        ).run(
          snapshot.id,
          snapshot.sessionId,
          snapshot.status,
          snapshot.createdAt,
          snapshot.connectionId ?? null,
        );
      } else {
        assertTransition(current.status as ExecutionStatus, snapshot.status);

        const updated = db
          .prepare(
            `
          UPDATE executions
          SET
            status = ?,
            started_at = ?,
            completed_at = ?,
            result_metadata_json = ?,
            error_code = ?,
            error_message = ?
          WHERE
            session_id = ?
            AND id = ?
            AND status = ?
        `,
          )
          .run(
            snapshot.status,
            snapshot.startedAt,
            snapshot.completedAt,
            snapshot.status === ExecutionStatus.COMPLETED
              ? JSON.stringify(metadata(snapshot.result))
              : null,
            snapshot.error?.code ?? null,
            snapshot.error ? `Execution ended: ${snapshot.error.code}` : null,
            snapshot.sessionId,
            snapshot.id,
            current.status as string,
          );

        if (Number(updated.changes) !== 1) {
          throw new Error("Execution transition was not applied");
        }
      }

      if (snapshot.status === ExecutionStatus.AWAITING_APPROVAL) {
        this.#insertApproval(snapshot);
      } else if (snapshot.pendingApproval) {
        throw new Error("Unexpected pending approval metadata");
      }

      if (isTerminalStatus(snapshot.status)) {
        this.#closePendingApproval(snapshot);
      }

      this.appendEvent(
        snapshot.sessionId,
        snapshot.id,
        "execution.state_changed",
        {
          previousStatus: current ? String(current.status) : null,

          status: snapshot.status,

          errorCode: snapshot.error?.code ?? null,
        },
      );
    });
  }

  acceptApproval(approval: BoundApproval): void {
    if (
      approval.status !== ApprovalStatus.APPROVED ||
      approval.resolvedAt === null
    ) {
      throw new Error("Approval has not been accepted by governance");
    }

    this.transaction(() => {
      const db = this.database.connection;

      const execution = this.getExecution(approval.sessionId, approval.runId);

      if (execution?.status !== ExecutionStatus.AWAITING_APPROVAL) {
        throw new Error("Execution is not awaiting approval");
      }

      const updated = db
        .prepare(
          `
        UPDATE approvals
        SET
          status = 'APPROVED',
          resolved_at = ?
        WHERE
          session_id = ?
          AND run_id = ?
          AND id = ?
          AND status = 'PENDING'
          AND tool_id = ?
          AND policy_id = ?
          AND arguments_digest = ?
          AND refund_cents = ?
          AND affected_record_count = ?
          AND recipient_count = ?
      `,
        )
        .run(
          approval.resolvedAt,
          approval.sessionId,
          approval.runId,
          approval.id,
          approval.toolId,
          approval.policyId,
          argumentDigest(approval.arguments),
          approval.impact.refundCents,
          approval.impact.affectedRecordIds.length,
          approval.impact.recipientCount,
        );

      if (Number(updated.changes) !== 1) {
        throw new Error("Approval binding is invalid or already consumed");
      }

      const resumed = db
        .prepare(
          `
        UPDATE executions
        SET status = 'RUNNING'
        WHERE
          session_id = ?
          AND id = ?
          AND status = 'AWAITING_APPROVAL'
      `,
        )
        .run(approval.sessionId, approval.runId);

      if (Number(resumed.changes) !== 1) {
        throw new Error("Execution could not be resumed");
      }

      this.appendEvent(
        approval.sessionId,
        approval.runId,
        "approval.resolved",
        {
          approvalId: approval.id,
          status: ApprovalStatus.APPROVED,
        },
      );

      this.appendEvent(
        approval.sessionId,
        approval.runId,
        "execution.state_changed",
        {
          previousStatus: ExecutionStatus.AWAITING_APPROVAL,
          status: ExecutionStatus.RUNNING,
        },
      );
    });
  }

  recordPolicy(
    sessionId: string,
    runId: string,
    toolId: string,
    stage: "dispatch" | "revalidation",
    decision: PolicyDecision,
  ): void {
    this.transaction(() => {
      this.assertRunning(sessionId, runId);

      if (stage === "dispatch") {
        this.appendEvent(sessionId, runId, ExecutionEventType.TOOL_CALLED, {
          toolId,
        });
      }

      this.appendEvent(sessionId, runId, ExecutionEventType.POLICY_EVALUATED, {
        toolId,
        stage,
        decision: decision.decision,
        policyId: decision.policyId,
        refundCents: decision.impact?.refundCents ?? null,
        affectedRecordCount: decision.impact?.affectedRecordIds.length ?? null,
        recipientCount: decision.impact?.recipientCount ?? null,
      });

      if (decision.decision === "DENY") {
        this.appendEvent(sessionId, runId, ExecutionEventType.TOOL_BLOCKED, {
          toolId,
          policyId: decision.policyId,
          stage,
        });
      }
    });
  }

  listEvents(
    sessionId: string,
    runId: string,
    afterEventId = 0,
    limit = MAX_EVENT_PAGE_SIZE,
  ): readonly ExecutionEvent[] {
    if (!Number.isSafeInteger(afterEventId) || afterEventId < 0) {
      throw new Error("Invalid event cursor");
    }

    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > MAX_EVENT_PAGE_SIZE
    ) {
      throw new Error("Invalid event page size");
    }

    const rows = this.database.connection
      .prepare(
        `
      SELECT
        session_id,
        run_id,
        event_id,
        event_type,
        payload_json,
        occurred_at
      FROM audit_events
      WHERE
        session_id = ?
        AND run_id = ?
        AND event_id > ?
      ORDER BY event_id ASC
      LIMIT ?
    `,
      )
      .all(sessionId, runId, afterEventId, limit);

    return Object.freeze(
      rows.map((row) =>
        Object.freeze({
          sessionId: String(row.session_id),
          runId: String(row.run_id),
          eventId: Number(row.event_id),
          eventType: String(row.event_type) as ExecutionEventType,
          payload: validateEventPayload(
            String(row.event_type),
            JSON.parse(String(row.payload_json)),
          ),
          occurredAt: String(row.occurred_at),
        }),
      ),
    );
  }

  // Trusted internal method.
  // Call inside the transaction that owns the event.
  appendEvent(
    sessionId: string,
    runId: string,
    eventType: string,
    payload: JsonValue,
  ): void {
    const safePayload = validateEventPayload(eventType, payload);
    this.database.connection
      .prepare(
        `
      INSERT INTO audit_events (
        session_id,
        run_id,
        event_id,
        event_type,
        payload_json,
        occurred_at
      )
      SELECT
        ?,
        ?,
        COALESCE(MAX(event_id), 0) + 1,
        ?,
        ?,
        ?
      FROM audit_events
      WHERE session_id = ? AND run_id = ?
    `,
      )
      .run(
        sessionId,
        runId,
        eventType,
        JSON.stringify(safePayload),
        new Date().toISOString(),
        sessionId,
        runId,
      );
  }

  #insertApproval(snapshot: ExecutionSnapshot): void {
    const approval = snapshot.pendingApproval;

    if (
      !approval ||
      approval.sessionId !== snapshot.sessionId ||
      approval.runId !== snapshot.id ||
      !approval.policyId ||
      !approval.expiresAt ||
      !approval.impact
    ) {
      throw new Error("Incomplete persistent approval binding");
    }

    this.database.connection
      .prepare(
        `
      INSERT INTO approvals (
        id,
        session_id,
        run_id,
        tool_id,
        policy_id,
        reason,
        arguments_metadata_json,
        arguments_digest,
        refund_cents,
        affected_record_count,
        recipient_count,
        status,
        requested_at,
        expires_at
      )
      VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, 'PENDING', ?, ?
      )
    `,
      )
      .run(
        approval.id,
        snapshot.sessionId,
        snapshot.id,
        approval.toolName,
        approval.policyId,
        `Approval required: ${approval.policyId}`,
        JSON.stringify(metadata(approval.arguments)),
        argumentDigest(approval.arguments),
        approval.impact.refundCents,
        approval.impact.affectedRecordIds.length,
        approval.impact.recipientCount,
        approval.requestedAt,
        approval.expiresAt,
      );

    this.appendEvent(snapshot.sessionId, snapshot.id, "approval.requested", {
      approvalId: approval.id,
      toolId: approval.toolName,
      policyId: approval.policyId,
      refundCents: approval.impact.refundCents,
      affectedRecordCount: approval.impact.affectedRecordIds.length,
      recipientCount: approval.impact.recipientCount,
    });
  }

  #closePendingApproval(snapshot: ExecutionSnapshot): void {
    const db = this.database.connection;

    const pending = db
      .prepare(
        `
      SELECT id
      FROM approvals
      WHERE
        session_id = ?
        AND run_id = ?
        AND status = 'PENDING'
    `,
      )
      .get(snapshot.sessionId, snapshot.id);

    if (!pending) {
      return;
    }

    const status =
      snapshot.status === ExecutionStatus.VETOED
        ? ApprovalStatus.VETOED
        : snapshot.status === ExecutionStatus.TIMED_OUT
          ? ApprovalStatus.EXPIRED
          : ApprovalStatus.CANCELLED;

    db.prepare(
      `
      UPDATE approvals
      SET status = ?, resolved_at = ?
      WHERE
        session_id = ?
        AND run_id = ?
        AND id = ?
        AND status = 'PENDING'
    `,
    ).run(
      status,
      snapshot.completedAt,
      snapshot.sessionId,
      snapshot.id,
      pending.id as string,
    );

    this.appendEvent(snapshot.sessionId, snapshot.id, "approval.resolved", {
      approvalId: String(pending.id),
      status,
    });
  }
}
