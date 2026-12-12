import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ExecutionEngine } from "../../src/execution/execution-engine.js";

import { ExecutionStatus as Status } from "../../src/execution/execution.types.js";

import { MockToolRegistry } from "../../src/tools/mock-tool-registry.js";

import { EnterpriseFixtureStore } from "../../src/tools/fixtures/enterprise-fixture-store.js";

const SESSION_ID = "billing-session";

const BILLING_SCRIPT = `
  const duplicates = await tools.call(
    "billing.find_duplicate_charges",
    {
      invoiceId: "INV-001"
    }
  );

  const charge = duplicates.charges[0];

  const input = {
    chargeId: charge.id,
    amountCents: duplicates.totalRefundableCents,
    currency: charge.currency,
    reason: "Duplicate payment"
  };

  const preview = await tools.call(
    "billing.preview_refund",
    input
  );

  const refund = await tools.call(
    "billing.issue_refund",
    input
  );

  return {
    preview,
    refund
  };
`;

describe("Fixture-backed billing sandbox", () => {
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

  function execute(code = BILLING_SCRIPT) {
    return engine.execute({
      sessionId: SESSION_ID,
      code,
    });
  }

  it("suspends before the cent-based refund handler", async () => {
    const result = await execute();

    expect(result.status).toBe(Status.AWAITING_APPROVAL);

    expect(result.pendingApproval).toMatchObject({
      toolName: "billing.issue_refund",

      arguments: {
        chargeId: "CHG-002",
        amountCents: 450_000,
        currency: "USD",
        reason: "Duplicate payment",
      },
    });

    expect(store.getCharge("CHG-002")?.refundedCents).toBe(0);
  });

  it("resumes and updates the scoped charge after approval", async () => {
    const suspended = await execute();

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
          refundableBeforeCents: 450_000,
          refundableAfterCents: 0,
        },

        refund: {
          amountCents: 450_000,
          refundedCents: 450_000,
          simulated: true,
        },
      },
    });

    expect(store.getCharge("CHG-002")?.refundedCents).toBe(450_000);

    expect(engine.activeCount).toBe(0);
  });

  it("leaves the charge unchanged after veto", async () => {
    const suspended = await execute();

    const result = engine.veto(
      suspended.id,

      SESSION_ID,

      suspended.pendingApproval!.id,
    );

    expect(result?.status).toBe(Status.VETOED);

    expect(store.getCharge("CHG-002")?.refundedCents).toBe(0);

    expect(engine.activeCount).toBe(0);
  });

  it("rejects invalid refunds before requesting approval", async () => {
    const result = await execute(`
      return await tools.call(
        "billing.issue_refund",
        {
          chargeId: "CHG-002",
          amountCents: 450001,
          currency: "USD",
          reason: "Excess refund"
        }
      );
    `);

    expect(result.status).toBe(Status.DENIED);

    expect(result.pendingApproval).toBeUndefined();

    expect(store.getCharge("CHG-002")?.refundedCents).toBe(0);
  });

  it("revalidates refundable balance immediately before execution", async () => {
    const suspended = await execute();

    expect(suspended.status).toBe(Status.AWAITING_APPROVAL);

    // Simulate a balance change by trusted host code
    // while the human decision is pending.
    store.issueRefund("CHG-002", 100_000, "USD");

    const result = engine.approve(
      suspended.id,

      SESSION_ID,

      suspended.pendingApproval!.id,
    );

    expect(result?.status).toBe(Status.DENIED);

    expect(store.getCharge("CHG-002")?.refundedCents).toBe(100_000);

    expect(engine.activeCount).toBe(0);
  });

  it("rejects cross-organization refunds before approval", async () => {
    const result = await execute(`
      return await tools.call(
        "billing.issue_refund",
        {
          chargeId: "CHG-101",
          amountCents: 100,
          currency: "USD",
          reason: "Unauthorized refund"
        }
      );
    `);

    expect(result.status).toBe(Status.DENIED);

    expect(result.pendingApproval).toBeUndefined();

    expect(engine.suspendedCount).toBe(0);
  });
});
