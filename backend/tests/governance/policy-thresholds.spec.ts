import { describe, expect, it, vi } from "vitest";

import { z } from "zod";

import { MockToolRegistry } from "../../src/tools/mock-tool-registry.js";

import { ToolDomain, ToolRisk } from "../../src/tools/tool-definition.types.js";

import { RunImpactBudget } from "../../src/governance/run-impact-budget.js";

import {
  PolicyEvaluator,
  type TrustedImpactResolver,
} from "../../src/governance/policy-evaluator.js";

import {
  PolicyDecisionType as Decision,
  PolicyId,
  type PolicyContext,
} from "../../src/governance/policy.types.js";

function createHarness(resolver: TrustedImpactResolver) {
  const registry = new MockToolRegistry();

  const evaluator = new PolicyEvaluator(
    registry,

    resolver,
  );

  const context: PolicyContext = {
    sessionId: "threshold-session",

    runId: "threshold-run",

    budget: new RunImpactBudget(
      "threshold-session",

      "threshold-run",
    ),

    allowedToolIds: new Set(registry.list().map((tool) => tool.id)),
  };

  function evaluate(
    toolId: string,

    args: unknown,
  ) {
    return evaluator.evaluate(
      {
        toolId,

        arguments: args,
      },

      context,
    );
  }

  return {
    registry,

    evaluator,

    context,

    evaluate,
  };
}

