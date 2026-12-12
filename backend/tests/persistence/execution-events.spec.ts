import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { SqliteDatabase } from "../../src/persistence/sqlite-database.js";

import { createPersistentExecutionEngine } from "../../src/persistence/persistent-execution-engine.js";

import {
  ExecutionEventType as Event,
  MAX_EVENT_PAGE_SIZE,
  validateEventPayload,
} from "../../src/persistence/execution-events.js";

import { ExecutionStatus as Status } from "../../src/execution/execution.types.js";

import { PolicyId } from "../../src/governance/policy.types.js";

import type { ExecutionEngine } from "../../src/execution/execution-engine.js";

import type { ExecutionRepository } from "../../src/persistence/execution-repository.js";

const SESSION = "event-session";

const REFUND_CODE = `
  return await tools.call(
    "billing.issue_refund",
    {
      chargeId: "CHG-002",
      amountCents: 450000,
      currency: "USD",
      reason: "Confidential refund explanation"
    }
  );
`;

describe("Durable execution events", () => {
  let database: SqliteDatabase;
  let engine: ExecutionEngine;
  let repository: ExecutionRepository;

  beforeEach(() => {
    database = new SqliteDatabase({
      path: ":memory:",
    });

    const services = createPersistentExecutionEngine(database);

    engine = services.engine;
    repository = services.repository;
  });

  afterEach(() => {
    try {
      engine.dispose();
    } finally {
      database.close();
    }
  });

  async function execute(code: string) {
    return engine.execute({
      sessionId: SESSION,
      code,
    });
  }

  function readEvents(runId: string) {
    return repository.listEvents(SESSION, runId);
  }

  it("records a complete read invocation timeline", async () => {
    const result = await execute(`
      return await tools.call(
        "billing.read_invoice",
        { invoiceId: "INV-001" }
      );
    `);

    expect(result.status).toBe(Status.COMPLETED);

    expect(readEvents(result.id).map((event) => event.eventType)).toEqual([
      Event.STATE_CHANGED,
      Event.STATE_CHANGED,
      Event.TOOL_CALLED,
      Event.POLICY_EVALUATED,
      Event.TOOL_COMPLETED,
      Event.STATE_CHANGED,
    ]);
  });

  it("records the complete approval and mutation timeline", async () => {
    const suspended = await execute(REFUND_CODE);

    const completed = engine.approve(
      suspended.id,
      SESSION,
      suspended.pendingApproval!.id,
    );

    expect(completed?.status).toBe(Status.COMPLETED);

    const events = readEvents(suspended.id);

    expect(events.map((event) => event.eventType)).toEqual([
      Event.STATE_CHANGED,
      Event.STATE_CHANGED,
      Event.TOOL_CALLED,
      Event.POLICY_EVALUATED,
      Event.APPROVAL_REQUESTED,
      Event.STATE_CHANGED,
      Event.APPROVAL_RESOLVED,
      Event.STATE_CHANGED,
      Event.POLICY_EVALUATED,
      Event.MUTATION_COMMITTED,
      Event.TOOL_COMPLETED,
      Event.STATE_CHANGED,
    ]);

    expect(events.map((event) => event.eventId)).toEqual(
      events.map((_event, index) => index + 1),
    );
  });

  it("does not emit tool completion while approval is pending", async () => {
    const result = await execute(REFUND_CODE);

    expect(result.status).toBe(Status.AWAITING_APPROVAL);

    expect(
      readEvents(result.id).some(
        (event) => event.eventType === Event.TOOL_COMPLETED,
      ),
    ).toBe(false);
  });

  it("records policy-blocked operations without handler completion", async () => {
    const result = await execute(`
      return await tools.call(
        "billing.unknown",
        { secret: "confidential-value" }
      );
    `);

    expect(result.status).toBe(Status.DENIED);

    const events = readEvents(result.id);

    expect(
      events.find((event) => event.eventType === Event.TOOL_BLOCKED)?.payload,
    ).toMatchObject({
      toolId: "[unknown-tool]",
      policyId: PolicyId.UNKNOWN_TOOL,
      stage: "dispatch",
    });

    expect(
      events.some((event) => event.eventType === Event.TOOL_COMPLETED),
    ).toBe(false);

    expect(JSON.stringify(events)).not.toContain("confidential-value");
  });

  it("records veto without mutation or completion evidence", async () => {
    const suspended = await execute(REFUND_CODE);

    engine.veto(suspended.id, SESSION, suspended.pendingApproval!.id);

    const events = readEvents(suspended.id);

    expect(
      events.find((event) => event.eventType === Event.APPROVAL_RESOLVED)
        ?.payload,
    ).toMatchObject({
      status: "VETOED",
    });

    expect(
      events.some(
        (event) =>
          event.eventType === Event.MUTATION_COMMITTED ||
          event.eventType === Event.TOOL_COMPLETED,
      ),
    ).toBe(false);
  });

  it("retains monotonically increasing event IDs after approval", async () => {
    const suspended = await execute(REFUND_CODE);

    const before = readEvents(suspended.id);

    engine.approve(suspended.id, SESSION, suspended.pendingApproval!.id);

    const after = readEvents(suspended.id);

    expect(after.slice(0, before.length)).toEqual(before);

    expect(after[before.length]?.eventId).toBe(before.at(-1)!.eventId + 1);
  });

  it("replays only events after the supplied cursor", async () => {
    const suspended = await execute(REFUND_CODE);

    const before = readEvents(suspended.id);

    const cursor = before.at(-1)!.eventId;

    engine.approve(suspended.id, SESSION, suspended.pendingApproval!.id);

    const replay = repository.listEvents(SESSION, suspended.id, cursor);

    expect(replay.length).toBeGreaterThan(0);

    expect(replay[0]?.eventId).toBe(cursor + 1);

    expect(replay.every((event) => event.eventId > cursor)).toBe(true);
  });

  it("supports bounded event pagination", async () => {
    const result = await execute(REFUND_CODE);

    const first = repository.listEvents(SESSION, result.id, 0, 2);

    const second = repository.listEvents(
      SESSION,
      result.id,
      first.at(-1)!.eventId,
      2,
    );

    expect(first.map((event) => event.eventId)).toEqual([1, 2]);

    expect(second.map((event) => event.eventId)).toEqual([3, 4]);
  });

  it("returns no events beyond the latest cursor", async () => {
    const result = await execute("return 1;");

    const events = readEvents(result.id);

    expect(
      repository.listEvents(SESSION, result.id, events.at(-1)!.eventId),
    ).toEqual([]);
  });

  it("isolates event replay by session", async () => {
    const result = await execute(REFUND_CODE);

    expect(repository.listEvents("another-session", result.id)).toEqual([]);
  });

  it("maintains independent event sequences for each run", async () => {
    const first = await execute("return 1;");

    const second = await execute("return 2;");

    expect(readEvents(first.id)[0]?.eventId).toBe(1);

    expect(readEvents(second.id)[0]?.eventId).toBe(1);
  });

  it("does not persist raw refund arguments or responses in events", async () => {
    const suspended = await execute(REFUND_CODE);

    engine.approve(suspended.id, SESSION, suspended.pendingApproval!.id);

    const serialized = JSON.stringify(readEvents(suspended.id));

    expect(serialized).not.toContain("Confidential refund explanation");

    expect(serialized).not.toContain("CHG-002");

    expect(serialized).not.toContain("canonicalArguments");

    expect(serialized).not.toContain("refundableAfterCents");
  });

  it("rolls back a mutation if tool completion evidence cannot be inserted", async () => {
    database.connection.exec(`
      CREATE TRIGGER reject_tool_completion
      BEFORE INSERT ON audit_events
      WHEN NEW.event_type = 'tool.completed'
      BEGIN
        SELECT RAISE(
          ABORT,
          'Injected completion failure'
        );
      END;
    `);

    const suspended = await execute(REFUND_CODE);

    const result = engine.approve(
      suspended.id,
      SESSION,
      suspended.pendingApproval!.id,
    );

    expect(result?.status).toBe(Status.FAILED);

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

    expect(charge?.refunded_cents).toBe(0);

    expect(
      readEvents(suspended.id).some(
        (event) =>
          event.eventType === Event.MUTATION_COMMITTED ||
          event.eventType === Event.TOOL_COMPLETED,
      ),
    ).toBe(false);
  });

  it.each([-1, 1.5, Infinity])("rejects invalid event cursor %s", (cursor) => {
    expect(() => repository.listEvents(SESSION, "run-1", cursor)).toThrow(
      "Invalid event cursor",
    );
  });

  it.each([0, -1, 1.5, MAX_EVENT_PAGE_SIZE + 1])(
    "rejects invalid event page size %s",
    (limit) => {
      expect(() => repository.listEvents(SESSION, "run-1", 0, limit)).toThrow(
        "Invalid event page size",
      );
    },
  );
});

