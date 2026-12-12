import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ExecutionStatus as Status } from "../../src/execution/execution.types.js";

import { ExecutionRun } from "../../src/execution/execution-run.js";

import { SqliteDatabase } from "../../src/persistence/sqlite-database.js";

import {
  argumentDigest,
  ExecutionRepository,
} from "../../src/persistence/execution-repository.js";

import { createPersistentExecutionEngine } from "../../src/persistence/persistent-execution-engine.js";

import type { ExecutionEngine } from "../../src/execution/execution-engine.js";

const SESSION = "persistent-session";

const OTHER_SESSION = "other-session";

function refundCode(amountCents: number): string {
  return `
    return await tools.call(
      "billing.issue_refund",
      {
        chargeId: "CHG-002",
        amountCents: ${amountCents},
        currency: "USD",
        reason: "Confidential refund reason"
      }
    );
  `;
}

describe("Persistent governed execution", () => {
  let database: SqliteDatabase;

  let repository: ExecutionRepository;

  let engine: ExecutionEngine;

  beforeEach(() => {
    database = new SqliteDatabase({
      path: ":memory:",
    });

    const services = createPersistentExecutionEngine(database);

    repository = services.repository;

    engine = services.engine;
  });

  afterEach(() => {
    try {
      engine.dispose();
    } finally {
      database.close();
    }
  });

  function refundedCents(sessionId = SESSION) {
    return database.connection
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
      .get(sessionId)?.refunded_cents;
  }

  function events(runId: string, sessionId = SESSION) {
    return database.connection
      .prepare(
        `
      SELECT
        event_id,
        event_type,
        payload_json
      FROM audit_events
      WHERE session_id = ? AND run_id = ?
      ORDER BY event_id
    `,
      )
      .all(sessionId, runId);
  }

  async function requestRefund(amountCents = 450_000, sessionId = SESSION) {
    return engine.execute({
      sessionId,
      code: refundCode(amountCents),
    });
  }

  it("persists completed execution transitions without raw results", async () => {
    const result = await engine.execute({
      sessionId: SESSION,

      code: `
        return {
          secret: "confidential-result-value"
        };
      `,
    });

    expect(result.status).toBe(Status.COMPLETED);

    const saved = repository.getExecution(SESSION, result.id);

    expect(saved).toMatchObject({
      status: Status.COMPLETED,
      started_at: expect.any(String),
      completed_at: expect.any(String),
    });

    expect(JSON.parse(String(saved?.result_metadata_json))).toEqual({
      type: "object",
      fieldCount: 1,
    });

    expect(JSON.stringify(saved)).not.toContain("confidential-result-value");

    expect(events(result.id)).toHaveLength(3);
  });

  it("persists pending approvals without executing mutations", async () => {
    const result = await requestRefund();

    expect(result.status).toBe(Status.AWAITING_APPROVAL);

    expect(repository.getExecution(SESSION, result.id)?.status).toBe(
      Status.AWAITING_APPROVAL,
    );

    const approvals = repository.listApprovals(SESSION, result.id);

    expect(approvals).toMatchObject([
      {
        id: result.pendingApproval!.id,
        status: "PENDING",
        refund_cents: 450_000,
      },
    ]);

    expect(refundedCents()).toBe(0);

    expect(JSON.stringify(approvals)).not.toContain(
      "Confidential refund reason",
    );

    expect(String(approvals[0]?.arguments_digest)).toHaveLength(64);
  });

  it("persists accepted approval and committed mutation evidence", async () => {
    const suspended = await requestRefund();

    const completed = engine.approve(
      suspended.id,
      SESSION,
      suspended.pendingApproval!.id,
    );

    expect(completed?.status).toBe(Status.COMPLETED);

    expect(refundedCents()).toBe(450_000);

    expect(repository.listApprovals(SESSION, suspended.id)).toMatchObject([
      {
        status: "APPROVED",
        resolved_at: expect.any(String),
      },
    ]);

    expect(repository.getExecution(SESSION, suspended.id)?.status).toBe(
      Status.COMPLETED,
    );

    const mutation = events(suspended.id).find(
      (event) => event.event_type === "mutation.committed",
    );

    expect(mutation).toBeDefined();

    expect(JSON.parse(String(mutation?.payload_json))).toMatchObject({
      toolId: "billing.issue_refund",
      refundCents: 450_000,
    });
  });

  it("persists veto without committing a mutation", async () => {
    const suspended = await requestRefund();

    const result = engine.veto(
      suspended.id,
      SESSION,
      suspended.pendingApproval!.id,
    );

    expect(result?.status).toBe(Status.VETOED);

    expect(repository.getExecution(SESSION, suspended.id)?.status).toBe(
      Status.VETOED,
    );

    expect(repository.listApprovals(SESSION, suspended.id)[0]?.status).toBe(
      "VETOED",
    );

    expect(refundedCents()).toBe(0);

    expect(
      events(suspended.id).some(
        (event) => event.event_type === "mutation.committed",
      ),
    ).toBe(false);
  });

  it("persists cancellation of a pending approval", async () => {
    const suspended = await requestRefund();

    const cancelled = engine.cancelSuspended(suspended.id, SESSION);

    expect(cancelled?.status).toBe(Status.CANCELLED);

    expect(repository.listApprovals(SESSION, suspended.id)[0]?.status).toBe(
      "CANCELLED",
    );

    expect(refundedCents()).toBe(0);
  });

  it("does not allow duplicate approval decisions", async () => {
    const suspended = await requestRefund();

    const approvalId = suspended.pendingApproval!.id;

    engine.approve(suspended.id, SESSION, approvalId);

    expect(engine.approve(suspended.id, SESSION, approvalId)).toBeNull();

    expect(refundedCents()).toBe(450_000);

    expect(
      events(suspended.id).filter(
        (event) => event.event_type === "mutation.committed",
      ),
    ).toHaveLength(1);
  });

  it("retains simulated fixture changes across separate runs", async () => {
    expect((await requestRefund(30_000)).status).toBe(Status.COMPLETED);

    expect((await requestRefund(20_000)).status).toBe(Status.COMPLETED);

    expect(refundedCents()).toBe(50_000);
  });

  it("revalidates current persisted state after suspension", async () => {
    const suspended = await requestRefund();

    expect((await requestRefund(10_000)).status).toBe(Status.COMPLETED);

    const result = engine.approve(
      suspended.id,
      SESSION,
      suspended.pendingApproval!.id,
    );

    expect(result?.status).toBe(Status.DENIED);

    expect(refundedCents()).toBe(10_000);

    // The human accepted the request, but
    // revalidation prevented execution.
    expect(repository.listApprovals(SESSION, suspended.id)[0]?.status).toBe(
      "APPROVED",
    );

    expect(
      events(suspended.id).some(
        (event) => event.event_type === "mutation.committed",
      ),
    ).toBe(false);
  });

  it("isolates executions and fixture mutations by session", async () => {
    const first = await requestRefund(10_000);

    await requestRefund(20_000, OTHER_SESSION);

    expect(refundedCents(SESSION)).toBe(10_000);

    expect(refundedCents(OTHER_SESSION)).toBe(20_000);

    expect(repository.getExecution(OTHER_SESSION, first.id)).toBeUndefined();

    expect(repository.listApprovals(OTHER_SESSION, first.id)).toEqual([]);
  });

  it("rolls back a refund if its audit evidence cannot be inserted", async () => {
    database.connection.exec(`
      CREATE TRIGGER reject_mutation_event
      BEFORE INSERT ON audit_events
      WHEN NEW.event_type = 'mutation.committed'
      BEGIN
        SELECT RAISE(
          ABORT,
          'Injected audit failure'
        );
      END;
    `);

    const result = await requestRefund(10_000);

    expect(result.status).toBe(Status.FAILED);

    expect(refundedCents()).toBe(0);

    expect(repository.getExecution(SESSION, result.id)?.status).toBe(
      Status.FAILED,
    );

    expect(engine.activeCount).toBe(0);
  });

  it("persists approved customer deletions", async () => {
    const suspended = await engine.execute({
      sessionId: SESSION,

      code: `
        return await tools.call(
          "database.delete_records",
          {
            customerIds: [
              "CUS-009",
              "CUS-010"
            ],
            reason: "Remove inactive records"
          }
        );
      `,
    });

    expect(suspended.status).toBe(Status.AWAITING_APPROVAL);

    const result = engine.approve(
      suspended.id,
      SESSION,
      suspended.pendingApproval!.id,
    );

    expect(result?.status).toBe(Status.COMPLETED);

    expect(
      database.connection
        .prepare(
          `
        SELECT COUNT(*) AS count
        FROM demo_customers
        WHERE session_id = ?
          AND organization_id = 'ORG-001'
      `,
        )
        .get(SESSION)?.count,
    ).toBe(18);
  });

  it("persists notifications without retaining arbitrary message content", async () => {
    const code = `
      return await tools.call(
        "email.send_bulk_notification",
        {
          customerIds: ["CUS-001"],
          subject: "Confidential subject",
          message: "Confidential notification"
        }
      );
    `;

    const first = await engine.execute({
      sessionId: SESSION,
      code,
    });

    const second = await engine.execute({
      sessionId: SESSION,
      code,
    });

    expect(first.status).toBe(Status.COMPLETED);

    expect(second.status).toBe(Status.COMPLETED);

    const notifications = database.connection
      .prepare(
        `
        SELECT id, subject, message
        FROM demo_notifications
        WHERE session_id = ?
        ORDER BY id
      `,
      )
      .all(SESSION);

    expect(notifications).toHaveLength(3);

    expect(notifications.map((row) => row.id)).toEqual(
      expect.arrayContaining(["NOTIFICATION-1", "NOTIFICATION-2"]),
    );

    expect(JSON.stringify(notifications)).not.toContain("Confidential");
  });

  it("retains sanitized policy decisions and ordered evidence", async () => {
    const result = await requestRefund(10_000);

    const rows = events(result.id);

    expect(rows.map((row) => row.event_id)).toEqual(
      rows.map((_row, index) => index + 1),
    );

    const policy = rows.find((row) => row.event_type === "policy.evaluated");

    expect(JSON.parse(String(policy?.payload_json))).toMatchObject({
      decision: "ALLOW",
      toolId: "billing.issue_refund",
      refundCents: 10_000,
    });

    expect(JSON.stringify(rows)).not.toContain("Confidential refund reason");
  });
});

describe("Execution repository transition integrity", () => {
  it("rejects invalid persistent state transitions", () => {
    const database = new SqliteDatabase({
      path: ":memory:",
    });

    try {
      const repository = new ExecutionRepository(database);

      const run = new ExecutionRun({
        sessionId: SESSION,
        code: "return 1;",
      });

      repository.save(run.snapshot());

      expect(() =>
        repository.save({
          ...run.snapshot(),
          status: Status.COMPLETED,
          startedAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
          result: 1,
        }),
      ).toThrow("Invalid execution transition");

      expect(repository.getExecution(SESSION, run.id)?.status).toBe(
        Status.CREATED,
      );
    } finally {
      database.close();
    }
  });

  it("produces stable argument digests independent of object key order", () => {
    expect(
      argumentDigest({
        amount: 100,
        nested: {
          b: true,
          a: false,
        },
      }),
    ).toBe(
      argumentDigest({
        nested: {
          a: false,
          b: true,
        },
        amount: 100,
      }),
    );
  });
});
