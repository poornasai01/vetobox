import { describe, expect, it } from "vitest";

import { MockToolRegistry } from "../../src/tools/mock-tool-registry.js";

import { EnterpriseFixtureStore } from "../../src/tools/fixtures/enterprise-fixture-store.js";

import { SECONDARY_ORGANIZATION_ID } from "../../src/tools/fixtures/enterprise-fixture.seed.js";

const REFUND_INPUT = {
  chargeId: "CHG-002",

  amountCents: 450_000,

  currency: "USD",

  reason: "Duplicate payment",
};

describe("Fixture-backed billing tools", () => {
  it("registers all five canonical billing tools", () => {
    const registry = new MockToolRegistry();

    expect(registry.get("billing.read_invoice")?.risk).toBe("read");

    expect(registry.get("billing.get_charge")?.risk).toBe("read");

    expect(registry.get("billing.find_duplicate_charges")?.risk).toBe("read");

    expect(registry.get("billing.preview_refund")?.risk).toBe("read");

    expect(registry.get("billing.issue_refund")?.risk).toBe("mutation");
  });

  it("reads invoice amounts in integer cents", () => {
    const registry = new MockToolRegistry();

    expect(
      registry.invoke("billing.read_invoice", {
        invoiceId: "INV-001",
      }),
    ).toMatchObject({
      id: "INV-001",
      amountCents: 450_000,
      currency: "USD",
    });
  });

  it("retrieves the original charge", () => {
    const registry = new MockToolRegistry();

    expect(
      registry.invoke("billing.get_charge", {
        chargeId: "CHG-001",
      }),
    ).toMatchObject({
      amountCents: 450_000,
      duplicateOf: null,
      refundedCents: 0,
    });
  });

  it("finds the known duplicate charge", () => {
    const registry = new MockToolRegistry();

    expect(
      registry.invoke("billing.find_duplicate_charges", {
        invoiceId: "INV-001",
      }),
    ).toMatchObject({
      invoiceId: "INV-001",

      charges: [
        {
          id: "CHG-002",
          duplicateOf: "CHG-001",
          amountCents: 450_000,
        },
      ],

      totalRefundableCents: 450_000,

      currency: "USD",
    });
  });

  it("previews a refund without modifying charge state", () => {
    const store = new EnterpriseFixtureStore();

    const registry = new MockToolRegistry(store);

    expect(
      registry.invoke("billing.preview_refund", REFUND_INPUT),
    ).toMatchObject({
      chargeId: "CHG-002",

      amountCents: 450_000,

      refundableBeforeCents: 450_000,

      refundableAfterCents: 0,
    });

    expect(store.getCharge("CHG-002")?.refundedCents).toBe(0);
  });

  it("executes a simulated full refund", () => {
    const store = new EnterpriseFixtureStore();

    const registry = new MockToolRegistry(store);

    expect(registry.invoke("billing.issue_refund", REFUND_INPUT)).toMatchObject(
      {
        refundId: "REFUND-CHG-002-450000",

        amountCents: 450_000,

        refundedCents: 450_000,

        refundableAfterCents: 0,

        status: "refunded",

        simulated: true,
      },
    );

    expect(store.getCharge("CHG-002")?.refundedCents).toBe(450_000);
  });

  it("supports partial refunds in integer cents", () => {
    const store = new EnterpriseFixtureStore();

    const registry = new MockToolRegistry(store);

    registry.invoke("billing.issue_refund", {
      ...REFUND_INPUT,
      amountCents: 49_999,
    });

    expect(store.getCharge("CHG-002")?.refundedCents).toBe(49_999);
  });

  it("rejects fractional-cent amounts", () => {
    const registry = new MockToolRegistry();

    expect(() =>
      registry.invoke("billing.issue_refund", {
        ...REFUND_INPUT,
        amountCents: 100.5,
      }),
    ).toThrow();
  });

  it("rejects zero refund amounts", () => {
    const registry = new MockToolRegistry();

    expect(() =>
      registry.invoke("billing.issue_refund", {
        ...REFUND_INPUT,
        amountCents: 0,
      }),
    ).toThrow();
  });

  it("rejects negative refund amounts", () => {
    const registry = new MockToolRegistry();

    expect(() =>
      registry.invoke("billing.issue_refund", {
        ...REFUND_INPUT,
        amountCents: -100,
      }),
    ).toThrow();
  });

  it("rejects unsafe integer refund amounts", () => {
    const registry = new MockToolRegistry();

    expect(() =>
      registry.invoke("billing.issue_refund", {
        ...REFUND_INPUT,
        amountCents: Number.MAX_SAFE_INTEGER + 1,
      }),
    ).toThrow();
  });

  it("rejects unsupported currencies", () => {
    const registry = new MockToolRegistry();

    expect(() =>
      registry.invoke("billing.issue_refund", {
        ...REFUND_INPUT,
        currency: "EUR",
      }),
    ).toThrow();
  });

  it("rejects missing charges", () => {
    const registry = new MockToolRegistry();

    expect(() =>
      registry.invoke("billing.issue_refund", {
        ...REFUND_INPUT,
        chargeId: "CHG-UNKNOWN",
      }),
    ).toThrow("Charge not found");
  });

  it("rejects refunds above the available balance", () => {
    const registry = new MockToolRegistry();

    expect(() =>
      registry.invoke("billing.issue_refund", {
        ...REFUND_INPUT,
        amountCents: 450_001,
      }),
    ).toThrow("Refund exceeds available amount");
  });

  it("prevents cumulative over-refunding", () => {
    const registry = new MockToolRegistry();

    registry.invoke("billing.issue_refund", {
      ...REFUND_INPUT,
      amountCents: 300_000,
    });

    expect(() =>
      registry.invoke("billing.issue_refund", {
        ...REFUND_INPUT,
        amountCents: 150_001,
      }),
    ).toThrow("Refund exceeds available amount");
  });

  it("does not modify the original charge when refunding its duplicate", () => {
    const store = new EnterpriseFixtureStore();

    const registry = new MockToolRegistry(store);

    registry.invoke("billing.issue_refund", REFUND_INPUT);

    expect(store.getCharge("CHG-001")?.refundedCents).toBe(0);

    expect(store.getCharge("CHG-002")?.refundedCents).toBe(450_000);
  });

  it("rejects cross-organization invoice reads", () => {
    const registry = new MockToolRegistry();

    expect(() =>
      registry.invoke("billing.read_invoice", {
        invoiceId: "INV-101",
      }),
    ).toThrow("Invoice not found");
  });

  it("rejects cross-organization charge reads", () => {
    const registry = new MockToolRegistry();

    expect(() =>
      registry.invoke("billing.get_charge", {
        chargeId: "CHG-101",
      }),
    ).toThrow("Charge not found");
  });

  it("rejects cross-organization refund attempts", () => {
    const registry = new MockToolRegistry();

    expect(() =>
      registry.invoke("billing.issue_refund", {
        ...REFUND_INPUT,
        chargeId: "CHG-101",
        amountCents: 100,
      }),
    ).toThrow("Charge not found");
  });

  it("supports legitimate secondary-organization reads", () => {
    const store = new EnterpriseFixtureStore(SECONDARY_ORGANIZATION_ID);

    const registry = new MockToolRegistry(store);

    expect(
      registry.invoke("billing.read_invoice", {
        invoiceId: "INV-101",
      }),
    ).toMatchObject({
      amountCents: 25_000,
      organizationId: SECONDARY_ORGANIZATION_ID,
    });
  });

  it("does not share mutation state between independent stores", () => {
    const first = new EnterpriseFixtureStore();

    const second = new EnterpriseFixtureStore();

    const registry = new MockToolRegistry(first);

    registry.invoke("billing.issue_refund", REFUND_INPUT);

    expect(first.getCharge("CHG-002")?.refundedCents).toBe(450_000);

    expect(second.getCharge("CHG-002")?.refundedCents).toBe(0);
  });

  it("shares refund balances with the legacy compatibility tools", () => {
    const registry = new MockToolRegistry();

    registry.invoke("billing.refund_invoice", {
      invoiceId: "INV-001",
      amount: 1000,
      reason: "Partial refund",
    });

    expect(
      registry.invoke("billing.get_charge", {
        chargeId: "CHG-002",
      }),
    ).toMatchObject({
      refundedCents: 100_000,
    });

    registry.invoke("billing.issue_refund", {
      ...REFUND_INPUT,
      amountCents: 350_000,
    });

    expect(
      registry.invoke("billing.get_invoice", {
        invoiceId: "INV-001",
      }),
    ).toMatchObject({
      refundedAmount: 4500,
      status: "refunded",
    });

    expect(() =>
      registry.invoke("billing.refund_invoice", {
        invoiceId: "INV-001",
        amount: 1,
        reason: "Excess refund",
      }),
    ).toThrow("Refund exceeds available amount");
  });

  it("validates refund mutations without changing state", () => {
    const store = new EnterpriseFixtureStore();

    const registry = new MockToolRegistry(store);

    expect(
      registry.validateMutation("billing.issue_refund", REFUND_INPUT),
    ).toEqual(REFUND_INPUT);

    expect(store.getCharge("CHG-002")?.refundedCents).toBe(0);
  });

  it("reports the remaining duplicate refund balance", () => {
    const registry = new MockToolRegistry();

    registry.invoke("billing.issue_refund", {
      ...REFUND_INPUT,
      amountCents: 100_000,
    });

    expect(
      registry.invoke("billing.find_duplicate_charges", {
        invoiceId: "INV-001",
      }),
    ).toMatchObject({
      totalRefundableCents: 350_000,
    });
  });
});
