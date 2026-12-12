import { beforeEach, describe, expect, it, vi } from "vitest";

import { MockToolRegistry } from "../../src/tools/mock-tool-registry.js";

import {
  PolicyEvaluator,
  type TrustedImpactResolver,
} from "../../src/governance/policy-evaluator.js";

import { RunImpactBudget } from "../../src/governance/run-impact-budget.js";

import {
  PolicyDecisionType as Decision,
  PolicyId,
  type PolicyContext,
  type TrustedImpact,
} from "../../src/governance/policy.types.js";

const READ_INPUT = {
  invoiceId: "INV-001",
};

const REFUND_INPUT = {
  chargeId: "CHG-002",

  amountCents: 450_000,

  currency: "USD",

  reason: "Duplicate payment",
};

const ZERO_IMPACT: TrustedImpact = {
  refundCents: 0,

  affectedRecordIds: [],

  recipientCount: 0,
};

const REFUND_IMPACT: TrustedImpact = {
  refundCents: 450_000,

  affectedRecordIds: [],

  recipientCount: 0,
};

describe("PolicyEvaluator", () => {
  let registry: MockToolRegistry;

  let evaluator: PolicyEvaluator;

  let context: PolicyContext;

  let resolver: ReturnType<typeof vi.fn<TrustedImpactResolver>>;

  beforeEach(() => {
    registry = new MockToolRegistry();

    resolver = vi.fn<TrustedImpactResolver>((toolId) =>
      toolId === "billing.issue_refund" ? REFUND_IMPACT : ZERO_IMPACT,
    );

    evaluator = new PolicyEvaluator(
      registry,

      resolver,
    );

    context = {
      sessionId: "policy-session",

      runId: "policy-run",

      budget: new RunImpactBudget(
        "policy-session",

        "policy-run",
      ),

      allowedToolIds: new Set([
        "billing.read_invoice",

        "billing.issue_refund",

        "database.search_customers",
      ]),
    };
  });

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

  it("allows a valid authorized read", () => {
    expect(
      evaluate(
        "billing.read_invoice",

        READ_INPUT,
      ),
    ).toEqual({
      decision: Decision.ALLOW,

      policyId: PolicyId.SCOPED_READ,

      reason: "The read operation is enabled, authorized and validated.",

      canonicalArguments: READ_INPUT,

      impact: ZERO_IMPACT,
    });
  });

  it("requires human approval for a refund above the threshold", () => {
    expect(
      evaluate(
        "billing.issue_refund",

        REFUND_INPUT,
      ),
    ).toMatchObject({
      decision: Decision.REQUIRE_APPROVAL,

      policyId: PolicyId.REFUND_APPROVAL,

      canonicalArguments: REFUND_INPUT,

      impact: REFUND_IMPACT,
    });
  });

  it("denies unknown tools", () => {
    expect(
      evaluate(
        "billing.unknown",

        {},
      ),
    ).toMatchObject({
      decision: Decision.DENY,

      policyId: PolicyId.UNKNOWN_TOOL,

      canonicalArguments: null,

      impact: null,
    });

    expect(resolver).not.toHaveBeenCalled();
  });

  it("denies disabled tools", () => {
    registry.setEnabled(
      "billing.read_invoice",

      false,
    );

    expect(
      evaluate(
        "billing.read_invoice",

        READ_INPUT,
      ),
    ).toMatchObject({
      decision: Decision.DENY,

      policyId: PolicyId.DISABLED_TOOL,
    });

    expect(resolver).not.toHaveBeenCalled();
  });

  it("denies unauthorized registered tools", () => {
    expect(
      evaluate(
        "database.delete_records",

        {
          customerIds: ["CUS-009"],

          reason: "Remove record",
        },
      ),
    ).toMatchObject({
      decision: Decision.DENY,

      policyId: PolicyId.UNAUTHORIZED_TOOL,
    });

    expect(resolver).not.toHaveBeenCalled();
  });

  it("fails closed for an empty permission allowlist", () => {
    const result = evaluator.evaluate(
      {
        toolId: "billing.read_invoice",

        arguments: READ_INPUT,
      },

      {
        ...context,

        allowedToolIds: new Set(),
      },
    );

    expect(result).toMatchObject({
      decision: Decision.DENY,

      policyId: PolicyId.UNAUTHORIZED_TOOL,
    });
  });

  it("denies invalid arguments before impact resolution", () => {
    expect(
      evaluate(
        "billing.issue_refund",

        {
          ...REFUND_INPUT,

          amountCents: -100,
        },
      ),
    ).toMatchObject({
      decision: Decision.DENY,

      policyId: PolicyId.INVALID_ARGUMENTS,
    });

    expect(resolver).not.toHaveBeenCalled();
  });

  it("rejects additional agent-declared impact fields", () => {
    expect(
      evaluate(
        "billing.issue_refund",

        {
          ...REFUND_INPUT,

          impact: {
            refundCents: 0,
          },
        },
      ),
    ).toMatchObject({
      decision: Decision.DENY,

      policyId: PolicyId.INVALID_ARGUMENTS,
    });
  });

  it("passes canonical arguments to the trusted impact resolver", () => {
    evaluate(
      "database.search_customers",

      {
        status: "inactive",
      },
    );

    expect(resolver).toHaveBeenCalledWith(
      "database.search_customers",

      {
        query: "",

        status: "inactive",

        limit: 50,
      },

      context,
    );
  });

  it("denies empty session identifiers", () => {
    expect(
      evaluator.evaluate(
        {
          toolId: "billing.read_invoice",

          arguments: READ_INPUT,
        },

        {
          ...context,

          sessionId: "",
        },
      ),
    ).toMatchObject({
      decision: Decision.DENY,

      policyId: PolicyId.EVALUATION_FAILED,
    });
  });

  it("denies empty execution identifiers", () => {
    expect(
      evaluator.evaluate(
        {
          toolId: "billing.read_invoice",

          arguments: READ_INPUT,
        },

        {
          ...context,

          runId: "",
        },
      ),
    ).toMatchObject({
      decision: Decision.DENY,

      policyId: PolicyId.EVALUATION_FAILED,
    });
  });

  it("denies negative trusted refund impact", () => {
    resolver.mockReturnValue({
      ...REFUND_IMPACT,

      refundCents: -100,
    });

    expect(
      evaluate(
        "billing.issue_refund",

        REFUND_INPUT,
      ),
    ).toMatchObject({
      decision: Decision.DENY,

      policyId: PolicyId.INVALID_IMPACT,
    });
  });

  it("denies fractional trusted refund impact", () => {
    resolver.mockReturnValue({
      ...REFUND_IMPACT,

      refundCents: 10.5,
    });

    expect(
      evaluate(
        "billing.issue_refund",

        REFUND_INPUT,
      ),
    ).toMatchObject({
      decision: Decision.DENY,

      policyId: PolicyId.INVALID_IMPACT,
    });
  });

  it("denies duplicate affected record identifiers", () => {
    resolver.mockReturnValue({
      refundCents: 0,

      affectedRecordIds: ["CUS-009", "CUS-009"],

      recipientCount: 0,
    });

    expect(
      evaluate(
        "billing.issue_refund",

        REFUND_INPUT,
      ),
    ).toMatchObject({
      decision: Decision.DENY,

      policyId: PolicyId.INVALID_IMPACT,
    });
  });

  it("denies invalid recipient impact", () => {
    resolver.mockReturnValue({
      ...ZERO_IMPACT,

      recipientCount: 101,
    });

    expect(
      evaluate(
        "billing.issue_refund",

        REFUND_INPUT,
      ),
    ).toMatchObject({
      decision: Decision.DENY,

      policyId: PolicyId.INVALID_IMPACT,
    });
  });

  it("denies mutation impact associated with a read tool", () => {
    resolver.mockReturnValue(REFUND_IMPACT);

    expect(
      evaluate(
        "billing.read_invoice",

        READ_INPUT,
      ),
    ).toMatchObject({
      decision: Decision.DENY,

      policyId: PolicyId.INVALID_IMPACT,
    });
  });

  it("fails closed when trusted impact resolution throws", () => {
    resolver.mockImplementation(() => {
      throw new Error("Internal sensitive fixture information");
    });

    const result = evaluate(
      "billing.issue_refund",

      REFUND_INPUT,
    );

    expect(result).toMatchObject({
      decision: Decision.DENY,

      policyId: PolicyId.EVALUATION_FAILED,

      canonicalArguments: null,

      impact: null,
    });

    expect(JSON.stringify(result)).not.toContain(
      "Internal sensitive fixture information",
    );
  });

  it("produces deterministic decisions", () => {
    expect(
      evaluate(
        "billing.issue_refund",

        REFUND_INPUT,
      ),
    ).toEqual(
      evaluate(
        "billing.issue_refund",

        REFUND_INPUT,
      ),
    );
  });

  it("does not execute tool handlers during evaluation", () => {
    const invoke = vi.spyOn(
      registry,

      "invoke",
    );

    try {
      evaluate(
        "billing.read_invoice",

        READ_INPUT,
      );

      evaluate(
        "billing.issue_refund",

        REFUND_INPUT,
      );

      expect(invoke).not.toHaveBeenCalled();
    } finally {
      invoke.mockRestore();
    }
  });

  it("does not allow the impact resolver to change canonical arguments", () => {
    resolver.mockImplementation((_toolId, args) => {
      Object.assign(args!, {
        amountCents: 1,
      });

      return REFUND_IMPACT;
    });

    const result = evaluate(
      "billing.issue_refund",

      REFUND_INPUT,
    );

    expect(result).toMatchObject({
      canonicalArguments: {
        amountCents: 450_000,
      },

      impact: {
        refundCents: 450_000,
      },
    });
  });

  it("returns immutable trusted impact snapshots", () => {
    const result = evaluate(
      "billing.issue_refund",

      REFUND_INPUT,
    );

    expect(result.impact).not.toBeNull();

    expect(Object.isFrozen(result.impact)).toBe(true);

    expect(Object.isFrozen(result.impact!.affectedRecordIds)).toBe(true);
  });

  it("does not expose validated arguments in denied decisions", () => {
    const result = evaluate(
      "billing.issue_refund",

      {
        ...REFUND_INPUT,

        currency: "INVALID",
      },
    );

    expect(result).toMatchObject({
      decision: Decision.DENY,

      canonicalArguments: null,

      impact: null,
    });

    expect(JSON.stringify(result)).not.toContain("INVALID");
  });
});
