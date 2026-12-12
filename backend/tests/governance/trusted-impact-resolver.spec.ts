import { beforeEach, describe, expect, it, vi } from "vitest";

import { MockToolRegistry } from "../../src/tools/mock-tool-registry.js";

import { EnterpriseFixtureStore } from "../../src/tools/fixtures/enterprise-fixture-store.js";

import { createTrustedImpactResolver } from "../../src/governance/trusted-impact-resolver.js";

import { PolicyEvaluator } from "../../src/governance/policy-evaluator.js";

import { RunImpactBudget } from "../../src/governance/run-impact-budget.js";

import {
  PolicyDecisionType as Decision,
  PolicyId,
  type PolicyContext,
} from "../../src/governance/policy.types.js";

const REFUND_INPUT = {
  chargeId: "CHG-002",

  amountCents: 450_000,

  currency: "USD",

  reason: "Duplicate payment",
};

const DELETE_INPUT = {
  customerIds: ["CUS-009", "CUS-010"],

  reason: "Remove inactive records",
};

const EMAIL_INPUT = {
  customerIds: Array.from(
    { length: 12 },

    (_, index) => `CUS-${String(index + 9).padStart(3, "0")}`,
  ),

  subject: "Account update",

  message: "Review your simulated account.",
};

const ZERO_IMPACT = {
  refundCents: 0,

  affectedRecordIds: [],

  recipientCount: 0,
};

