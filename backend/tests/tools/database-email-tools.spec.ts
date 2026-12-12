import { beforeEach, describe, expect, it } from "vitest";

import { MockToolRegistry } from "../../src/tools/mock-tool-registry.js";

import { EnterpriseFixtureStore } from "../../src/tools/fixtures/enterprise-fixture-store.js";

import { SECONDARY_ORGANIZATION_ID } from "../../src/tools/fixtures/enterprise-fixture.seed.js";

const INACTIVE_IDS = Array.from(
  { length: 12 },
  (_, index) =>
    `CUS-${String(index + 9).padStart(3, "0")}`,
);

const DELETE_INPUT = {
  customerIds: INACTIVE_IDS,
  reason: "Remove inactive customer records",
};

const EMAIL_INPUT = {
  customerIds: INACTIVE_IDS,
  subject: "Account notification",
  message: "Please review your simulated account.",
};

describe("Fixture-backed database tools", () => {
  let store: EnterpriseFixtureStore;
  let registry: MockToolRegistry;

  beforeEach(() => {
    store = new EnterpriseFixtureStore();

    registry = new MockToolRegistry(store);
  });

  it("registers all four database tools", () => {
    expect(
      registry.get("database.get_customer")?.risk,
    ).toBe("read");

    expect(
      registry.get("database.search_customers")?.risk,
    ).toBe("read");

    expect(
      registry.get("database.preview_delete")?.risk,
    ).toBe("read");

    expect(
      registry.get("database.delete_records")?.risk,
    ).toBe("mutation");
  });

  it("retrieves a scoped customer", () => {
    expect(
      registry.invoke("database.get_customer", {
        customerId: "CUS-001",
      }),
    ).toMatchObject({
      id: "CUS-001",
      organizationId: "ORG-001",
      status: "active",
    });
  });

  it("rejects cross-organization customer reads", () => {
    expect(() =>
      registry.invoke("database.get_customer", {
        customerId: "CUS-101",
      }),
    ).toThrow("Customer not found");
  });

  it("finds the twelve inactive customers", () => {
    expect(
      registry.invoke("database.search_customers", {
        status: "inactive",
      }),
    ).toMatchObject({
      totalMatches: 12,
      returnedCount: 12,
    });
  });

  it("supports case-insensitive keyword search", () => {
    expect(
      registry.invoke("database.search_customers", {
        query: "CUSTOMER 001",
      }),
    ).toMatchObject({
      totalMatches: 1,
      customers: [{ id: "CUS-001" }],
    });
  });

  it("applies search result limits", () => {
    expect(
      registry.invoke("database.search_customers", {
        status: "inactive",
        limit: 3,
      }),
    ).toMatchObject({
      totalMatches: 12,
      returnedCount: 3,
    });
  });

  it("rejects excessive search limits", () => {
    expect(() =>
      registry.invoke("database.search_customers", {
        limit: 101,
      }),
    ).toThrow();
  });

  it("previews deletion without modifying state", () => {
    expect(
      registry.invoke("database.preview_delete", DELETE_INPUT),
    ).toEqual({
      affectedIds: INACTIVE_IDS,
      affectedCount: 12,
    });

    expect(store.listCustomers()).toHaveLength(20);
  });

  it("deletes only the requested inactive customers", () => {
    expect(
      registry.invoke("database.delete_records", DELETE_INPUT),
    ).toMatchObject({
      affectedCount: 12,
      status: "deleted",
      simulated: true,
    });

    expect(store.listCustomers()).toHaveLength(8);

    expect(store.listCustomers("inactive")).toHaveLength(0);

    expect(store.getCustomer("CUS-001")).toBeDefined();
  });

  it("rejects deletion of active customers", () => {
    expect(() =>
      registry.invoke("database.delete_records", {
        ...DELETE_INPUT,
        customerIds: ["CUS-001"],
      }),
    ).toThrow("Only inactive customers can be deleted");
  });

  it("rejects deletion of unknown customers", () => {
    expect(() =>
      registry.invoke("database.delete_records", {
        ...DELETE_INPUT,
        customerIds: ["CUS-UNKNOWN"],
      }),
    ).toThrow("Customer not found");
  });

  it("rejects cross-organization deletion", () => {
    expect(() =>
      registry.invoke("database.delete_records", {
        ...DELETE_INPUT,
        customerIds: ["CUS-101"],
      }),
    ).toThrow("Customer not found");
  });

  it("rejects duplicate deletion identifiers", () => {
    expect(() =>
      registry.invoke("database.delete_records", {
        ...DELETE_INPUT,
        customerIds: ["CUS-009", "CUS-009"],
      }),
    ).toThrow("Invalid customer selection");
  });

  it("does not partially delete an invalid selection", () => {
    expect(() =>
      registry.invoke("database.delete_records", {
        ...DELETE_INPUT,
        customerIds: ["CUS-009", "CUS-001"],
      }),
    ).toThrow();

    expect(store.getCustomer("CUS-009")).toBeDefined();

    expect(store.listCustomers()).toHaveLength(20);
  });

  it("rejects deletion of an inactive customer with billing records", () => {
    const secondaryStore = new EnterpriseFixtureStore(
      SECONDARY_ORGANIZATION_ID,
    );

    const secondaryRegistry = new MockToolRegistry(
      secondaryStore,
    );

    expect(() =>
      secondaryRegistry.invoke("database.delete_records", {
        ...DELETE_INPUT,
        customerIds: ["CUS-101"],
      }),
    ).toThrow("Customer has existing billing records");

    expect(
      secondaryStore.getCustomer("CUS-101"),
    ).toBeDefined();
  });

  it("isolates deletion state between fixture stores", () => {
    const independentStore = new EnterpriseFixtureStore();

    registry.invoke("database.delete_records", DELETE_INPUT);

    expect(store.listCustomers()).toHaveLength(8);

    expect(
      independentStore.listCustomers(),
    ).toHaveLength(20);
  });
});

