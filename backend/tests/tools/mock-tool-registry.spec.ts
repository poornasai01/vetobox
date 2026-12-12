import { describe, expect, it } from "vitest";

import { MockToolRegistry } from "../../src/tools/mock-tool-registry.js";

describe("MockToolRegistry", () => {
  it("registers the invoice read tool", () => {
    const registry = new MockToolRegistry();

    expect(registry.get("billing.get_invoice")?.classification).toBe("read");
  });

  it("registers the refund mutation tool", () => {
    const registry = new MockToolRegistry();

    expect(registry.get("billing.refund_invoice")?.classification).toBe(
      "mutation",
    );
  });

  it("retrieves a mock invoice", () => {
    const registry = new MockToolRegistry();

    expect(
      registry.invoke("billing.get_invoice", {
        invoiceId: "INV-001",
      }),
    ).toMatchObject({
      invoiceId: "INV-001",
      amount: 4500,
      currency: "USD",
      duplicate: true,
      refundedAmount: 0,
    });
  });

  it("rejects unknown tools", () => {
    const registry = new MockToolRegistry();

    expect(() => registry.invoke("system.execute", {})).toThrow("Unknown tool");
  });

  it("rejects unknown invoices", () => {
    const registry = new MockToolRegistry();

    expect(() =>
      registry.invoke("billing.get_invoice", {
        invoiceId: "INV-999",
      }),
    ).toThrow("Invoice not found");
  });

  it("rejects unexpected input properties", () => {
    const registry = new MockToolRegistry();

    expect(() =>
      registry.invoke("billing.get_invoice", {
        invoiceId: "INV-001",
        bypass: true,
      }),
    ).toThrow();
  });

  it("records a simulated refund", () => {
    const registry = new MockToolRegistry();

    expect(
      registry.invoke("billing.refund_invoice", {
        invoiceId: "INV-001",
        amount: 4500,
        reason: "Duplicate payment",
      }),
    ).toMatchObject({
      amount: 4500,
      status: "refunded",
      simulated: true,
    });
  });

  it("updates invoice state after a refund", () => {
    const registry = new MockToolRegistry();

    registry.invoke("billing.refund_invoice", {
      invoiceId: "INV-001",
      amount: 4500,
      reason: "Duplicate payment",
    });

    expect(
      registry.invoke("billing.get_invoice", {
        invoiceId: "INV-001",
      }),
    ).toMatchObject({
      status: "refunded",
      refundedAmount: 4500,
    });
  });

  it("rejects invalid refund amounts", () => {
    const registry = new MockToolRegistry();

    expect(() =>
      registry.invoke("billing.refund_invoice", {
        invoiceId: "INV-001",
        amount: -100,
        reason: "Invalid refund",
      }),
    ).toThrow();
  });

  it("prevents cumulative over-refunding", () => {
    const registry = new MockToolRegistry();

    registry.invoke("billing.refund_invoice", {
      invoiceId: "INV-001",
      amount: 3000,
      reason: "Partial refund",
    });

    expect(() =>
      registry.invoke("billing.refund_invoice", {
        invoiceId: "INV-001",
        amount: 2000,
        reason: "Excess refund",
      }),
    ).toThrow("Refund exceeds available amount");
  });

  it("isolates independent registry state", () => {
    const first = new MockToolRegistry();
    const second = new MockToolRegistry();

    first.invoke("billing.refund_invoice", {
      invoiceId: "INV-001",
      amount: 4500,
      reason: "Duplicate payment",
    });

    expect(
      second.invoke("billing.get_invoice", {
        invoiceId: "INV-001",
      }),
    ).toMatchObject({
      status: "paid",
      refundedAmount: 0,
    });
  });

  it("registers the notification mutation tool", () => {
    const registry = new MockToolRegistry();

    expect(registry.get("email.send_notification")?.classification).toBe(
      "mutation",
    );
  });

  it("records a simulated notification", () => {
    const registry = new MockToolRegistry();

    expect(
      registry.invoke("email.send_notification", {
        recipient: "customer@example.com",
        subject: "Refund completed",
        message: "Your refund has been processed.",
      }),
    ).toEqual({
      notificationId: "NOTIFICATION-1",
      recipient: "customer@example.com",
      subject: "Refund completed",
      status: "sent",
      simulated: true,
    });
  });

  it("validates notification arguments without sending", () => {
    const registry = new MockToolRegistry();

    const input = {
      recipient: "customer@example.com",
      subject: "Refund completed",
      message: "Your refund has been processed.",
    };

    expect(registry.validateMutation("email.send_notification", input)).toEqual(
      input,
    );

    expect(registry.invoke("email.send_notification", input)).toMatchObject({
      notificationId: "NOTIFICATION-1",
    });
  });

  it("rejects invalid notification recipients", () => {
    const registry = new MockToolRegistry();

    expect(() =>
      registry.invoke("email.send_notification", {
        recipient: "invalid-email",
        subject: "Refund completed",
        message: "Your refund has been processed.",
      }),
    ).toThrow();
  });

  it("generates distinct notification identifiers", () => {
    const registry = new MockToolRegistry();

    const input = {
      recipient: "customer@example.com",
      subject: "Refund completed",
      message: "Your refund has been processed.",
    };

    const first = registry.invoke("email.send_notification", input);

    const second = registry.invoke("email.send_notification", input);

    expect(first).toMatchObject({
      notificationId: "NOTIFICATION-1",
    });

    expect(second).toMatchObject({
      notificationId: "NOTIFICATION-2",
    });
  });
});
