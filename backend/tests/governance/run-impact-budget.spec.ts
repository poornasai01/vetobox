import { beforeEach, describe, expect, it } from "vitest";

import { MockToolRegistry } from "../../src/tools/mock-tool-registry.js";

import { EnterpriseFixtureStore } from "../../src/tools/fixtures/enterprise-fixture-store.js";

import { RunImpactBudget } from "../../src/governance/run-impact-budget.js";

import { MutationOperation as Operation } from "../../src/governance/policy-rules.js";

import { PolicyEvaluator } from "../../src/governance/policy-evaluator.js";

import { createTrustedImpactResolver } from "../../src/governance/trusted-impact-resolver.js";

import {
  PolicyDecisionType as Decision,
  PolicyId,
  type PolicyContext,
  type TrustedImpact,
} from "../../src/governance/policy.types.js";

function refundImpact(refundCents: number): TrustedImpact {
  return {
    refundCents,

    affectedRecordIds: [],

    recipientCount: 0,
  };
}

function notificationImpact(recipientCount: number): TrustedImpact {
  return {
    refundCents: 0,

    affectedRecordIds: [],

    recipientCount,
  };
}

function recordImpact(count: number): TrustedImpact {
  return {
    refundCents: 0,

    affectedRecordIds: Array.from(
      { length: count },

      (_, index) => `CUS-${index + 1}`,
    ),

    recipientCount: 0,
  };
}

const EMPTY_BUDGET = {
  refundCents: 0,

  updatedRecords: 0,

  deletedRecords: 0,

  notificationRecipients: 0,
};

describe("RunImpactBudget", () => {
  let budget: RunImpactBudget;

  beforeEach(() => {
    budget = new RunImpactBudget(
      "budget-session",

      "budget-run",
    );
  });

  it("starts with an empty execution budget", () => {
    expect(budget.snapshot()).toEqual(EMPTY_BUDGET);
  });

  it("binds the budget to its session and execution", () => {
    expect(
      budget.belongsTo(
        "budget-session",

        "budget-run",
      ),
    ).toBe(true);

    expect(
      budget.belongsTo(
        "another-session",

        "budget-run",
      ),
    ).toBe(false);

    expect(
      budget.belongsTo(
        "budget-session",

        "another-run",
      ),
    ).toBe(false);
  });

  it("rejects invalid budget identities", () => {
    expect(() => new RunImpactBudget("", "run")).toThrow();

    expect(() => new RunImpactBudget("session", "")).toThrow();
  });

  it("projects impact without consuming the budget", () => {
    expect(
      budget.project(
        Operation.REFUND,

        refundImpact(30_000),
      ),
    ).toMatchObject({
      refundCents: 30_000,
    });

    expect(budget.snapshot()).toEqual(EMPTY_BUDGET);
  });

  it("records executed refund impact", () => {
    budget.recordExecuted(
      Operation.REFUND,

      refundImpact(30_000),
    );

    expect(budget.snapshot().refundCents).toBe(30_000);
  });

  it("allows cumulative refunds exactly at the threshold", () => {
    budget.recordExecuted(
      Operation.REFUND,

      refundImpact(30_000),
    );

    expect(
      budget.requiresApproval(
        Operation.REFUND,

        refundImpact(20_000),
      ),
    ).toBe(false);
  });

  it("detects split refunds crossing the threshold", () => {
    budget.recordExecuted(
      Operation.REFUND,

      refundImpact(30_000),
    );

    expect(
      budget.requiresApproval(
        Operation.REFUND,

        refundImpact(30_000),
      ),
    ).toBe(true);
  });

  it("retains cumulative impact after an approved large refund", () => {
    budget.recordExecuted(
      Operation.REFUND,

      refundImpact(450_000),
    );

    expect(
      budget.requiresApproval(
        Operation.REFUND,

        refundImpact(1),
      ),
    ).toBe(true);
  });

  it("detects cumulative record update thresholds", () => {
    budget.recordExecuted(
      Operation.UPDATE,

      recordImpact(2),
    );

    expect(
      budget.requiresApproval(
        Operation.UPDATE,

        recordImpact(1),
      ),
    ).toBe(false);

    expect(
      budget.requiresApproval(
        Operation.UPDATE,

        recordImpact(2),
      ),
    ).toBe(true);
  });

  it("always requires approval for deletions", () => {
    expect(
      budget.requiresApproval(
        Operation.DELETE,

        recordImpact(1),
      ),
    ).toBe(true);
  });

  it("tracks executed deletions separately from updates", () => {
    budget.recordExecuted(
      Operation.DELETE,

      recordImpact(2),
    );

    expect(budget.snapshot()).toMatchObject({
      deletedRecords: 2,

      updatedRecords: 0,
    });
  });

  it("allows exactly ten cumulative notification recipients", () => {
    budget.recordExecuted(
      Operation.NOTIFY,

      notificationImpact(6),
    );

    expect(
      budget.requiresApproval(
        Operation.NOTIFY,

        notificationImpact(4),
      ),
    ).toBe(false);
  });

  it("detects split notification deliveries", () => {
    budget.recordExecuted(
      Operation.NOTIFY,

      notificationImpact(6),
    );

    expect(
      budget.requiresApproval(
        Operation.NOTIFY,

        notificationImpact(5),
      ),
    ).toBe(true);
  });

  it("shares notification accounting with compatibility operations", () => {
    budget.recordExecuted(
      Operation.LEGACY_NOTIFY,

      notificationImpact(1),
    );

    expect(
      budget.requiresApproval(
        Operation.NOTIFY,

        notificationImpact(10),
      ),
    ).toBe(true);
  });

  it("isolates budgets between execution instances", () => {
    const second = new RunImpactBudget(
      "budget-session",

      "another-run",
    );

    budget.recordExecuted(
      Operation.REFUND,

      refundImpact(50_000),
    );

    expect(second.snapshot()).toEqual(EMPTY_BUDGET);
  });

  it("returns immutable budget snapshots", () => {
    expect(Object.isFrozen(budget.snapshot())).toBe(true);

    expect(
      Object.isFrozen(
        budget.project(
          Operation.REFUND,

          refundImpact(100),
        ),
      ),
    ).toBe(true);
  });

  it("rejects negative accounting increments", () => {
    expect(() =>
      budget.recordExecuted(
        Operation.REFUND,

        refundImpact(-100),
      ),
    ).toThrow();

    expect(budget.snapshot()).toEqual(EMPTY_BUDGET);
  });

  it("rejects cumulative integer overflow without changing state", () => {
    budget.recordExecuted(
      Operation.REFUND,

      refundImpact(Number.MAX_SAFE_INTEGER),
    );

    expect(() =>
      budget.recordExecuted(
        Operation.REFUND,

        refundImpact(1),
      ),
    ).toThrow("Cumulative impact overflow");

    expect(budget.snapshot().refundCents).toBe(Number.MAX_SAFE_INTEGER);
  });
});