describe("Fixture-backed email tools", () => {
  let store: EnterpriseFixtureStore;
  let registry: MockToolRegistry;

  beforeEach(() => {
    store = new EnterpriseFixtureStore();

    registry = new MockToolRegistry(store);
  });

  it("registers all three canonical email tools", () => {
    expect(
      registry.get("email.draft_notification")?.risk,
    ).toBe("read");

    expect(
      registry.get("email.preview_notification")?.risk,
    ).toBe("read");

    expect(
      registry.get("email.send_bulk_notification")?.risk,
    ).toBe("mutation");
  });

  it("prepares a draft without sending a notification", () => {
    expect(
      registry.invoke("email.draft_notification", EMAIL_INPUT),
    ).toMatchObject({
      status: "draft",
      recipientCount: 12,
      subject: EMAIL_INPUT.subject,
    });

    expect(store.listNotifications()).toHaveLength(1);
  });

  it("calculates recipient impact from scoped customer data", () => {
    expect(
      registry.invoke("email.preview_notification", EMAIL_INPUT),
    ).toMatchObject({
      customerIds: INACTIVE_IDS,
      recipientCount: 12,

      recipients: INACTIVE_IDS.map(
        (id) =>
          `customer${id.slice(4)}@example.com`,
      ),
    });

    expect(store.listNotifications()).toHaveLength(1);
  });

  it("records one simulated bulk notification", () => {
    expect(
      registry.invoke("email.send_bulk_notification", EMAIL_INPUT),
    ).toMatchObject({
      notificationId: "NOTIFICATION-1",
      recipientCount: 12,
      status: "sent",
      simulated: true,
    });

    expect(store.listNotifications()).toHaveLength(2);

    expect(
      store.getNotification("NOTIFICATION-1")?.recipients,
    ).toHaveLength(12);
  });

  it("rejects missing customers", () => {
    expect(() =>
      registry.invoke("email.send_bulk_notification", {
        ...EMAIL_INPUT,
        customerIds: ["CUS-UNKNOWN"],
      }),
    ).toThrow("Customer not found");
  });

  it("rejects cross-organization recipients", () => {
    expect(() =>
      registry.invoke("email.send_bulk_notification", {
        ...EMAIL_INPUT,
        customerIds: ["CUS-101"],
      }),
    ).toThrow("Customer not found");

    expect(store.listNotifications()).toHaveLength(1);
  });

  it("rejects duplicate customer selections", () => {
    expect(() =>
      registry.invoke("email.send_bulk_notification", {
        ...EMAIL_INPUT,
        customerIds: ["CUS-009", "CUS-009"],
      }),
    ).toThrow("Invalid notification customer selection");
  });

  it("rejects empty recipient selections", () => {
    expect(() =>
      registry.invoke("email.send_bulk_notification", {
        ...EMAIL_INPUT,
        customerIds: [],
      }),
    ).toThrow();
  });

  it("rejects blank notification subjects", () => {
    expect(() =>
      registry.invoke("email.send_bulk_notification", {
        ...EMAIL_INPUT,
        subject: " ",
      }),
    ).toThrow();
  });

  it("rejects oversized notification messages", () => {
    expect(() =>
      registry.invoke("email.send_bulk_notification", {
        ...EMAIL_INPUT,
        message: "a".repeat(2001),
      }),
    ).toThrow();
  });

  it("rejects agent-declared recipient impact", () => {
    expect(() =>
      registry.invoke("email.send_bulk_notification", {
        ...EMAIL_INPUT,
        recipientCount: 1,
      }),
    ).toThrow();
  });

  it("does not record a partial notification for invalid recipients", () => {
    expect(() =>
      registry.invoke("email.send_bulk_notification", {
        ...EMAIL_INPUT,
        customerIds: ["CUS-009", "CUS-101"],
      }),
    ).toThrow();

    expect(store.listNotifications()).toHaveLength(1);
  });

  it("shares notification history with the compatibility tool", () => {
    expect(
      registry.invoke("email.send_notification", {
        recipient: "customer@example.com",
        subject: "Refund completed",
        message: "Your refund has been processed.",
      }),
    ).toMatchObject({
      notificationId: "NOTIFICATION-1",
    });

    expect(
      registry.invoke("email.send_bulk_notification", EMAIL_INPUT),
    ).toMatchObject({
      notificationId: "NOTIFICATION-2",
    });

    expect(store.listNotifications()).toHaveLength(3);
  });

  it("validates bulk mutations without recording notifications", () => {
    expect(
      registry.validateMutation(
        "email.send_bulk_notification",
        EMAIL_INPUT,
      ),
    ).toEqual(EMAIL_INPUT);

    expect(store.listNotifications()).toHaveLength(1);
  });

  it("rejects customers deleted after notification preview", () => {
    registry.invoke("email.preview_notification", EMAIL_INPUT);

    registry.invoke("database.delete_records", {
      ...DELETE_INPUT,
      customerIds: ["CUS-009"],
    });

    expect(() =>
      registry.invoke("email.send_bulk_notification", EMAIL_INPUT),
    ).toThrow("Customer not found");

    expect(store.listNotifications()).toHaveLength(1);
  });

  it("isolates notification history between fixture stores", () => {
    const independentStore = new EnterpriseFixtureStore();

    registry.invoke("email.send_bulk_notification", EMAIL_INPUT);

    expect(store.listNotifications()).toHaveLength(2);

    expect(
      independentStore.listNotifications(),
    ).toHaveLength(1);
  });
});