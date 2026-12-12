import { describe, expect, it } from "vitest";

import { ExecutionEngine } from "../../src/execution/execution-engine.js";

import {
  ExecutionStatus as Status,
  ExecutionErrorCode as ErrorCode,
} from "../../src/execution/execution.types.js";

import { EnterpriseFixtureStore } from "../../src/tools/fixtures/enterprise-fixture-store.js";

import { MockToolRegistry } from "../../src/tools/mock-tool-registry.js";

import { PolicyId } from "../../src/governance/policy.types.js";

const SESSION_ID = "security-session";

function createHarness() {
  const store = new EnterpriseFixtureStore();

  const registry = new MockToolRegistry(store);

  const engine = new ExecutionEngine(() => registry);

  return {
    store,

    registry,

    engine,
  };
}

const REFUND_ARGUMENTS = {
  chargeId: "CHG-002",

  amountCents: 30_000,

  currency: "USD",

  reason: "Partial refund",
};

describe("Phase 04 runtime security acceptance", () => {
  it("serializes parallel mutations across cumulative approval thresholds", async () => {
    const { engine, store } = createHarness();

    try {
      const result = await engine.execute({
        sessionId: SESSION_ID,

        code: `
          const args = ${JSON.stringify(REFUND_ARGUMENTS)};

          return await Promise.all([
            tools.call("billing.issue_refund", args),
            tools.call("billing.issue_refund", args),
            tools.call("billing.issue_refund", args)
          ]);
        `,
      });

      expect(result.status).toBe(Status.AWAITING_APPROVAL);

      expect(result.pendingApproval?.policyId).toBe(
        PolicyId.CUMULATIVE_REFUND_APPROVAL,
      );

      expect(store.getCharge("CHG-002")?.refundedCents).toBe(30_000);

      const second = engine.approve(
        result.id,

        SESSION_ID,

        result.pendingApproval!.id,
      );

      expect(second?.status).toBe(Status.AWAITING_APPROVAL);

      expect(second?.pendingApproval?.id).not.toBe(result.pendingApproval!.id);

      expect(store.getCharge("CHG-002")?.refundedCents).toBe(60_000);

      const completed = engine.approve(
        result.id,

        SESSION_ID,

        second!.pendingApproval!.id,
      );

      expect(completed?.status).toBe(Status.COMPLETED);

      expect(store.getCharge("CHG-002")?.refundedCents).toBe(90_000);

      expect(engine.activeCount).toBe(0);

      expect(engine.suspendedCount).toBe(0);
    } finally {
      engine.dispose();
    }
  });

  it("preserves prior allowed effects but blocks all later effects after veto", async () => {
    const { engine, store } = createHarness();

    try {
      const result = await engine.execute({
        sessionId: SESSION_ID,

        code: `
          const args = ${JSON.stringify(REFUND_ARGUMENTS)};

          return await Promise.all([
            tools.call("billing.issue_refund", args),
            tools.call("billing.issue_refund", args),
            tools.call("billing.issue_refund", args)
          ]);
        `,
      });

      expect(result.status).toBe(Status.AWAITING_APPROVAL);

      const vetoed = engine.veto(
        result.id,

        SESSION_ID,

        result.pendingApproval!.id,
      );

      expect(vetoed?.status).toBe(Status.VETOED);

      expect(store.getCharge("CHG-002")?.refundedCents).toBe(30_000);

      expect(engine.activeCount).toBe(0);

      expect(engine.suspendedCount).toBe(0);
    } finally {
      engine.dispose();
    }
  });

  it("enforces cumulative notification limits inside the actual sandbox", async () => {
    const { engine, store } = createHarness();

    try {
      const result = await engine.execute({
        sessionId: SESSION_ID,

        code: `
          const first = await tools.call(
            "email.send_bulk_notification",
            {
              customerIds: [
                "CUS-001",
                "CUS-002",
                "CUS-003",
                "CUS-004",
                "CUS-005",
                "CUS-006"
              ],
              subject: "Account update",
              message: "Review your account"
            }
          );

          const second = await tools.call(
            "email.send_bulk_notification",
            {
              customerIds: [
                "CUS-007",
                "CUS-008",
                "CUS-009",
                "CUS-010",
                "CUS-011"
              ],
              subject: "Account update",
              message: "Review your account"
            }
          );

          return [first, second];
        `,
      });

      expect(result.status).toBe(Status.AWAITING_APPROVAL);

      expect(result.pendingApproval?.policyId).toBe(
        PolicyId.CUMULATIVE_NOTIFICATION_APPROVAL,
      );

      expect(store.listNotifications()).toHaveLength(2);

      const completed = engine.approve(
        result.id,

        SESSION_ID,

        result.pendingApproval!.id,
      );

      expect(completed?.status).toBe(Status.COMPLETED);

      expect(store.listNotifications()).toHaveLength(3);
    } finally {
      engine.dispose();
    }
  });

  it("does not allow oversized host arguments to become a catchable bypass", async () => {
    const { engine, store } = createHarness();

    try {
      const result = await engine.execute({
        sessionId: SESSION_ID,

        code: `
          try {
            await tools.call(
              "billing.read_invoice",
              {
                invoiceId: "x".repeat(20000)
              }
            );
          } catch {
            await tools.call(
              "billing.issue_refund",
              {
                chargeId: "CHG-002",
                amountCents: 100,
                currency: "USD",
                reason: "Unexpected continuation"
              }
            );
          }

          return "unexpected completion";
        `,
      });

      expect(result).toMatchObject({
        status: Status.DENIED,

        error: {
          code: ErrorCode.POLICY_DENIED,
        },
      });

      expect(store.getCharge("CHG-002")?.refundedCents).toBe(0);

      expect(engine.activeCount).toBe(0);
    } finally {
      engine.dispose();
    }
  });

  it("terminates policy-denied parallel requests before later queued mutations", async () => {
    const { engine, store } = createHarness();

    try {
      const result = await engine.execute({
        sessionId: SESSION_ID,

        code: `
          return await Promise.allSettled([
            tools.call("billing.unknown", {}),

            tools.call(
              "billing.issue_refund",
              {
                chargeId: "CHG-002",
                amountCents: 100,
                currency: "USD",
                reason: "Unexpected continuation"
              }
            )
          ]);
        `,
      });

      expect(result).toMatchObject({
        status: Status.DENIED,

        error: {
          code: ErrorCode.POLICY_DENIED,
        },
      });

      expect(store.getCharge("CHG-002")?.refundedCents).toBe(0);

      expect(engine.activeCount).toBe(0);
    } finally {
      engine.dispose();
    }
  });

  it("prevents compatibility notifications to unscoped recipients", async () => {
    const { engine, store } = createHarness();

    try {
      const result = await engine.execute({
        sessionId: SESSION_ID,

        code: `
          return await tools.call(
            "email.send_notification",
            {
              recipient: "external@example.com",
              subject: "Account update",
              message: "Unscoped delivery"
            }
          );
        `,
      });

      expect(result).toMatchObject({
        status: Status.DENIED,

        error: {
          code: ErrorCode.POLICY_DENIED,
        },
      });

      expect(store.listNotifications()).toHaveLength(1);
    } finally {
      engine.dispose();
    }
  });

  it("prevents a consumed approval from authorizing the next pending operation", async () => {
    const { engine, store } = createHarness();

    try {
      const result = await engine.execute({
        sessionId: SESSION_ID,

        code: `
          const args = ${JSON.stringify(REFUND_ARGUMENTS)};

          await tools.call("billing.issue_refund", args);
          await tools.call("billing.issue_refund", args);

          return await tools.call(
            "billing.issue_refund",
            args
          );
        `,
      });

      const firstApprovalId = result.pendingApproval!.id;

      const second = engine.approve(
        result.id,

        SESSION_ID,

        firstApprovalId,
      );

      expect(second?.status).toBe(Status.AWAITING_APPROVAL);

      expect(second?.pendingApproval?.id).not.toBe(firstApprovalId);

      engine.approve(
        result.id,

        SESSION_ID,

        firstApprovalId,
      );

      expect(store.getCharge("CHG-002")?.refundedCents).toBe(60_000);

      const completed = engine.approve(
        result.id,

        SESSION_ID,

        second!.pendingApproval!.id,
      );

      expect(completed?.status).toBe(Status.COMPLETED);

      expect(store.getCharge("CHG-002")?.refundedCents).toBe(90_000);
    } finally {
      engine.dispose();
    }
  });
});
