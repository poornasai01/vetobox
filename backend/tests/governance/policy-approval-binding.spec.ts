import { describe, expect, it } from "vitest";

import { MockToolRegistry } from "../../src/tools/mock-tool-registry.js";

import { EnterpriseFixtureStore } from "../../src/tools/fixtures/enterprise-fixture-store.js";

import { PolicyEvaluator } from "../../src/governance/policy-evaluator.js";

import { createTrustedImpactResolver } from "../../src/governance/trusted-impact-resolver.js";

import { RunImpactBudget } from "../../src/governance/run-impact-budget.js";

import { ApprovalBinding } from "../../src/governance/approval-binding.js";

import {
  ApprovalDecision,
  ApprovalStatus,
} from "../../src/governance/approval.types.js";

import {
  PolicyDecisionType as Decision,
  PolicyId,
  type PolicyContext,
} from "../../src/governance/policy.types.js";

function createHarness() {
  const store = new EnterpriseFixtureStore();

  const registry = new MockToolRegistry(store);

  const budget = new RunImpactBudget(
    "binding-session",

    "binding-run",
  );

  const context: PolicyContext = {
    sessionId: "binding-session",

    runId: "binding-run",

    allowedToolIds: new Set(registry.list().map((tool) => tool.id)),

    budget,
  };

  const evaluator = new PolicyEvaluator(
    registry,

    createTrustedImpactResolver(store),
  );

  return {
    store,

    registry,

    budget,

    context,

    evaluator,
  };
}

describe("Policy approval binding integration", () => {
  it("binds canonical refund arguments and trusted impact", () => {
    const {
      store,

      budget,

      context,

      evaluator,
    } = createHarness();

    const decision = evaluator.evaluate(
      {
        toolId: "billing.issue_refund",

        arguments: {
          chargeId: "CHG-002",

          amountCents: 450_000,

          currency: "USD",

          reason: "  Duplicate payment  ",
        },
      },

      context,
    );

    expect(decision.decision).toBe(Decision.REQUIRE_APPROVAL);

    if (decision.decision !== Decision.REQUIRE_APPROVAL) {
      throw new Error("Expected approval-required decision");
    }

    const binding = new ApprovalBinding(
      context,

      "billing.issue_refund",

      decision,
    );

    expect(binding.snapshot()).toMatchObject({
      sessionId: context.sessionId,

      runId: context.runId,

      toolId: "billing.issue_refund",

      policyId: PolicyId.REFUND_APPROVAL,

      arguments: {
        reason: "Duplicate payment",

        amountCents: 450_000,
      },

      impact: {
        refundCents: 450_000,
      },

      status: ApprovalStatus.PENDING,
    });

    expect(store.getCharge("CHG-002")?.refundedCents).toBe(0);

    expect(budget.snapshot().refundCents).toBe(0);
  });

  it("binds actual deletion targets", () => {
    const {
      context,

      evaluator,
    } = createHarness();

    const decision = evaluator.evaluate(
      {
        toolId: "database.delete_records",

        arguments: {
          customerIds: ["CUS-009", "CUS-010"],

          reason: "Remove inactive records",
        },
      },

      context,
    );

    if (decision.decision !== Decision.REQUIRE_APPROVAL) {
      throw new Error("Expected approval-required decision");
    }

    const binding = new ApprovalBinding(
      context,

      "database.delete_records",

      decision,
    );

    expect(binding.snapshot()).toMatchObject({
      policyId: PolicyId.DELETION_APPROVAL,

      impact: {
        affectedRecordIds: ["CUS-009", "CUS-010"],
      },
    });
  });

  it("binds notification recipient impact", () => {
    const {
      context,

      evaluator,
    } = createHarness();

    const customerIds = Array.from(
      { length: 12 },

      (_, index) => `CUS-${String(index + 9).padStart(3, "0")}`,
    );

    const decision = evaluator.evaluate(
      {
        toolId: "email.send_bulk_notification",

        arguments: {
          customerIds,

          subject: "Account update",

          message: "Review your simulated account.",
        },
      },

      context,
    );

    if (decision.decision !== Decision.REQUIRE_APPROVAL) {
      throw new Error("Expected approval-required decision");
    }

    const binding = new ApprovalBinding(
      context,

      "email.send_bulk_notification",

      decision,
    );

    expect(binding.snapshot()).toMatchObject({
      policyId: PolicyId.NOTIFICATION_APPROVAL,

      arguments: {
        customerIds,
      },

      impact: {
        recipientCount: 12,
      },
    });
  });

  it("does not execute a mutation or consume budget merely by resolving approval", () => {
    const {
      context,

      evaluator,

      store,

      budget,
    } = createHarness();

    const decision = evaluator.evaluate(
      {
        toolId: "billing.issue_refund",

        arguments: {
          chargeId: "CHG-002",

          amountCents: 450_000,

          currency: "USD",

          reason: "Duplicate payment",
        },
      },

      context,
    );

    if (decision.decision !== Decision.REQUIRE_APPROVAL) {
      throw new Error("Expected approval-required decision");
    }

    const binding = new ApprovalBinding(
      context,

      "billing.issue_refund",

      decision,
    );

    const result = binding.resolve({
      sessionId: context.sessionId,

      runId: context.runId,

      approvalId: binding.snapshot().id,

      decision: ApprovalDecision.APPROVE,
    });

    expect(result?.status).toBe(ApprovalStatus.APPROVED);

    expect(store.getCharge("CHG-002")?.refundedCents).toBe(0);

    expect(budget.snapshot().refundCents).toBe(0);
  });
});