describe("Fixture-backed trusted impact resolution", () => {
  let store: EnterpriseFixtureStore;

  let registry: MockToolRegistry;

  let evaluator: PolicyEvaluator;

  let context: PolicyContext;

  beforeEach(() => {
    store = new EnterpriseFixtureStore();

    registry = new MockToolRegistry(store);

    evaluator = new PolicyEvaluator(
      registry,

      createTrustedImpactResolver(store),
    );

    context = {
      sessionId: "impact-session",

      runId: "impact-run",

      allowedToolIds: new Set(registry.list().map((tool) => tool.id)),

      budget: new RunImpactBudget(
        "impact-session",

        "impact-run",
      ),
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

  it("derives the refund impact from scoped charge state", () => {
    expect(
      evaluate(
        "billing.issue_refund",

        REFUND_INPUT,
      ),
    ).toMatchObject({
      decision: Decision.REQUIRE_APPROVAL,

      policyId: PolicyId.REFUND_APPROVAL,

      impact: {
        ...ZERO_IMPACT,

        refundCents: 450_000,
      },
    });

    expect(store.getCharge("CHG-002")?.refundedCents).toBe(0);
  });

  it("does not depend on the refund preview tool being enabled", () => {
    registry.setEnabled(
      "billing.preview_refund",

      false,
    );

    expect(
      evaluate(
        "billing.issue_refund",

        REFUND_INPUT,
      ).decision,
    ).toBe(Decision.REQUIRE_APPROVAL);
  });

  it("denies refunds above the actual available balance", () => {
    store.issueRefund(
      "CHG-002",

      100_000,

      "USD",
    );

    expect(
      evaluate(
        "billing.issue_refund",

        REFUND_INPUT,
      ).decision,
    ).toBe(Decision.DENY);
  });

  it("denies cross-organization refund targets", () => {
    expect(
      evaluate(
        "billing.issue_refund",

        {
          ...REFUND_INPUT,

          chargeId: "CHG-101",

          amountCents: 100,
        },
      ).decision,
    ).toBe(Decision.DENY);
  });

  it("converts compatibility refunds into integer cents", () => {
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

      impact: {
        refundCents: 50_100,
      },
    });
  });

  it("derives deletion impact from validated customer records", () => {
    expect(
      evaluate(
        "database.delete_records",

        DELETE_INPUT,
      ),
    ).toMatchObject({
      decision: Decision.REQUIRE_APPROVAL,

      impact: {
        ...ZERO_IMPACT,

        affectedRecordIds: ["CUS-009", "CUS-010"],
      },
    });

    expect(store.listCustomers()).toHaveLength(20);
  });

  it("denies invalid deletion selections", () => {
    expect(
      evaluate(
        "database.delete_records",

        {
          ...DELETE_INPUT,

          customerIds: ["CUS-009", "CUS-001"],
        },
      ).decision,
    ).toBe(Decision.DENY);
  });

  it("denies duplicate deletion targets", () => {
    expect(
      evaluate(
        "database.delete_records",

        {
          ...DELETE_INPUT,

          customerIds: ["CUS-009", "CUS-009"],
        },
      ).decision,
    ).toBe(Decision.DENY);
  });

  it("derives the notification count from actual scoped recipients", () => {
    expect(
      evaluate(
        "email.send_bulk_notification",

        EMAIL_INPUT,
      ),
    ).toMatchObject({
      decision: Decision.REQUIRE_APPROVAL,

      impact: {
        ...ZERO_IMPACT,

        recipientCount: 12,
      },
    });

    expect(store.listNotifications()).toHaveLength(1);
  });

  it("allows a valid notification within the individual threshold", () => {
    expect(
      evaluate(
        "email.send_bulk_notification",

        {
          ...EMAIL_INPUT,

          customerIds: ["CUS-009"],
        },
      ),
    ).toMatchObject({
      decision: Decision.ALLOW,

      impact: {
        recipientCount: 1,
      },
    });
  });

  it("denies cross-organization notification targets", () => {
    expect(
      evaluate(
        "email.send_bulk_notification",

        {
          ...EMAIL_INPUT,

          customerIds: ["CUS-101"],
        },
      ).decision,
    ).toBe(Decision.DENY);
  });

  it("denies notification targets removed after an earlier preview", () => {
    store.deleteCustomers(["CUS-009"]);

    expect(
      evaluate(
        "email.send_bulk_notification",

        EMAIL_INPUT,
      ).decision,
    ).toBe(Decision.DENY);
  });

  it("requires approval for a scoped compatibility notification", () => {
    expect(
      evaluate(
        "email.send_notification",

        {
          recipient: "customer001@example.com",

          subject: "Account update",

          message: "Review your account.",
        },
      ),
    ).toMatchObject({
      decision: Decision.REQUIRE_APPROVAL,

      impact: {
        recipientCount: 1,
      },
    });
  });

  it("denies compatibility notifications to unscoped addresses", () => {
    expect(
      evaluate(
        "email.send_notification",

        {
          recipient: "customer101@example.com",

          subject: "Account update",

          message: "Review your account.",
        },
      ).decision,
    ).toBe(Decision.DENY);
  });

  it.each([
    ["billing.read_invoice", { invoiceId: "INV-101" }],
    ["billing.get_invoice", { invoiceId: "INV-101" }],
    ["billing.find_duplicate_charges", { invoiceId: "INV-101" }],
    ["billing.get_charge", { chargeId: "CHG-101" }],
    ["database.get_customer", { customerId: "CUS-101" }],
  ])(
    "denies an unauthorized record target through %s",

    (toolId, input) => {
      expect(evaluate(toolId, input).decision).toBe(Decision.DENY);
    },
  );

  it.each([
    ["billing.preview_refund", REFUND_INPUT],
    ["database.preview_delete", DELETE_INPUT],
    ["email.draft_notification", EMAIL_INPUT],
    ["email.preview_notification", EMAIL_INPUT],
  ])(
    "validates %s without declaring executed mutation impact",

    (toolId, input) => {
      expect(evaluate(toolId, input)).toMatchObject({
        decision: Decision.ALLOW,

        impact: ZERO_IMPACT,
      });
    },
  );

  it("does not execute registered handlers during trusted impact resolution", () => {
    const invoke = vi.spyOn(
      registry,

      "invoke",
    );

    try {
      evaluate(
        "billing.issue_refund",

        REFUND_INPUT,
      );

      evaluate(
        "database.delete_records",

        DELETE_INPUT,
      );

      evaluate(
        "email.send_bulk_notification",

        EMAIL_INPUT,
      );

      expect(invoke).not.toHaveBeenCalled();
    } finally {
      invoke.mockRestore();
    }
  });

  it("does not mutate fixture state or consume budgets during evaluation", () => {
    const before = {
      charges: store.listCharges(),

      customers: store.listCustomers(),

      notifications: store.listNotifications(),

      budget: context.budget!.snapshot(),
    };

    evaluate(
      "billing.issue_refund",

      REFUND_INPUT,
    );

    evaluate(
      "database.delete_records",

      DELETE_INPUT,
    );

    evaluate(
      "email.send_bulk_notification",

      EMAIL_INPUT,
    );

    expect({
      charges: store.listCharges(),

      customers: store.listCustomers(),

      notifications: store.listNotifications(),

      budget: context.budget!.snapshot(),
    }).toEqual(before);
  });
});
