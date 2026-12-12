import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";

import { ExecutionEngine } from "../../src/execution/execution-engine.js";

import { ExecutionStatus as Status } from "../../src/execution/execution.types.js";

import { MockToolRegistry } from "../../src/tools/mock-tool-registry.js";

import { EnterpriseFixtureStore } from "../../src/tools/fixtures/enterprise-fixture-store.js";

const SESSION_ID = "database-email-session";

const DELETE_SCRIPT = `
  const records = await tools.call(
    "database.search_customers",
    { status: "inactive" }
  );

  const input = {
    customerIds: records.customers.map(
      customer => customer.id
    ),
    reason: "Remove inactive customer records"
  };

  const preview = await tools.call(
    "database.preview_delete",
    input
  );

  const deletion = await tools.call(
    "database.delete_records",
    input
  );

  return { preview, deletion };
`;

const EMAIL_SCRIPT = `
  const records = await tools.call(
    "database.search_customers",
    { status: "inactive" }
  );

  const input = {
    customerIds: records.customers.map(
      customer => customer.id
    ),
    subject: "Account notification",
    message: "Please review your simulated account."
  };

  const draft = await tools.call(
    "email.draft_notification",
    input
  );

  const preview = await tools.call(
    "email.preview_notification",
    input
  );

  const notification = await tools.call(
    "email.send_bulk_notification",
    input
  );

  return {
    draft,
    preview,
    notification
  };
`;

describe("Database and email sandbox workflows", () => {
  let store: EnterpriseFixtureStore;
  let registry: MockToolRegistry;
  let engine: ExecutionEngine;

  beforeEach(() => {
    store = new EnterpriseFixtureStore();

    registry = new MockToolRegistry(store);

    engine = new ExecutionEngine(() => registry);
  });

  afterEach(() => {
    engine.dispose();
  });

  function execute(code: string) {
    return engine.execute({
      sessionId: SESSION_ID,
      code,
    });
  }

  it("suspends before deleting twelve inactive customers", async () => {
    const suspended = await execute(DELETE_SCRIPT);

    expect(suspended.status).toBe(
      Status.AWAITING_APPROVAL,
    );

    expect(
      suspended.pendingApproval?.toolName,
    ).toBe("database.delete_records");

    expect(store.listCustomers()).toHaveLength(20);
  });

  it("deletes validated customer records after approval", async () => {
    const suspended = await execute(DELETE_SCRIPT);

    const result = engine.approve(
      suspended.id,
      SESSION_ID,
      suspended.pendingApproval!.id,
    );

    expect(result).toMatchObject({
      id: suspended.id,
      status: Status.COMPLETED,
      result: {
        preview: {
          affectedCount: 12,
        },
        deletion: {
          affectedCount: 12,
          status: "deleted",
          simulated: true,
        },
      },
    });

    expect(store.listCustomers()).toHaveLength(8);

    expect(engine.activeCount).toBe(0);
  });

  it("leaves all customer records unchanged after veto", async () => {
    const suspended = await execute(DELETE_SCRIPT);

    const result = engine.veto(
      suspended.id,
      SESSION_ID,
      suspended.pendingApproval!.id,
    );

    expect(result?.status).toBe(Status.VETOED);

    expect(store.listCustomers()).toHaveLength(20);

    expect(engine.activeCount).toBe(0);
  });

  it("revalidates deletion targets after approval", async () => {
    const suspended = await execute(DELETE_SCRIPT);

    store.deleteCustomers(["CUS-009"]);

    const result = engine.approve(
      suspended.id,
      SESSION_ID,
      suspended.pendingApproval!.id,
    );

    expect(result?.status).toBe(Status.FAILED);

    expect(store.listCustomers()).toHaveLength(19);

    expect(store.getCustomer("CUS-010")).toBeDefined();
  });

  it("suspends before sending a bulk notification", async () => {
    const suspended = await execute(EMAIL_SCRIPT);

    expect(suspended.status).toBe(
      Status.AWAITING_APPROVAL,
    );

    expect(
      suspended.pendingApproval?.toolName,
    ).toBe("email.send_bulk_notification");

    expect(store.listNotifications()).toHaveLength(1);
  });

  it("records a notification for twelve recipients after approval", async () => {
    const suspended = await execute(EMAIL_SCRIPT);

    const result = engine.approve(
      suspended.id,
      SESSION_ID,
      suspended.pendingApproval!.id,
    );

    expect(result).toMatchObject({
      id: suspended.id,
      status: Status.COMPLETED,
      result: {
        draft: {
          status: "draft",
          recipientCount: 12,
        },
        preview: {
          recipientCount: 12,
        },
        notification: {
          recipientCount: 12,
          status: "sent",
          simulated: true,
        },
      },
    });

    expect(store.listNotifications()).toHaveLength(2);

    expect(
      store.getNotification("NOTIFICATION-1")?.recipients,
    ).toHaveLength(12);

    expect(engine.activeCount).toBe(0);
  });

  it("does not record a notification after veto", async () => {
    const suspended = await execute(EMAIL_SCRIPT);

    const result = engine.veto(
      suspended.id,
      SESSION_ID,
      suspended.pendingApproval!.id,
    );

    expect(result?.status).toBe(Status.VETOED);

    expect(store.listNotifications()).toHaveLength(1);

    expect(engine.activeCount).toBe(0);
  });

  it("rejects invalid deletion targets before approval", async () => {
    const result = await execute(`
      return await tools.call(
        "database.delete_records",
        {
          customerIds: ["CUS-009", "CUS-001"],
          reason: "Invalid selection"
        }
      );
    `);

    expect(result.status).toBe(Status.FAILED);

    expect(result.pendingApproval).toBeUndefined();

    expect(store.listCustomers()).toHaveLength(20);
  });

  it("rejects unauthorized notification customers before approval", async () => {
    const result = await execute(`
      return await tools.call(
        "email.send_bulk_notification",
        {
          customerIds: ["CUS-101"],
          subject: "Test",
          message: "Test notification"
        }
      );
    `);

    expect(result.status).toBe(Status.FAILED);

    expect(result.pendingApproval).toBeUndefined();

    expect(store.listNotifications()).toHaveLength(1);
  });

  it("revalidates recipients after approval", async () => {
    const suspended = await execute(EMAIL_SCRIPT);

    store.deleteCustomers(["CUS-009"]);

    const result = engine.approve(
      suspended.id,
      SESSION_ID,
      suspended.pendingApproval!.id,
    );

    expect(result?.status).toBe(Status.FAILED);

    expect(store.listNotifications()).toHaveLength(1);

    expect(engine.activeCount).toBe(0);
  });
});