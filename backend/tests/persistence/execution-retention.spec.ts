import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SqliteDatabase } from "../../src/persistence/sqlite-database.js";

import { ExecutionRepository } from "../../src/persistence/execution-repository.js";

import {
  ExecutionRetention,
  DEFAULT_RETENTION_MS,
  RETENTION_CLEANUP_INTERVAL_MS,
} from "../../src/persistence/execution-retention.js";

import { createPersistentExecutionEngine } from "../../src/persistence/persistent-execution-engine.js";

import { ExecutionEventType as Event } from "../../src/persistence/execution-events.js";

const SESSION = "retention-session";

const OTHER_SESSION = "another-session";

const NOW = Date.parse("2026-12-12T08:00:00.000Z");

const OLD_TIME = new Date(NOW - DEFAULT_RETENTION_MS - 1000).toISOString();

const RECENT_TIME = new Date(NOW - 1000).toISOString();

describe("Execution history retention", () => {
  let database: SqliteDatabase;

  let repository: ExecutionRepository;

  beforeEach(() => {
    database = new SqliteDatabase({
      path: ":memory:",
    });

    repository = new ExecutionRepository(database);
  });

  afterEach(() => {
    vi.useRealTimers();

    database.close();
  });

  function insertRun(
    id: string,
    sessionId = SESSION,
    completedAt = RECENT_TIME,
  ): void {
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
      VALUES (?, ?, 'COMPLETED', ?, ?, ?)
    `,
      )
      .run(id, sessionId, completedAt, completedAt, completedAt);
  }

  function insertActiveRun(
    id: string,
    status: "CREATED" | "RUNNING" | "AWAITING_APPROVAL",
  ): void {
    database.connection
      .prepare(
        `
      INSERT INTO executions (
        id,
        session_id,
        status,
        created_at,
        started_at
      )
      VALUES (?, ?, ?, ?, ?)
    `,
      )
      .run(
        id,
        SESSION,
        status,
        OLD_TIME,
        status === "CREATED" ? null : OLD_TIME,
      );
  }

  function insertApproval(runId: string, status = "APPROVED"): void {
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
        "approval-" + runId,
        SESSION,
        runId,
        "a".repeat(64),
        status,
        OLD_TIME,
        RECENT_TIME,
        status === "PENDING" ? null : OLD_TIME,
      );
  }

  function insertEvent(runId: string): void {
    repository.transaction(() => {
      repository.appendEvent(SESSION, runId, Event.STATE_CHANGED, {
        previousStatus: "RUNNING",
        status: "COMPLETED",
      });
    });
  }

  function createRetention(
    maxExecutionsPerSession = 100,
    maxExecutionsGlobal = 2000,
  ) {
    return new ExecutionRetention(repository, {
      maxExecutionsPerSession,

      maxExecutionsGlobal,

      now: () => NOW,
    });
  }

  it("does not delete anything from an empty database", () => {
    expect(createRetention().cleanup()).toEqual({
      expiredExecutions: 0,
      sessionOverflowExecutions: 0,
      globalOverflowExecutions: 0,
      deletedExecutions: 0,
    });
  });

  it("deletes terminal executions beyond the retention window", () => {
    insertRun("expired", SESSION, OLD_TIME);

    expect(createRetention().cleanup().expiredExecutions).toBe(1);

    expect(repository.getExecution(SESSION, "expired")).toBeUndefined();
  });

  it("preserves recent terminal executions", () => {
    insertRun("recent");

    expect(createRetention().cleanup().deletedExecutions).toBe(0);

    expect(repository.getExecution(SESSION, "recent")).toBeDefined();
  });

  it("removes histories exactly at the expiration boundary", () => {
    insertRun(
      "boundary",
      SESSION,
      new Date(NOW - DEFAULT_RETENTION_MS).toISOString(),
    );

    expect(createRetention().cleanup().expiredExecutions).toBe(1);
  });

  it("cascades execution cleanup to approval and event history", () => {
    insertRun("expired", SESSION, OLD_TIME);

    insertApproval("expired");

    insertEvent("expired");

    createRetention().cleanup();

    expect(repository.listApprovals(SESSION, "expired")).toEqual([]);

    expect(repository.listEvents(SESSION, "expired")).toEqual([]);
  });

  it.each(["CREATED", "RUNNING", "AWAITING_APPROVAL"] as const)(
    "protects active %s executions regardless of age",
    (status) => {
      insertActiveRun("active-run", status);

      expect(createRetention().cleanup().deletedExecutions).toBe(0);

      expect(repository.getExecution(SESSION, "active-run")?.status).toBe(
        status,
      );
    },
  );

  it("protects terminal records with unresolved approvals", () => {
    insertRun("protected", SESSION, OLD_TIME);

    insertApproval("protected", "PENDING");

    expect(createRetention().cleanup().deletedExecutions).toBe(0);

    expect(repository.listApprovals(SESSION, "protected")[0]?.status).toBe(
      "PENDING",
    );
  });

  it("enforces the per-session terminal history limit", () => {
    insertRun("run-1");

    insertRun("run-2");

    insertRun("run-3");

    expect(createRetention(2).cleanup().sessionOverflowExecutions).toBe(1);

    expect(repository.getExecution(SESSION, "run-1")).toBeUndefined();

    expect(repository.getExecution(SESSION, "run-3")).toBeDefined();
  });

  it("applies session limits independently", () => {
    insertRun("session-a-1");

    insertRun("session-a-2");

    insertRun("session-b-1", OTHER_SESSION);

    insertRun("session-b-2", OTHER_SESSION);

    expect(createRetention(1).cleanup().sessionOverflowExecutions).toBe(2);

    expect(repository.getExecution(SESSION, "session-a-2")).toBeDefined();

    expect(repository.getExecution(OTHER_SESSION, "session-b-2")).toBeDefined();

    expect(repository.getExecution(SESSION, "session-b-2")).toBeUndefined();
  });

  it("enforces the global terminal history limit", () => {
    insertRun("run-1");

    insertRun("run-2", OTHER_SESSION);

    insertRun("run-3");

    expect(createRetention(100, 2).cleanup().globalOverflowExecutions).toBe(1);

    expect(repository.getExecution(SESSION, "run-1")).toBeUndefined();
  });

  it("preserves active runs when terminal capacity is exceeded", () => {
    insertActiveRun("active-run", "AWAITING_APPROVAL");

    insertApproval("active-run", "PENDING");

    insertRun("terminal-1");

    insertRun("terminal-2");

    expect(createRetention(1, 1).cleanup().deletedExecutions).toBe(1);

    expect(repository.getExecution(SESSION, "active-run")?.status).toBe(
      "AWAITING_APPROVAL",
    );
  });

  it("preserves event IDs and payloads for retained runs", () => {
    insertRun("expired", SESSION, OLD_TIME);

    insertRun("retained");

    insertEvent("expired");

    insertEvent("retained");

    insertEvent("retained");

    const before = repository.listEvents(SESSION, "retained");

    createRetention().cleanup();

    expect(repository.listEvents(SESSION, "retained")).toEqual(before);

    expect(
      repository
        .listEvents(SESSION, "retained", 1)
        .map((event) => event.eventId),
    ).toEqual([2]);
  });

  it("does not expose retained history to another session", () => {
    insertRun("retained");

    insertApproval("retained");

    insertEvent("retained");

    createRetention().cleanup();

    expect(repository.getExecution(OTHER_SESSION, "retained")).toBeUndefined();

    expect(repository.listApprovals(OTHER_SESSION, "retained")).toEqual([]);

    expect(repository.listEvents(OTHER_SESSION, "retained")).toEqual([]);
  });

  it("is idempotent after successful cleanup", () => {
    insertRun("expired", SESSION, OLD_TIME);

    const retention = createRetention();

    expect(retention.cleanup().deletedExecutions).toBe(1);

    expect(retention.cleanup().deletedExecutions).toBe(0);
  });

  it("rolls back earlier deletions when later cleanup fails", () => {
    insertRun("expired", SESSION, OLD_TIME);

    insertRun("recent-1");

    insertRun("recent-2");

    database.connection.exec(`
      CREATE TRIGGER reject_retention_delete
      BEFORE DELETE ON executions
      WHEN OLD.id = 'recent-1'
      BEGIN
        SELECT RAISE(
          ABORT,
          'Injected retention failure'
        );
      END;
    `);

    expect(() => createRetention(1).cleanup()).toThrow();

    expect(repository.getExecution(SESSION, "expired")).toBeDefined();

    expect(repository.getExecution(SESSION, "recent-1")).toBeDefined();

    expect(repository.getExecution(SESSION, "recent-2")).toBeDefined();
  });

  it.each([0, -1, 1.5, Infinity])(
    "rejects invalid retention limits %s",
    (limit) => {
      expect(() => createRetention(limit)).toThrow(
        "Invalid retention configuration",
      );
    },
  );

  it("rejects an invalid retention clock", () => {
    const retention = new ExecutionRetention(repository, {
      now: () => NaN,
    });

    expect(() => retention.cleanup()).toThrow("Invalid retention clock");
  });

  it("runs retention cleanup automatically at startup", () => {
    insertRun("expired", SESSION, OLD_TIME);

    const services = createPersistentExecutionEngine(database, {
      now: () => NOW,
    });

    try {
      expect(services.startupCleanup.deletedExecutions).toBe(1);

      expect(
        services.repository.getExecution(SESSION, "expired"),
      ).toBeUndefined();
    } finally {
      services.dispose();
    }
  });

  it("runs periodic cleanup and releases its timer on disposal", () => {
    vi.useFakeTimers();

    const services = createPersistentExecutionEngine(database, {
      now: () => NOW,
    });

    try {
      const cleanup = vi.spyOn(services.retention, "cleanup");

      insertRun("expired", SESSION, OLD_TIME);

      services.startRetentionCleanup();

      // Repeated starts must not create
      // additional cleanup timers.
      services.startRetentionCleanup();

      vi.advanceTimersByTime(RETENTION_CLEANUP_INTERVAL_MS);

      expect(cleanup).toHaveBeenCalledTimes(1);

      expect(repository.getExecution(SESSION, "expired")).toBeUndefined();

      services.dispose();

      vi.advanceTimersByTime(RETENTION_CLEANUP_INTERVAL_MS * 2);

      expect(cleanup).toHaveBeenCalledTimes(1);
    } finally {
      services.dispose();
    }
  });

  it("supports stopping and restarting periodic cleanup", () => {
    vi.useFakeTimers();

    const services = createPersistentExecutionEngine(database, {
      now: () => NOW,
    });

    try {
      const cleanup = vi.spyOn(services.retention, "cleanup");

      services.startRetentionCleanup();

      services.stopRetentionCleanup();

      vi.advanceTimersByTime(RETENTION_CLEANUP_INTERVAL_MS);

      expect(cleanup).not.toHaveBeenCalled();

      services.startRetentionCleanup();

      vi.advanceTimersByTime(RETENTION_CLEANUP_INTERVAL_MS);

      expect(cleanup).toHaveBeenCalledTimes(1);
    } finally {
      services.dispose();
    }
  });

  it("preserves committed simulated mutations after execution history cleanup", async () => {
    const services = createPersistentExecutionEngine(database);

    try {
      const result = await services.engine.execute({
        sessionId: SESSION,

        code: `
            return await tools.call(
              "billing.issue_refund",
              {
                chargeId: "CHG-002",
                amountCents: 10000,
                currency: "USD",
                reason: "Partial refund"
              }
            );
          `,
      });

      expect(result.status).toBe("COMPLETED");

      database.connection
        .prepare(
          `
        UPDATE executions
        SET completed_at = ?
        WHERE session_id = ? AND id = ?
      `,
        )
        .run(OLD_TIME, SESSION, result.id);

      expect(createRetention().cleanup().deletedExecutions).toBe(1);

      const charge = database.connection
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

      expect(charge?.refunded_cents).toBe(10000);

      expect(repository.getExecution(SESSION, result.id)).toBeUndefined();
    } finally {
      services.dispose();
    }
  });
});
