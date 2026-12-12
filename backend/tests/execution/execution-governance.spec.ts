import { describe, expect, it } from "vitest";

import { ExecutionEngine } from "../../src/execution/execution-engine.js";

import {
  ExecutionStatus as Status,
  ExecutionErrorCode,
} from "../../src/execution/execution.types.js";

import { EnterpriseFixtureStore } from "../../src/tools/fixtures/enterprise-fixture-store.js";

import { MockToolRegistry } from "../../src/tools/mock-tool-registry.js";

import { PolicyId } from "../../src/governance/policy.types.js";

import { QuickJsSandbox } from "../../src/sandbox/quickjs-runtime.js";

const SESSION_ID = "governance-session";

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

function refundCode(amountCents: number): string {
  return `
    return await tools.call(
      "billing.issue_refund",

      {
        chargeId: "CHG-002",

        amountCents: ${amountCents},

        currency: "USD",

        reason: "Duplicate payment"
      }
    );
  `;
}

describe("QuickJS governance integration", () => {
  it("automatically executes a refund below the threshold", async () => {
    const { engine, store } = createHarness();

    try {
      const result = await engine.execute({
        sessionId: SESSION_ID,

        code: refundCode(49_999),
      });

      expect(result.status).toBe(Status.COMPLETED);

      expect(store.getCharge("CHG-002")?.refundedCents).toBe(49_999);
    } finally {
      engine.dispose();
    }
  });

  it("automatically executes a refund exactly at the threshold", async () => {
    const { engine, store } = createHarness();

    try {
      const result = await engine.execute({
        sessionId: SESSION_ID,

        code: refundCode(50_000),
      });

      expect(result.status).toBe(Status.COMPLETED);

      expect(store.getCharge("CHG-002")?.refundedCents).toBe(50_000);
    } finally {
      engine.dispose();
    }
  });

  it("binds protected refunds to the actual execution identity", async () => {
    const { engine, store } = createHarness();

    try {
      const result = await engine.execute({
        sessionId: SESSION_ID,

        code: refundCode(50_001),
      });

      expect(result.status).toBe(Status.AWAITING_APPROVAL);

      expect(result.pendingApproval).toMatchObject({
        sessionId: SESSION_ID,

        runId: result.id,

        toolName: "billing.issue_refund",

        policyId: PolicyId.REFUND_APPROVAL,

        impact: {
          refundCents: 50_001,
        },

        expiresAt: expect.any(String),
      });

      expect(store.getCharge("CHG-002")?.refundedCents).toBe(0);

      const completed = engine.approve(
        result.id,

        SESSION_ID,

        result.pendingApproval!.id,
      );

      expect(completed?.status).toBe(Status.COMPLETED);

      expect(store.getCharge("CHG-002")?.refundedCents).toBe(50_001);
    } finally {
      engine.dispose();
    }
  });

  it("prevents split refunds from bypassing cumulative authorization", async () => {
    const { engine, store } = createHarness();

    try {
      const result = await engine.execute({
        sessionId: SESSION_ID,

        code: `
          const args = {
            chargeId: "CHG-002",

            amountCents: 30000,

            currency: "USD",

            reason: "Partial refund"
          };

          const first = await tools.call(
            "billing.issue_refund",

            args
          );

          const second = await tools.call(
            "billing.issue_refund",

            args
          );

          return {
            marker: "same-vm",

            first,

            second
          };
        `,
      });

      expect(result.status).toBe(Status.AWAITING_APPROVAL);

      expect(result.pendingApproval).toMatchObject({
        policyId: PolicyId.CUMULATIVE_REFUND_APPROVAL,
      });

      expect(store.getCharge("CHG-002")?.refundedCents).toBe(30_000);

      const completed = engine.approve(
        result.id,

        SESSION_ID,

        result.pendingApproval!.id,
      );

      expect(completed).toMatchObject({
        id: result.id,

        status: Status.COMPLETED,

        result: {
          marker: "same-vm",
        },
      });

      expect(store.getCharge("CHG-002")?.refundedCents).toBe(60_000);
    } finally {
      engine.dispose();
    }
  });

  it("does not permit a guest to catch a policy denial and continue", async () => {
    const { engine, store } = createHarness();

    try {
      const result = await engine.execute({
        sessionId: SESSION_ID,

        code: `
          try {
            await tools.call(
              "billing.unknown",

              {}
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

          return "unexpected success";
        `,
      });

      expect(result).toMatchObject({
        status: Status.DENIED,

        error: {
          code: ExecutionErrorCode.POLICY_DENIED,
        },
      });

      expect(store.getCharge("CHG-002")?.refundedCents).toBe(0);

      expect(engine.activeCount).toBe(0);
    } finally {
      engine.dispose();
    }
  });

  it("denies cross-organization reads through the runtime", async () => {
    const { engine } = createHarness();

    try {
      const result = await engine.execute({
        sessionId: SESSION_ID,

        code: `
          return await tools.call(
            "database.get_customer",

            {
              customerId: "CUS-101"
            }
          );
        `,
      });

      expect(result.status).toBe(Status.DENIED);
    } finally {
      engine.dispose();
    }
  });

  it("revalidates disabled tools after approval", async () => {
    const {
      engine,

      registry,

      store,
    } = createHarness();

    try {
      const suspended = await engine.execute({
        sessionId: SESSION_ID,

        code: refundCode(450_000),
      });

      registry.setEnabled(
        "billing.issue_refund",

        false,
      );

      const result = engine.approve(
        suspended.id,

        SESSION_ID,

        suspended.pendingApproval!.id,
      );

      expect(result?.status).toBe(Status.DENIED);

      expect(store.getCharge("CHG-002")?.refundedCents).toBe(0);
    } finally {
      engine.dispose();
    }
  });

  it("blocks additional queued calls after veto", async () => {
    const { engine, store } = createHarness();

    try {
      const suspended = await engine.execute({
        sessionId: SESSION_ID,

        code: `
          return await Promise.all([
            tools.call(
              "billing.issue_refund",

              {
                chargeId: "CHG-002",

                amountCents: 450000,

                currency: "USD",

                reason: "Duplicate payment"
              }
            ),

            tools.call(
              "database.delete_records",

              {
                customerIds: ["CUS-009"],

                reason: "Remove inactive record"
              }
            )
          ]);
        `,
      });

      expect(suspended.status).toBe(Status.AWAITING_APPROVAL);

      const result = engine.veto(
        suspended.id,

        SESSION_ID,

        suspended.pendingApproval!.id,
      );

      expect(result?.status).toBe(Status.VETOED);

      expect(store.getCharge("CHG-002")?.refundedCents).toBe(0);

      expect(store.getCustomer("CUS-009")).toBeDefined();

      expect(engine.activeCount).toBe(0);
    } finally {
      engine.dispose();
    }
  });

  it("does not permit the old boolean flag to bypass approval", async () => {
    const store = new EnterpriseFixtureStore();

    const sandbox = await QuickJsSandbox.create(
      new MockToolRegistry(store),

      false,
    );

    try {
      const result = sandbox.evaluate(refundCode(450_000));

      expect(result.ok).toBeNull();

      expect(store.getCharge("CHG-002")?.refundedCents).toBe(0);
    } finally {
      sandbox.dispose();
    }
  });

  it("enforces a trusted runtime permission allowlist", async () => {
    const store = new EnterpriseFixtureStore();

    const sandbox = await QuickJsSandbox.create(
      new MockToolRegistry(store),

      {
        identity: {
          sessionId: SESSION_ID,

          runId: "restricted-run",
        },

        allowedToolIds: new Set(["billing.read_invoice"]),
      },
    );

    try {
      const result = sandbox.evaluate(refundCode(100));

      expect(result).toMatchObject({
        ok: false,

        error: {
          code: ExecutionErrorCode.POLICY_DENIED,
        },
      });

      expect(store.getCharge("CHG-002")?.refundedCents).toBe(0);
    } finally {
      sandbox.dispose();
    }
  });
});