describe("Cumulative policy evaluator integration", () => {
  let store: EnterpriseFixtureStore;

  let registry: MockToolRegistry;

  let budget: RunImpactBudget;

  let evaluator: PolicyEvaluator;

  let context: PolicyContext;

  beforeEach(() => {
    store = new EnterpriseFixtureStore();

    registry = new MockToolRegistry(store);

    budget = new RunImpactBudget(
      "cumulative-session",

      "cumulative-run",
    );

    evaluator = new PolicyEvaluator(
      registry,

      createTrustedImpactResolver(store),
    );

    context = {
      sessionId: "cumulative-session",

      runId: "cumulative-run",

      allowedToolIds: new Set(registry.list().map((tool) => tool.id)),

      budget,
    };
  });

  function evaluateRefund(amountCents: number) {
    return evaluator.evaluate(
      {
        toolId: "billing.issue_refund",

        arguments: {
          chargeId: "CHG-002",

          amountCents,

          currency: "USD",

          reason: "Duplicate payment",
        },
      },

      context,
    );
  }

  it("escalates split refunds to human approval", () => {
    const first = evaluateRefund(30_000);

    expect(first.decision).toBe(Decision.ALLOW);

    if (first.decision !== Decision.ALLOW) {
      throw new Error("Expected automatically authorized refund");
    }

    registry.invoke(
      "billing.issue_refund",

      first.canonicalArguments,
    );

    budget.recordExecuted(
      Operation.REFUND,

      first.impact,
    );

    const second = evaluateRefund(30_000);

    expect(second).toMatchObject({
      decision: Decision.REQUIRE_APPROVAL,

      policyId: PolicyId.CUMULATIVE_REFUND_APPROVAL,

      impact: {
        refundCents: 30_000,
      },
    });

    expect(store.getCharge("CHG-002")?.refundedCents).toBe(30_000);

    expect(budget.snapshot().refundCents).toBe(30_000);
  });

  it("shares cumulative refund limits across canonical and compatibility tools", () => {
    const first = evaluator.evaluate(
      {
        toolId: "billing.refund_invoice",

        arguments: {
          invoiceId: "INV-001",

          amount: 300,

          reason: "Partial refund",
        },
      },

      context,
    );

    expect(first.decision).toBe(Decision.ALLOW);

    if (first.decision !== Decision.ALLOW) {
      throw new Error("Expected automatically authorized refund");
    }

    registry.invoke(
      "billing.refund_invoice",

      first.canonicalArguments,
    );

    budget.recordExecuted(
      Operation.REFUND,

      first.impact,
    );

    expect(evaluateRefund(20_001)).toMatchObject({
      decision: Decision.REQUIRE_APPROVAL,

      policyId: PolicyId.CUMULATIVE_REFUND_APPROVAL,
    });
  });

  it("escalates split bulk notification deliveries", () => {
    function evaluateRecipients(customerIds: string[]) {
      return evaluator.evaluate(
        {
          toolId: "email.send_bulk_notification",

          arguments: {
            customerIds,

            subject: "Account update",

            message: "Review your account.",
          },
        },

        context,
      );
    }

    const first = evaluateRecipients([
      "CUS-001",

      "CUS-002",

      "CUS-003",

      "CUS-004",

      "CUS-005",

      "CUS-006",
    ]);

    expect(first.decision).toBe(Decision.ALLOW);

    if (first.decision !== Decision.ALLOW) {
      throw new Error("Expected automatically authorized notification");
    }

    registry.invoke(
      "email.send_bulk_notification",

      first.canonicalArguments,
    );

    budget.recordExecuted(
      Operation.NOTIFY,

      first.impact,
    );

    const second = evaluateRecipients([
      "CUS-007",

      "CUS-008",

      "CUS-009",

      "CUS-010",

      "CUS-011",
    ]);

    expect(second).toMatchObject({
      decision: Decision.REQUIRE_APPROVAL,

      policyId: PolicyId.CUMULATIVE_NOTIFICATION_APPROVAL,
    });

    expect(budget.snapshot().notificationRecipients).toBe(6);

    expect(store.listNotifications()).toHaveLength(2);
  });

  it("does not consume cumulative budgets when requesting approval", () => {
    expect(evaluateRefund(450_000).decision).toBe(Decision.REQUIRE_APPROVAL);

    expect(budget.snapshot()).toEqual(EMPTY_BUDGET);
  });

  it("does not consume cumulative budgets when denying operations", () => {
    expect(evaluateRefund(450_001).decision).toBe(Decision.DENY);

    expect(budget.snapshot()).toEqual(EMPTY_BUDGET);
  });

  it("rejects a budget belonging to another execution", () => {
    const result = evaluator.evaluate(
      {
        toolId: "billing.issue_refund",

        arguments: {
          chargeId: "CHG-002",

          amountCents: 100,

          currency: "USD",

          reason: "Refund",
        },
      },

      {
        ...context,

        budget: new RunImpactBudget(
          context.sessionId,

          "another-run",
        ),
      },
    );

    expect(result).toMatchObject({
      decision: Decision.DENY,

      policyId: PolicyId.INVALID_BUDGET,
    });
  });

  it("denies automatic mutation authorization without a budget", () => {
    const result = evaluator.evaluate(
      {
        toolId: "billing.issue_refund",

        arguments: {
          chargeId: "CHG-002",

          amountCents: 100,

          currency: "USD",

          reason: "Refund",
        },
      },

      {
        sessionId: context.sessionId,

        runId: context.runId,

        allowedToolIds: context.allowedToolIds,
      },
    );

    expect(result).toMatchObject({
      decision: Decision.DENY,

      policyId: PolicyId.INVALID_BUDGET,
    });
  });

  it("denies approval-required mutations without a budget", () => {
    const result = evaluator.evaluate(
      {
        toolId: "billing.issue_refund",

        arguments: {
          chargeId: "CHG-002",

          amountCents: 450_000,

          currency: "USD",

          reason: "Refund",
        },
      },

      {
        sessionId: context.sessionId,

        runId: context.runId,

        allowedToolIds: context.allowedToolIds,
      },
    );

    expect(result).toMatchObject({
      decision: Decision.DENY,

      policyId: PolicyId.INVALID_BUDGET,
    });
  });
});
