import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { DatabaseSync } from "node:sqlite";

import { SqliteDatabase } from "../../src/persistence/sqlite-database.js";

import {
  CURRENT_SCHEMA_VERSION,
  SCHEMA_MIGRATIONS,
  initializeSchema,
} from "../../src/persistence/schema-migrations.js";

import { DatabaseSync as RawDatabase } from "node:sqlite";

const CREATED_AT = "2026-12-12T06:00:00.000Z";

const EXPIRES_AT = "2026-12-12T06:02:00.000Z";

const DIGEST = "a".repeat(64);

describe("SQLite application schema", () => {
  let database: SqliteDatabase;

  let db: DatabaseSync;

  beforeEach(() => {
    database = new SqliteDatabase({
      path: ":memory:",
    });

    db = database.connection;
  });

  afterEach(() => {
    database.close();
  });

  function insertExecution(id = "run-1", sessionId = "session-a") {
    db.prepare(
      `
      INSERT INTO executions (
        id,
        session_id,
        status,
        created_at
      )
      VALUES (?, ?, 'CREATED', ?)
    `,
    ).run(id, sessionId, CREATED_AT);
  }

  function insertApproval(
    id = "approval-1",
    sessionId = "session-a",
    runId = "run-1",
  ) {
    db.prepare(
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
        expires_at
      )
      VALUES (
        ?, ?, ?,
        'billing.issue_refund',
        'policy.refund_approval',
        'Refund exceeds threshold',
        '{}',
        ?,
        450000,
        'PENDING',
        ?, ?
      )
    `,
    ).run(id, sessionId, runId, DIGEST, CREATED_AT, EXPIRES_AT);
  }

  function insertEvent(eventId = 1, sessionId = "session-a", runId = "run-1") {
    db.prepare(
      `
      INSERT INTO audit_events (
        session_id,
        run_id,
        event_id,
        event_type,
        payload_json,
        occurred_at
      )
      VALUES (
        ?, ?, ?,
        'policy.evaluated',
        '{}',
        ?
      )
    `,
    ).run(sessionId, runId, eventId, CREATED_AT);
  }

  function insertCustomer(
    sessionId = "session-a",
    organizationId = "ORG-001",
    customerId = "CUS-001",
  ) {
    db.prepare(
      `
      INSERT INTO demo_customers (
        session_id,
        organization_id,
        id,
        name,
        email,
        status
      )
      VALUES (
        ?, ?, ?,
        'Demo Customer',
        ?,
        'active'
      )
    `,
    ).run(
      sessionId,
      organizationId,
      customerId,
      `${customerId.toLowerCase()}@example.com`,
    );
  }

  function insertInvoice(
    sessionId = "session-a",
    organizationId = "ORG-001",
    customerId = "CUS-001",
    invoiceId = "INV-001",
  ) {
    db.prepare(
      `
      INSERT INTO demo_invoices (
        session_id,
        organization_id,
        id,
        customer_id,
        amount_cents,
        currency,
        status
      )
      VALUES (
        ?, ?, ?, ?,
        450000,
        'USD',
        'paid'
      )
    `,
    ).run(sessionId, organizationId, invoiceId, customerId);
  }

  function insertCharge(
    chargeId = "CHG-001",
    duplicateOf: string | null = null,
  ) {
    db.prepare(
      `
      INSERT INTO demo_charges (
        session_id,
        organization_id,
        id,
        customer_id,
        invoice_id,
        amount_cents,
        currency,
        duplicate_of,
        refunded_cents
      )
      VALUES (
        'session-a',
        'ORG-001',
        ?,
        'CUS-001',
        'INV-001',
        450000,
        'USD',
        ?,
        0
      )
    `,
    ).run(chargeId, duplicateOf);
  }

  function insertNotification(recipientsJson = '["customer001@example.com"]') {
    db.prepare(
      `
      INSERT INTO demo_notifications (
        session_id,
        organization_id,
        id,
        recipients_json,
        subject,
        message,
        status,
        simulated,
        created_at
      )
      VALUES (
        'session-a',
        'ORG-001',
        'NOTIFICATION-001',
        ?,
        'Account update',
        'Review your account',
        'sent',
        1,
        ?
      )
    `,
    ).run(recipientsJson, CREATED_AT);
  }

  it("initializes application schema version three", () => {
    expect(CURRENT_SCHEMA_VERSION).toBe(3);

    expect(database.schemaVersion).toBe(3);
  });

  it("creates all required application tables", () => {
    const rows = db
      .prepare(
        `
      SELECT name
      FROM sqlite_master
      WHERE type = 'table'
    `,
      )
      .all();

    const names = rows.map((row) => row.name);

    expect(names).toEqual(
      expect.arrayContaining([
        "schema_migrations",
        "executions",
        "approvals",
        "audit_events",
        "demo_customers",
        "demo_invoices",
        "demo_charges",
        "demo_notifications",
      ]),
    );
  });

  it("creates ownership and replay indexes", () => {
    const rows = db
      .prepare(
        `
      SELECT name
      FROM sqlite_master
      WHERE type = 'index'
    `,
      )
      .all();

    expect(rows.map((row) => row.name)).toEqual(
      expect.arrayContaining([
        "executions_session_created_idx",
        "executions_status_idx",
        "approvals_one_pending_per_run_idx",
        "approvals_run_requested_idx",
        "approvals_pending_expiry_idx",
        "audit_events_occurred_idx",
        "demo_customers_scope_status_idx",
        "demo_invoices_customer_idx",
        "demo_charges_invoice_idx",
        "demo_notifications_scope_created_idx",
      ]),
    );
  });

  it("stores a created execution with session ownership", () => {
    insertExecution();

    expect(
      db
        .prepare(
          `
        SELECT id, session_id, status
        FROM executions
      `,
        )
        .get(),
    ).toMatchObject({
      id: "run-1",

      session_id: "session-a",

      status: "CREATED",
    });
  });

  it("rejects unsupported execution statuses", () => {
    insertExecution();

    expect(() =>
      db.exec(`
        UPDATE executions
        SET status = 'UNKNOWN'
      `),
    ).toThrow();
  });

  it("rejects terminal executions without completion timestamps", () => {
    insertExecution();

    expect(() =>
      db.exec(`
        UPDATE executions
        SET status = 'COMPLETED'
      `),
    ).toThrow();
  });

  it("rejects running executions without start timestamps", () => {
    insertExecution();

    expect(() =>
      db.exec(`
        UPDATE executions
        SET status = 'RUNNING'
      `),
    ).toThrow();
  });

  it("stores valid completed execution metadata", () => {
    insertExecution();

    db.prepare(
      `
      UPDATE executions
      SET
        status = 'COMPLETED',
        started_at = ?,
        completed_at = ?,
        result_metadata_json = ?
      WHERE id = 'run-1'
    `,
    ).run(CREATED_AT, EXPIRES_AT, '{"resultType":"object"}');

    expect(
      db
        .prepare(
          `
        SELECT status
        FROM executions
      `,
        )
        .get(),
    ).toMatchObject({
      status: "COMPLETED",
    });
  });

  it("rejects invalid result metadata JSON", () => {
    insertExecution();

    expect(() =>
      db
        .prepare(
          `
        UPDATE executions
        SET
          status = 'COMPLETED',
          started_at = ?,
          completed_at = ?,
          result_metadata_json = 'invalid-json'
      `,
        )
        .run(CREATED_AT, EXPIRES_AT),
    ).toThrow();
  });

  it("rejects terminal failure without error metadata", () => {
    insertExecution();

    expect(() =>
      db
        .prepare(
          `
        UPDATE executions
        SET
          status = 'FAILED',
          completed_at = ?
      `,
        )
        .run(EXPIRES_AT),
    ).toThrow();
  });

  it("stores safe failure metadata", () => {
    insertExecution();

    db.prepare(
      `
      UPDATE executions
      SET
        status = 'DENIED',
        completed_at = ?,
        error_code = 'POLICY_DENIED',
        error_message = 'Operation denied'
    `,
    ).run(EXPIRES_AT);

    expect(
      db
        .prepare(
          `
        SELECT status, error_code
        FROM executions
      `,
        )
        .get(),
    ).toMatchObject({
      status: "DENIED",

      error_code: "POLICY_DENIED",
    });
  });

  it("stores a bound pending approval", () => {
    insertExecution();

    insertApproval();

    expect(
      db
        .prepare(
          `
        SELECT
          run_id,
          session_id,
          refund_cents,
          status
        FROM approvals
      `,
        )
        .get(),
    ).toMatchObject({
      run_id: "run-1",

      session_id: "session-a",

      refund_cents: 450000,

      status: "PENDING",
    });
  });

  it("rejects approvals belonging to nonexistent runs", () => {
    expect(() => insertApproval()).toThrow();
  });

  it("rejects approvals belonging to another session", () => {
    insertExecution();

    expect(() => insertApproval("approval-1", "session-b")).toThrow();
  });

  it("allows only one pending approval per run", () => {
    insertExecution();

    insertApproval();

    expect(() => insertApproval("approval-2")).toThrow();
  });

  it("allows another pending approval after resolution", () => {
    insertExecution();

    insertApproval();

    db.prepare(
      `
      UPDATE approvals
      SET
        status = 'APPROVED',
        resolved_at = ?
      WHERE id = 'approval-1'
    `,
    ).run(CREATED_AT);

    expect(() => insertApproval("approval-2")).not.toThrow();

    expect(
      db
        .prepare(
          `
        SELECT COUNT(*) AS count
        FROM approvals
      `,
        )
        .get(),
    ).toMatchObject({
      count: 2,
    });
  });

  it("rejects resolved approvals without resolution timestamps", () => {
    insertExecution();

    insertApproval();

    expect(() =>
      db.exec(`
        UPDATE approvals
        SET status = 'APPROVED'
      `),
    ).toThrow();
  });

  it("rejects negative approval impact", () => {
    insertExecution();

    insertApproval();

    expect(() =>
      db.exec(`
        UPDATE approvals
        SET refund_cents = -1
      `),
    ).toThrow();
  });

  it("rejects malformed canonical argument digests", () => {
    insertExecution();

    insertApproval();

    expect(() =>
      db.exec(`
        UPDATE approvals
        SET arguments_digest = 'invalid'
      `),
    ).toThrow();
  });

  it("rejects invalid approval expiry windows", () => {
    insertExecution();

    insertApproval();

    expect(() =>
      db.exec(`
        UPDATE approvals
        SET expires_at = requested_at
      `),
    ).toThrow();
  });

  it("stores execution events in per-run order", () => {
    insertExecution();

    insertEvent(2);

    insertEvent(1);

    const rows = db
      .prepare(
        `
      SELECT event_id
      FROM audit_events
      WHERE
        session_id = 'session-a'
        AND run_id = 'run-1'
      ORDER BY event_id ASC
    `,
      )
      .all();

    expect(rows.map((row) => row.event_id)).toEqual([1, 2]);
  });

  it("rejects duplicate event identifiers within a run", () => {
    insertExecution();

    insertEvent(1);

    expect(() => insertEvent(1)).toThrow();
  });

  it("allows independent event sequences for different runs", () => {
    insertExecution("run-1");

    insertExecution("run-2");

    insertEvent(1, "session-a", "run-1");

    expect(() => insertEvent(1, "session-a", "run-2")).not.toThrow();
  });

  it("rejects cross-session execution events", () => {
    insertExecution();

    expect(() => insertEvent(1, "session-b")).toThrow();
  });

  it("rejects invalid audit payload JSON", () => {
    insertExecution();

    insertEvent();

    expect(() =>
      db.exec(`
        UPDATE audit_events
        SET payload_json = 'invalid'
      `),
    ).toThrow();
  });

  it("cascades execution deletion to approvals and audit events", () => {
    insertExecution();

    insertApproval();

    insertEvent();

    db.exec(`
      DELETE FROM executions
      WHERE id = 'run-1'
    `);

    expect(
      db
        .prepare(
          `
        SELECT COUNT(*) AS count
        FROM approvals
      `,
        )
        .get(),
    ).toMatchObject({
      count: 0,
    });

    expect(
      db
        .prepare(
          `
        SELECT COUNT(*) AS count
        FROM audit_events
      `,
        )
        .get(),
    ).toMatchObject({
      count: 0,
    });
  });

  it("allows identical fixture identifiers in different sessions", () => {
    insertCustomer("session-a");

    insertCustomer("session-b");

    expect(
      db
        .prepare(
          `
        SELECT COUNT(*) AS count
        FROM demo_customers
      `,
        )
        .get(),
    ).toMatchObject({
      count: 2,
    });
  });

  it("allows identical fixture identifiers in different organizations", () => {
    insertCustomer("session-a", "ORG-001");

    insertCustomer("session-a", "ORG-002");

    expect(
      db
        .prepare(
          `
        SELECT COUNT(*) AS count
        FROM demo_customers
      `,
        )
        .get(),
    ).toMatchObject({
      count: 2,
    });
  });

  it("rejects cross-session invoice references", () => {
    insertCustomer("session-a");

    expect(() => insertInvoice("session-b")).toThrow();
  });

  it("rejects cross-organization invoice references", () => {
    insertCustomer("session-a", "ORG-001");

    expect(() => insertInvoice("session-a", "ORG-002")).toThrow();
  });

  it("stores a valid invoice and duplicate charge relationship", () => {
    insertCustomer();

    insertInvoice();

    insertCharge("CHG-001");

    insertCharge("CHG-002", "CHG-001");

    expect(
      db
        .prepare(
          `
        SELECT duplicate_of
        FROM demo_charges
        WHERE id = 'CHG-002'
      `,
        )
        .get(),
    ).toMatchObject({
      duplicate_of: "CHG-001",
    });
  });

  it("rejects refunds exceeding the available charge amount", () => {
    insertCustomer();

    insertInvoice();

    insertCharge();

    expect(() =>
      db.exec(`
        UPDATE demo_charges
        SET refunded_cents = 450001
      `),
    ).toThrow();
  });

  it("rejects negative refunded amounts", () => {
    insertCustomer();

    insertInvoice();

    insertCharge();

    expect(() =>
      db.exec(`
        UPDATE demo_charges
        SET refunded_cents = -1
      `),
    ).toThrow();
  });

  it("prevents deletion of customers referenced by invoices", () => {
    insertCustomer();

    insertInvoice();

    expect(() =>
      db.exec(`
        DELETE FROM demo_customers
        WHERE id = 'CUS-001'
      `),
    ).toThrow();
  });

  it("stores simulated notifications", () => {
    insertNotification();

    expect(
      db
        .prepare(
          `
        SELECT status, simulated
        FROM demo_notifications
      `,
        )
        .get(),
    ).toMatchObject({
      status: "sent",

      simulated: 1,
    });
  });

  it("rejects non-simulated notifications", () => {
    insertNotification();

    expect(() =>
      db.exec(`
        UPDATE demo_notifications
        SET simulated = 0
      `),
    ).toThrow();
  });

  it("rejects empty notification recipient arrays", () => {
    expect(() => insertNotification("[]")).toThrow();
  });

  it("rejects non-array notification recipient values", () => {
    expect(() =>
      insertNotification('{"email":"example@example.com"}'),
    ).toThrow();
  });

  it("upgrades a version-one database to the application schema", () => {
    const raw = new RawDatabase(":memory:");

    try {
      raw.exec("PRAGMA foreign_keys = ON");

      expect(initializeSchema(raw, SCHEMA_MIGRATIONS.slice(0, 1))).toBe(1);

      expect(initializeSchema(raw)).toBe(3);

      expect(
        raw
          .prepare(
            `
          SELECT name
          FROM sqlite_master
          WHERE
            type = 'table'
            AND name = 'executions'
        `,
          )
          .get(),
      ).toMatchObject({
        name: "executions",
      });

      expect(initializeSchema(raw)).toBe(3);
    } finally {
      raw.close();
    }
  });
});
