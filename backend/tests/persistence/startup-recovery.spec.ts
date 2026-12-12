import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { mkdtempSync, rmSync } from "node:fs";

import { tmpdir } from "node:os";

import { join } from "node:path";

import {
  ExecutionStatus as Status,
  ExecutionErrorCode as ErrorCode,
  type ExecutionStatus,
} from "../../src/execution/execution.types.js";

import { SqliteDatabase } from "../../src/persistence/sqlite-database.js";

import { ExecutionRepository } from "../../src/persistence/execution-repository.js";

import { recoverInterruptedExecutions } from "../../src/persistence/startup-recovery.js";

import { createPersistentExecutionEngine } from "../../src/persistence/persistent-execution-engine.js";

import { ExecutionEventType as Event } from "../../src/persistence/execution-events.js";

const SESSION = "recovery-session";

const CREATED_AT = "2026-12-12T00:00:00.000Z";

const EXPIRES_AT = "2099-01-01T00:00:00.000Z";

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

describe("Interrupted execution recovery", () => {
  let database: SqliteDatabase;

  let repository: ExecutionRepository;

  beforeEach(() => {
    database = new SqliteDatabase({
      path: ":memory:",
    });

    repository = new ExecutionRepository(database);
  });

  afterEach(() => {
    database.close();
  });

  function insertRun(
    runId: string,
    status: ExecutionStatus,
    sessionId = SESSION,
  ): void {
    const terminal = status === Status.COMPLETED;

    database.connection
      .prepare(
        `
      INSERT INTO executions (
        id,
        session_id,
        status,
        created_at,
        started_at,
        completed_at
      )
      VALUES (?, ?, ?, ?, ?, ?)
    `,
      )
      .run(
        runId,
        sessionId,
        status,
        CREATED_AT,
        status === Status.CREATED ? null : CREATED_AT,
        terminal ? CREATED_AT : null,
      );
  }

  function insertApproval(
    runId: string,
    approvalId = "approval-1",
    status = "PENDING",
    sessionId = SESSION,
  ): void {
    database.connection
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
        status,
        requested_at,
        expires_at,
        resolved_at
      )
      VALUES (
        ?, ?, ?,
        'billing.issue_refund',
        'policy.refund_approval',
        'Approval required',
        '{}',
        ?,
        450000,
        ?, ?, ?, ?
      )
    `,
      )
      .run(
        approvalId,
        sessionId,
        runId,
        "a".repeat(64),
        status,
        CREATED_AT,
        EXPIRES_AT,
        status === "PENDING" ? null : CREATED_AT,
      );
  }

  it("does not change an empty database", () => {
    expect(recoverInterruptedExecutions(repository)).toEqual({
      recoveredExecutions: 0,
      expiredApprovals: 0,
    });
  });

  it.each([Status.CREATED, Status.RUNNING, Status.AWAITING_APPROVAL])(
    "marks an orphaned %s execution as failed",
    (status) => {
      insertRun("run-1", status);

      expect(recoverInterruptedExecutions(repository)).toEqual({
        recoveredExecutions: 1,
        expiredApprovals: 0,
      });

      expect(repository.getExecution(SESSION, "run-1")).toMatchObject({
        status: Status.FAILED,

        completed_at: expect.any(String),

        error_code: ErrorCode.RUNTIME_ERROR,

        error_message: "Execution interrupted by server restart.",
      });

      expect(repository.listEvents(SESSION, "run-1")).toMatchObject([
        {
          eventId: 1,

          eventType: Event.STATE_CHANGED,

          payload: {
            previousStatus: status,
            status: Status.FAILED,
            errorCode: ErrorCode.RUNTIME_ERROR,
          },
        },
      ]);
    },
  );

  it("expires pending approvals even when their original deadline is in the future", () => {
    insertRun("run-1", Status.AWAITING_APPROVAL);

    insertApproval("run-1");

    expect(recoverInterruptedExecutions(repository)).toEqual({
      recoveredExecutions: 1,
      expiredApprovals: 1,
    });

    expect(repository.listApprovals(SESSION, "run-1")).toMatchObject([
      {
        status: "EXPIRED",

        resolved_at: expect.any(String),
      },
    ]);
  });

  it("preserves completed executions and resolved approvals", () => {
    insertRun("completed-run", Status.COMPLETED);

    insertApproval("completed-run", "approval-1", "APPROVED");

    const before = repository.getExecution(SESSION, "completed-run");

    const approvalsBefore = repository.listApprovals(SESSION, "completed-run");

    expect(recoverInterruptedExecutions(repository)).toEqual({
      recoveredExecutions: 0,
      expiredApprovals: 0,
    });

    expect(repository.getExecution(SESSION, "completed-run")).toEqual(before);

    expect(repository.listApprovals(SESSION, "completed-run")).toEqual(
      approvalsBefore,
    );
  });

  it("preserves resolved approvals belonging to interrupted executions", () => {
    insertRun("run-1", Status.AWAITING_APPROVAL);

    insertApproval("run-1", "previous-approval", "APPROVED");

    insertApproval("run-1", "pending-approval");

    const before = repository
      .listApprovals(SESSION, "run-1")
      .find((approval) => approval.id === "previous-approval");

    recoverInterruptedExecutions(repository);

    const after = repository.listApprovals(SESSION, "run-1");

    expect(
      after.find((approval) => approval.id === "previous-approval"),
    ).toEqual(before);

    expect(
      after.find((approval) => approval.id === "pending-approval")?.status,
    ).toBe("EXPIRED");
  });

  it("continues existing event sequences during recovery", () => {
    insertRun("run-1", Status.AWAITING_APPROVAL);

    insertApproval("run-1");

    repository.transaction(() => {
      repository.appendEvent(SESSION, "run-1", Event.STATE_CHANGED, {
        previousStatus: Status.RUNNING,
        status: Status.AWAITING_APPROVAL,
      });
    });

    recoverInterruptedExecutions(repository);

    const events = repository.listEvents(SESSION, "run-1");

    expect(events.map((event) => event.eventId)).toEqual([1, 2, 3]);

    expect(events[1]).toMatchObject({
      eventType: Event.APPROVAL_RESOLVED,

      payload: {
        approvalId: "approval-1",
        status: "EXPIRED",
      },
    });

    expect(events[2]).toMatchObject({
      eventType: Event.STATE_CHANGED,

      payload: {
        previousStatus: Status.AWAITING_APPROVAL,
        status: Status.FAILED,
      },
    });
  });

  it("does not generate duplicate evidence on repeated recovery", () => {
    insertRun("run-1", Status.AWAITING_APPROVAL);

    insertApproval("run-1");

    recoverInterruptedExecutions(repository);

    const before = repository.listEvents(SESSION, "run-1");

    expect(recoverInterruptedExecutions(repository)).toEqual({
      recoveredExecutions: 0,
      expiredApprovals: 0,
    });

    expect(repository.listEvents(SESSION, "run-1")).toEqual(before);
  });

  it("recovers multiple sessions without mixing their event histories", () => {
    insertRun("run-a", Status.AWAITING_APPROVAL, "session-a");

    insertRun("run-b", Status.AWAITING_APPROVAL, "session-b");

    insertApproval("run-a", "approval-a", "PENDING", "session-a");

    insertApproval("run-b", "approval-b", "PENDING", "session-b");

    expect(recoverInterruptedExecutions(repository)).toEqual({
      recoveredExecutions: 2,
      expiredApprovals: 2,
    });

    expect(repository.listEvents("session-a", "run-b")).toEqual([]);

    expect(repository.listApprovals("session-a", "run-a")[0]?.status).toBe(
      "EXPIRED",
    );

    expect(repository.listApprovals("session-b", "run-b")[0]?.status).toBe(
      "EXPIRED",
    );
  });

  it("expires inconsistent pending approvals on terminal executions", () => {
    insertRun("run-1", Status.COMPLETED);

    insertApproval("run-1");

    expect(recoverInterruptedExecutions(repository)).toEqual({
      recoveredExecutions: 0,
      expiredApprovals: 1,
    });

    expect(repository.getExecution(SESSION, "run-1")?.status).toBe(
      Status.COMPLETED,
    );

    expect(repository.listApprovals(SESSION, "run-1")[0]?.status).toBe(
      "EXPIRED",
    );
  });

  it("rolls back recovery when durable audit evidence cannot be inserted", () => {
    insertRun("run-1", Status.AWAITING_APPROVAL);

    insertApproval("run-1");

    database.connection.exec(`
      CREATE TRIGGER reject_recovery_event
      BEFORE INSERT ON audit_events
      WHEN NEW.event_type =
        'execution.state_changed'
      BEGIN
        SELECT RAISE(
          ABORT,
          'Injected recovery failure'
        );
      END;
    `);

    expect(() => recoverInterruptedExecutions(repository)).toThrow();

    expect(repository.getExecution(SESSION, "run-1")?.status).toBe(
      Status.AWAITING_APPROVAL,
    );

    expect(repository.listApprovals(SESSION, "run-1")[0]?.status).toBe(
      "PENDING",
    );

    expect(repository.listEvents(SESSION, "run-1")).toEqual([]);
  });

  it("prevents persistent engine initialization when startup recovery fails", () => {
    insertRun("run-1", Status.RUNNING);

    database.connection.exec(`
      CREATE TRIGGER reject_startup_recovery
      BEFORE INSERT ON audit_events
      BEGIN
        SELECT RAISE(
          ABORT,
          'Injected startup failure'
        );
      END;
    `);

    expect(() => createPersistentExecutionEngine(database)).toThrow();

    expect(repository.getExecution(SESSION, "run-1")?.status).toBe(
      Status.RUNNING,
    );
  });
});

describe("Persistent execution restart", () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "vetobox-recovery-"));
  });

  afterEach(() => {
    rmSync(directory, {
      recursive: true,
      force: true,
    });
  });

  it("recovers abandoned file-backed executions before accepting new work", async () => {
    const path = join(directory, "vetobox.sqlite");

    const first = new SqliteDatabase({
      path,
    });

    try {
      first.connection
        .prepare(
          `
        INSERT INTO executions (
          id,
          session_id,
          status,
          created_at,
          started_at
        )
        VALUES (
          'abandoned-run',
          ?,
          'RUNNING',
          ?,
          ?
        )
      `,
        )
        .run(SESSION, CREATED_AT, CREATED_AT);
    } finally {
      first.close();
    }

    const second = new SqliteDatabase({
      path,
    });

    const { engine, repository, recovery } =
      createPersistentExecutionEngine(second);

    try {
      expect(recovery).toEqual({
        recoveredExecutions: 1,
        expiredApprovals: 0,
      });

      expect(repository.getExecution(SESSION, "abandoned-run")?.status).toBe(
        Status.FAILED,
      );

      const result = await engine.execute({
        sessionId: SESSION,
        code: "return 42;",
      });

      expect(result.status).toBe(Status.COMPLETED);
    } finally {
      engine.dispose();
      second.close();
    }
  });

  it("cannot approve historical requests after restarting", async () => {
    const path = join(directory, "vetobox.sqlite");

    const first = new SqliteDatabase({
      path,
    });

    const original = createPersistentExecutionEngine(first);

    let runId = "";

    let approvalId = "";

    try {
      const suspended = await original.engine.execute({
        sessionId: SESSION,
        code: REFUND_CODE,
      });

      expect(suspended.status).toBe(Status.AWAITING_APPROVAL);

      runId = suspended.id;

      approvalId = suspended.pendingApproval!.id;

      // Release the original VM normally.
      original.engine.dispose();

      // Reconstruct the durable state left
      // behind by an abrupt process exit.
      first.connection
        .prepare(
          `
        UPDATE executions
        SET
          status = 'AWAITING_APPROVAL',
          completed_at = NULL,
          error_code = NULL,
          error_message = NULL
        WHERE id = ? AND session_id = ?
      `,
        )
        .run(runId, SESSION);

      first.connection
        .prepare(
          `
        UPDATE approvals
        SET
          status = 'PENDING',
          resolved_at = NULL
        WHERE id = ? AND session_id = ?
      `,
        )
        .run(approvalId, SESSION);

      first.connection
        .prepare(
          `
        DELETE FROM audit_events
        WHERE
          session_id = ?
          AND run_id = ?
          AND event_type = 'approval.resolved'
      `,
        )
        .run(SESSION, runId);

      first.connection
        .prepare(
          `
        DELETE FROM audit_events
        WHERE
          session_id = ?
          AND run_id = ?
          AND event_type =
            'execution.state_changed'
          AND json_extract(
            payload_json,
            '$.status'
          ) = 'CANCELLED'
      `,
        )
        .run(SESSION, runId);
    } finally {
      original.engine.dispose();
      first.close();
    }

    const second = new SqliteDatabase({
      path,
    });

    const restarted = createPersistentExecutionEngine(second);

    try {
      expect(restarted.recovery).toEqual({
        recoveredExecutions: 1,
        expiredApprovals: 1,
      });

      expect(restarted.engine.approve(runId, SESSION, approvalId)).toBeNull();

      expect(restarted.engine.getSuspended(runId, SESSION)).toBeNull();

      expect(
        restarted.repository.listApprovals(SESSION, runId)[0]?.status,
      ).toBe("EXPIRED");

      const charge = second.connection
        .prepare(
          `
          SELECT refunded_cents
          FROM demo_charges
          WHERE
            session_id = ?
            AND organization_id = 'ORG-001'
            AND id = 'CHG-002'
        `,
        )
        .get(SESSION);

      expect(charge?.refunded_cents).toBe(0);

      expect(restarted.engine.activeCount).toBe(0);
    } finally {
      restarted.engine.dispose();
      second.close();
    }
  });

  it("preserves committed mutations across database reopening", async () => {
    const path = join(directory, "vetobox.sqlite");

    const first = new SqliteDatabase({
      path,
    });

    const original = createPersistentExecutionEngine(first);

    let runId = "";

    try {
      const suspended = await original.engine.execute({
        sessionId: SESSION,
        code: REFUND_CODE,
      });

      runId = suspended.id;

      const completed = original.engine.approve(
        suspended.id,
        SESSION,
        suspended.pendingApproval!.id,
      );

      expect(completed?.status).toBe(Status.COMPLETED);
    } finally {
      original.engine.dispose();
      first.close();
    }

    const second = new SqliteDatabase({
      path,
    });

    const restarted = createPersistentExecutionEngine(second);

    try {
      expect(restarted.recovery).toEqual({
        recoveredExecutions: 0,
        expiredApprovals: 0,
      });

      expect(restarted.repository.getExecution(SESSION, runId)?.status).toBe(
        Status.COMPLETED,
      );

      expect(
        restarted.repository.listApprovals(SESSION, runId)[0]?.status,
      ).toBe("APPROVED");

      const charge = second.connection
        .prepare(
          `
          SELECT refunded_cents
          FROM demo_charges
          WHERE
            session_id = ?
            AND organization_id = 'ORG-001'
            AND id = 'CHG-002'
        `,
        )
        .get(SESSION);

      expect(charge?.refunded_cents).toBe(450000);
    } finally {
      restarted.engine.dispose();
      second.close();
    }
  });
});