describe("Strict execution event payloads", () => {
  it("accepts a recognized safe event payload", () => {
    expect(
      validateEventPayload(Event.TOOL_COMPLETED, {
        toolId: "billing.issue_refund",
        risk: "mutation",
      }),
    ).toEqual({
      toolId: "billing.issue_refund",
      risk: "mutation",
    });
  });

  it("rejects unsupported event types", () => {
    expect(() => validateEventPayload("arbitrary.event", {})).toThrow(
      "Unsupported execution event type",
    );
  });

  it("rejects additional sensitive payload fields", () => {
    expect(() =>
      validateEventPayload(Event.TOOL_CALLED, {
        toolId: "billing.read_invoice",
        apiKey: "confidential-provider-key",
      }),
    ).toThrow();
  });

  it("rejects raw tool responses", () => {
    expect(() =>
      validateEventPayload(Event.TOOL_COMPLETED, {
        toolId: "billing.read_invoice",
        risk: "read",
        result: {
          invoiceId: "INV-001",
        },
      }),
    ).toThrow();
  });

  it("rejects negative mutation impact", () => {
    expect(() =>
      validateEventPayload(Event.MUTATION_COMMITTED, {
        toolId: "billing.issue_refund",
        refundCents: -1,
        deletedRecords: 0,
        notificationRecipients: 0,
      }),
    ).toThrow();
  });
});