describe("Policy evaluator threshold integration", () => {
  it.each([
    [49_999, Decision.ALLOW],
    [50_000, Decision.ALLOW],
    [50_001, Decision.REQUIRE_APPROVAL],
  ] as const)(
    "evaluates a refund of %i cents as %s",

    (amountCents, expectedDecision) => {
      const { evaluate } = createHarness(() => ({
        refundCents: amountCents,

        affectedRecordIds: [],

        recipientCount: 0,
      }));

      expect(
        evaluate(
          "billing.issue_refund",

          {
            chargeId: "CHG-002",

            amountCents,

            currency: "USD",

            reason: "Duplicate payment",
          },
        ),
      ).toMatchObject({
        decision: expectedDecision,

        impact: {
          refundCents: amountCents,
        },
      });
    },
  );

  it("always requires approval for a valid deletion", () => {
    const { evaluate } = createHarness(() => ({
      refundCents: 0,

      affectedRecordIds: ["CUS-009"],

      recipientCount: 0,
    }));

    expect(
      evaluate(
        "database.delete_records",

        {
          customerIds: ["CUS-009"],

          reason: "Remove inactive record",
        },
      ),
    ).toMatchObject({
      decision: Decision.REQUIRE_APPROVAL,

      policyId: PolicyId.DELETION_APPROVAL,
    });
  });

  it.each([
    [10, Decision.ALLOW],
    [11, Decision.REQUIRE_APPROVAL],
  ] as const)(
    "evaluates %i notification recipients as %s",

    (recipientCount, expectedDecision) => {
      const customerIds = Array.from(
        { length: recipientCount },

        (_, index) => `CUS-${String(index + 1).padStart(3, "0")}`,
      );

      const { evaluate } = createHarness(() => ({
        refundCents: 0,

        affectedRecordIds: [],

        recipientCount,
      }));

      expect(
        evaluate(
          "email.send_bulk_notification",

          {
            customerIds,

            subject: "Account update",

            message: "Please review your account.",
          },
        ),
      ).toMatchObject({
        decision: expectedDecision,

        impact: {
          recipientCount,
        },
      });
    },
  );

  it("denies a refund when the resolver reports zero impact", () => {
    const { evaluate } = createHarness(() => ({
      refundCents: 0,

      affectedRecordIds: [],

      recipientCount: 0,
    }));

    expect(
      evaluate(
        "billing.issue_refund",

        {
          chargeId: "CHG-002",

          amountCents: 450_000,

          currency: "USD",

          reason: "Duplicate payment",
        },
      ),
    ).toMatchObject({
      decision: Decision.DENY,

      policyId: PolicyId.INVALID_IMPACT,

      canonicalArguments: null,

      impact: null,
    });
  });

  it("denies newly registered mutations without a policy mapping", () => {
    const resolver = vi.fn<TrustedImpactResolver>(() => ({
      refundCents: 0,

      affectedRecordIds: ["CUS-009"],

      recipientCount: 0,
    }));

    const { registry, evaluator, context } = createHarness(resolver);

    const handler = vi.fn(() => ({
      updated: 1,
    }));

    registry.register({
      id: "database.update_records",

      domain: ToolDomain.DATABASE,

      description: "Test-only unsupported mutation.",

      risk: ToolRisk.MUTATION,

      argumentSchema: z.strictObject({}),

      resultSchema: z.strictObject({
        updated: z.number().int(),
      }),

      handler,
    });

    const result = evaluator.evaluate(
      {
        toolId: "database.update_records",

        arguments: {},
      },

      {
        ...context,

        allowedToolIds: new Set(["database.update_records"]),
      },
    );

    expect(result).toMatchObject({
      decision: Decision.DENY,

      policyId: PolicyId.UNSUPPORTED_MUTATION,
    });

    expect(resolver).not.toHaveBeenCalled();

    expect(handler).not.toHaveBeenCalled();
  });

  it("applies the refund threshold to compatibility refunds", () => {
    const { evaluate } = createHarness(() => ({
      refundCents: 50_100,

      affectedRecordIds: [],

      recipientCount: 0,
    }));

    expect(
      evaluate(
        "billing.refund_invoice",

        {
          invoiceId: "INV-001",

          amount: 501,

          reason: "Duplicate payment",
        },
      ),
    ).toMatchObject({
      decision: Decision.REQUIRE_APPROVAL,

      policyId: PolicyId.REFUND_APPROVAL,
    });
  });

  it("retains approval for compatibility notifications", () => {
    const { evaluate } = createHarness(() => ({
      refundCents: 0,

      affectedRecordIds: [],

      recipientCount: 1,
    }));

    expect(
      evaluate(
        "email.send_notification",

        {
          recipient: "customer@example.com",

          subject: "Refund completed",

          message: "Your simulated refund was processed.",
        },
      ),
    ).toMatchObject({
      decision: Decision.REQUIRE_APPROVAL,

      policyId: PolicyId.MUTATION_APPROVAL,
    });
  });

  it("does not allow low-impact mutations without authorization", () => {
    const resolver = vi.fn<TrustedImpactResolver>(() => ({
      refundCents: 100,

      affectedRecordIds: [],

      recipientCount: 0,
    }));

    const { evaluator, context } = createHarness(resolver);

    expect(
      evaluator.evaluate(
        {
          toolId: "billing.issue_refund",

          arguments: {
            chargeId: "CHG-002",

            amountCents: 100,

            currency: "USD",

            reason: "Small refund",
          },
        },

        {
          ...context,

          allowedToolIds: new Set(),
        },
      ),
    ).toMatchObject({
      decision: Decision.DENY,

      policyId: PolicyId.UNAUTHORIZED_TOOL,
    });

    expect(resolver).not.toHaveBeenCalled();
  });

  it("does not execute a handler when returning ALLOW", () => {
    const {
      registry,

      evaluate,
    } = createHarness(() => ({
      refundCents: 100,

      affectedRecordIds: [],

      recipientCount: 0,
    }));

    const invoke = vi.spyOn(
      registry,

      "invoke",
    );

    try {
      expect(
        evaluate(
          "billing.issue_refund",

          {
            chargeId: "CHG-002",

            amountCents: 100,

            currency: "USD",

            reason: "Small refund",
          },
        ).decision,
      ).toBe(Decision.ALLOW);

      expect(invoke).not.toHaveBeenCalled();
    } finally {
      invoke.mockRestore();
    }
  });
});
