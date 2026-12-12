import {
  ExecutionStatus,
  ExecutionErrorCode,
} from "../execution/execution.types.js";

import { assertTransition } from "../execution/execution-state.js";

import { ApprovalStatus } from "../governance/approval.types.js";

import { ExecutionEventType } from "./execution-events.js";

import type { ExecutionRepository } from "./execution-repository.js";

export interface StartupRecoveryResult {
  readonly recoveredExecutions: number;
  readonly expiredApprovals: number;
}

export function recoverInterruptedExecutions(
  repository: ExecutionRepository,
): StartupRecoveryResult {
  return repository.transaction(() => {
    const db = repository.database.connection;

    const recoveredAt = new Date().toISOString();

    let expiredApprovals = 0;

    const interrupted = db
      .prepare(
        `
      SELECT id, session_id, status
      FROM executions
      WHERE status IN (
        'CREATED',
        'RUNNING',
        'AWAITING_APPROVAL'
      )
      ORDER BY created_at, id
    `,
      )
      .all();

    const updateExecution = db.prepare(`
      UPDATE executions
      SET
        status = 'FAILED',
        completed_at = ?,
        error_code = ?,
        error_message = ?,
        result_metadata_json = NULL
      WHERE
        session_id = ?
        AND id = ?
        AND status = ?
    `);

    const findPendingApprovals = db.prepare(`
      SELECT id
      FROM approvals
      WHERE
        session_id = ?
        AND run_id = ?
        AND status = 'PENDING'
    `);

    const expireApproval = db.prepare(`
      UPDATE approvals
      SET
        status = 'EXPIRED',
        resolved_at = ?
      WHERE
        session_id = ?
        AND run_id = ?
        AND id = ?
        AND status = 'PENDING'
    `);

    for (const execution of interrupted) {
      const sessionId = String(execution.session_id);

      const runId = String(execution.id);

      const previousStatus = execution.status as ExecutionStatus;

      assertTransition(previousStatus, ExecutionStatus.FAILED);

      const updated = updateExecution.run(
        recoveredAt,

        ExecutionErrorCode.RUNTIME_ERROR,

        "Execution interrupted by server restart.",

        sessionId,

        runId,

        previousStatus,
      );

      if (Number(updated.changes) !== 1) {
        throw new Error("Interrupted execution recovery failed");
      }

      const pending = findPendingApprovals.all(sessionId, runId);

      for (const approval of pending) {
        const approvalId = String(approval.id);

        const expired = expireApproval.run(
          recoveredAt,
          sessionId,
          runId,
          approvalId,
        );

        if (Number(expired.changes) !== 1) {
          throw new Error("Interrupted approval recovery failed");
        }

        repository.appendEvent(
          sessionId,
          runId,
          ExecutionEventType.APPROVAL_RESOLVED,
          {
            approvalId,

            status: ApprovalStatus.EXPIRED,
          },
        );

        expiredApprovals += 1;
      }

      repository.appendEvent(
        sessionId,
        runId,
        ExecutionEventType.STATE_CHANGED,
        {
          previousStatus,

          status: ExecutionStatus.FAILED,

          errorCode: ExecutionErrorCode.RUNTIME_ERROR,
        },
      );
    }

    // Defensive cleanup for inconsistent historical
    // records containing pending approvals on
    // already terminal executions.
    const orphanedApprovals = db
      .prepare(
        `
      SELECT
        approvals.id,
        approvals.session_id,
        approvals.run_id
      FROM approvals
      INNER JOIN executions
        ON executions.id = approvals.run_id
        AND executions.session_id =
          approvals.session_id
      WHERE
        approvals.status = 'PENDING'
        AND executions.status NOT IN (
          'CREATED',
          'RUNNING',
          'AWAITING_APPROVAL'
        )
      ORDER BY
        approvals.requested_at,
        approvals.id
    `,
      )
      .all();

    for (const approval of orphanedApprovals) {
      const sessionId = String(approval.session_id);

      const runId = String(approval.run_id);

      const approvalId = String(approval.id);

      const expired = expireApproval.run(
        recoveredAt,
        sessionId,
        runId,
        approvalId,
      );

      if (Number(expired.changes) !== 1) {
        throw new Error("Orphaned approval recovery failed");
      }

      repository.appendEvent(
        sessionId,
        runId,
        ExecutionEventType.APPROVAL_RESOLVED,
        {
          approvalId,

          status: ApprovalStatus.EXPIRED,
        },
      );

      expiredApprovals += 1;
    }

    return Object.freeze({
      recoveredExecutions: interrupted.length,

      expiredApprovals,
    });
  });
}
