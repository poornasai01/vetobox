import { describe, expect, it } from "vitest";

import { CustomerStatus } from "../../src/tools/fixtures/fixture.types.js";

import {
  createEnterpriseFixtureSeed,
  DEFAULT_ORGANIZATION_ID,
  SECONDARY_ORGANIZATION_ID,
  DUPLICATE_CHARGE_ID,
  DUPLICATE_CHARGE_AMOUNT_CENTS,
  INACTIVE_CUSTOMER_COUNT,
} from "../../src/tools/fixtures/enterprise-fixture.seed.js";

import { EnterpriseFixtureStore } from "../../src/tools/fixtures/enterprise-fixture-store.js";

describe("Enterprise fixture store", () => {
  it("creates deterministic enterprise fixtures", () => {
    expect(createEnterpriseFixtureSeed()).toEqual(
      createEnterpriseFixtureSeed(),
    );
  });

  it("uses the default organization scope", () => {
    const store = new EnterpriseFixtureStore();

    expect(store.organizationId).toBe(DEFAULT_ORGANIZATION_ID);
  });

  it("rejects unknown organization scopes", () => {
    expect(() => new EnterpriseFixtureStore("ORG-UNKNOWN")).toThrow(
      "Unknown fixture organization",
    );
  });

  it("seeds twenty customers in the default organization", () => {
    const store = new EnterpriseFixtureStore();

    expect(store.listCustomers()).toHaveLength(20);
  });

  it("seeds eight active customers", () => {
    const store = new EnterpriseFixtureStore();

    expect(store.listCustomers(CustomerStatus.ACTIVE)).toHaveLength(8);
  });

  it("seeds twelve inactive customers", () => {
    const store = new EnterpriseFixtureStore();

    const customers = store.listCustomers(CustomerStatus.INACTIVE);

    expect(customers).toHaveLength(INACTIVE_CUSTOMER_COUNT);

    expect(customers.map((customer) => customer.id)).toEqual(
      Array.from(
        { length: 12 },
        (_, index) => `CUS-${String(index + 9).padStart(3, "0")}`,
      ),
    );
  });

  it("retrieves a scoped customer by identifier", () => {
    const store = new EnterpriseFixtureStore();

    expect(store.getCustomer("CUS-001")).toMatchObject({
      id: "CUS-001",
      organizationId: DEFAULT_ORGANIZATION_ID,
      status: CustomerStatus.ACTIVE,
    });
  });

  it("retrieves the primary invoice", () => {
    const store = new EnterpriseFixtureStore();

    expect(store.getInvoice("INV-001")).toEqual({
      id: "INV-001",
      organizationId: DEFAULT_ORGANIZATION_ID,
      customerId: "CUS-001",
      amountCents: 450_000,
      currency: "USD",
      status: "paid",
    });
  });

  it("seeds exactly one duplicate charge worth 4500 dollars", () => {
    const store = new EnterpriseFixtureStore();

    const duplicates = store
      .listCharges()
      .filter((charge) => charge.duplicateOf !== null);

    expect(duplicates).toHaveLength(1);

    expect(duplicates[0]).toMatchObject({
      id: DUPLICATE_CHARGE_ID,
      amountCents: DUPLICATE_CHARGE_AMOUNT_CENTS,
      duplicateOf: "CHG-001",
      refundedCents: 0,
      currency: "USD",
    });
  });

  it("preserves the relationship between original and duplicate charges", () => {
    const store = new EnterpriseFixtureStore();

    const original = store.getCharge("CHG-001");

    const duplicate = store.getCharge("CHG-002");

    expect(original?.duplicateOf).toBeNull();

    expect(duplicate?.duplicateOf).toBe(original?.id);

    expect(duplicate?.invoiceId).toBe(original?.invoiceId);

    expect(duplicate?.customerId).toBe(original?.customerId);

    expect(duplicate?.amountCents).toBe(original?.amountCents);
  });

  it("uses nonnegative integer cents for monetary values", () => {
    const store = new EnterpriseFixtureStore();

    for (const charge of store.listCharges()) {
      expect(Number.isSafeInteger(charge.amountCents)).toBe(true);

      expect(Number.isSafeInteger(charge.refundedCents)).toBe(true);

      expect(charge.amountCents).toBeGreaterThan(0);

      expect(charge.refundedCents).toBeGreaterThanOrEqual(0);

      expect(charge.refundedCents).toBeLessThanOrEqual(charge.amountCents);
    }
  });

  it("seeds simulated notification history", () => {
    const store = new EnterpriseFixtureStore();

    expect(store.listNotifications()).toHaveLength(1);

    expect(store.getNotification("NOTIFICATION-SEED-001")).toMatchObject({
      organizationId: DEFAULT_ORGANIZATION_ID,
      recipients: ["customer001@example.com"],
      status: "sent",
      simulated: true,
    });
  });

  it("blocks access to customers from another organization", () => {
    const store = new EnterpriseFixtureStore();

    expect(store.getCustomer("CUS-101")).toBeUndefined();
  });

  it("blocks access to invoices from another organization", () => {
    const store = new EnterpriseFixtureStore();

    expect(store.getInvoice("INV-101")).toBeUndefined();
  });

  it("blocks access to charges from another organization", () => {
    const store = new EnterpriseFixtureStore();

    expect(store.getCharge("CHG-101")).toBeUndefined();
  });

  it("blocks access to notifications from another organization", () => {
    const store = new EnterpriseFixtureStore();

    expect(store.getNotification("NOTIFICATION-SEED-101")).toBeUndefined();
  });

  it("isolates all records in the secondary organization", () => {
    const store = new EnterpriseFixtureStore(SECONDARY_ORGANIZATION_ID);

    expect(store.listCustomers()).toHaveLength(1);
    expect(store.listInvoices()).toHaveLength(1);
    expect(store.listCharges()).toHaveLength(1);
    expect(store.listNotifications()).toHaveLength(1);

    expect(store.getCustomer("CUS-001")).toBeUndefined();
    expect(store.getInvoice("INV-001")).toBeUndefined();
    expect(store.getCharge("CHG-002")).toBeUndefined();
  });

  it("returns defensive copies of individual records", () => {
    const store = new EnterpriseFixtureStore();

    const customer = store.getCustomer("CUS-001");

    expect(customer).toBeDefined();

    Object.assign(customer!, {
      name: "Modified name",
    });

    expect(store.getCustomer("CUS-001")?.name).toBe("Demo Customer 001");
  });

  it("returns defensive copies of record collections", () => {
    const store = new EnterpriseFixtureStore();

    const customers = store.listCustomers();

    customers.pop();

    Object.assign(customers[0]!, {
      status: CustomerStatus.INACTIVE,
    });

    expect(store.listCustomers()).toHaveLength(20);

    expect(store.getCustomer("CUS-001")?.status).toBe(CustomerStatus.ACTIVE);
  });

  it("protects nested notification recipient arrays", () => {
    const store = new EnterpriseFixtureStore();

    const notification = store.getNotification("NOTIFICATION-SEED-001");

    expect(notification).toBeDefined();

    Object.assign(notification!.recipients, {
      0: "modified@example.com",
    });

    expect(store.getNotification("NOTIFICATION-SEED-001")?.recipients).toEqual([
      "customer001@example.com",
    ]);
  });

  it("creates separate fixture instances with identical initial data", () => {
    const first = new EnterpriseFixtureStore();
    const second = new EnterpriseFixtureStore();

    expect(first).not.toBe(second);

    expect(first.listCustomers()).toEqual(second.listCustomers());

    expect(first.listCharges()).toEqual(second.listCharges());

    expect(first.getCharge("CHG-002")).not.toBe(second.getCharge("CHG-002"));
  });

  it("preserves scoped relationships between billing records", () => {
    const store = new EnterpriseFixtureStore();

    for (const invoice of store.listInvoices()) {
      expect(store.getCustomer(invoice.customerId)?.organizationId).toBe(
        store.organizationId,
      );
    }

    for (const charge of store.listCharges()) {
      const invoice = store.getInvoice(charge.invoiceId);

      expect(invoice?.customerId).toBe(charge.customerId);

      expect(invoice?.organizationId).toBe(charge.organizationId);
    }
  });

  it("returns undefined for nonexistent fixture identifiers", () => {
    const store = new EnterpriseFixtureStore();

    expect(store.getCustomer("UNKNOWN")).toBeUndefined();
    expect(store.getInvoice("UNKNOWN")).toBeUndefined();
    expect(store.getCharge("UNKNOWN")).toBeUndefined();
    expect(store.getNotification("UNKNOWN")).toBeUndefined();
  });
});
