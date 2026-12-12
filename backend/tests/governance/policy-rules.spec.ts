import { describe, expect, it } from "vitest";

import {
  PolicyDecisionType as Decision,
  PolicyId,
  type TrustedImpact,
} from "../../src/governance/policy.types.js";

import {
  POLICY_THRESHOLDS,
  MutationOperation as Operation,
  evaluateMutationRule,
  resolveMutationOperation,
} from "../../src/governance/policy-rules.js";

function createImpact(overrides: Partial<TrustedImpact> = {}): TrustedImpact {
  return {
    refundCents: 0,

    affectedRecordIds: [],

    recipientCount: 0,

    ...overrides,
  };
}

function createRecordIds(count: number): string[] {
  return Array.from(
    { length: count },

    (_, index) => `CUS-${index + 1}`,
  );
}

describe("Deterministic mutation policy rules", () => {
  it("defines the canonical demo thresholds", () => {
    expect(POLICY_THRESHOLDS).toEqual({
      refundCents: 50_000,

      updatedRecords: 3,

      notificationRecipients: 10,
    });

    expect(Object.isFrozen(POLICY_THRESHOLDS)).toBe(true);
  });

  it.each([1, 49_999, 50_000])(
    "allows a refund of %i cents within the threshold",

    (refundCents) => {
      expect(
        evaluateMutationRule(
          Operation.REFUND,

          createImpact({ refundCents }),
        ),
      ).toMatchObject({
        decision: Decision.ALLOW,

        policyId: PolicyId.REFUND_WITHIN_LIMIT,
      });
    },
  );

  it.each([50_001, 450_000])(
    "requires approval for a refund of %i cents",

    (refundCents) => {
      expect(
        evaluateMutationRule(
          Operation.REFUND,

          createImpact({ refundCents }),
        ),
      ).toMatchObject({
        decision: Decision.REQUIRE_APPROVAL,

        policyId: PolicyId.REFUND_APPROVAL,
      });
    },
  );

  it.each([0, -1, 10.5, Number.MAX_SAFE_INTEGER + 1])(
    "denies an invalid refund impact of %i cents",

    (refundCents) => {
      expect(
        evaluateMutationRule(
          Operation.REFUND,

          createImpact({ refundCents }),
        ),
      ).toMatchObject({
        decision: Decision.DENY,

        policyId: PolicyId.INVALID_IMPACT,
      });
    },
  );

  it.each([1, 2, 3])(
    "allows updating %i records",

    (count) => {
      expect(
        evaluateMutationRule(
          Operation.UPDATE,

          createImpact({
            affectedRecordIds: createRecordIds(count),
          }),
        ),
      ).toMatchObject({
        decision: Decision.ALLOW,

        policyId: PolicyId.UPDATE_WITHIN_LIMIT,
      });
    },
  );

  it.each([4, 12])(
    "requires approval for updating %i records",

    (count) => {
      expect(
        evaluateMutationRule(
          Operation.UPDATE,

          createImpact({
            affectedRecordIds: createRecordIds(count),
          }),
        ),
      ).toMatchObject({
        decision: Decision.REQUIRE_APPROVAL,

        policyId: PolicyId.UPDATE_APPROVAL,
      });
    },
  );

  it("rejects updates with no affected records", () => {
    expect(
      evaluateMutationRule(
        Operation.UPDATE,

        createImpact(),
      ),
    ).toMatchObject({
      decision: Decision.DENY,

      policyId: PolicyId.INVALID_IMPACT,
    });
  });

  it.each([1, 3, 12])(
    "requires approval for deleting %i records",

    (count) => {
      expect(
        evaluateMutationRule(
          Operation.DELETE,

          createImpact({
            affectedRecordIds: createRecordIds(count),
          }),
        ),
      ).toMatchObject({
        decision: Decision.REQUIRE_APPROVAL,

        policyId: PolicyId.DELETION_APPROVAL,
      });
    },
  );

  it("rejects deletion with no affected records", () => {
    expect(
      evaluateMutationRule(
        Operation.DELETE,

        createImpact(),
      ),
    ).toMatchObject({
      decision: Decision.DENY,

      policyId: PolicyId.INVALID_IMPACT,
    });
  });

  it.each([1, 9, 10])(
    "allows notification to %i recipients",

    (recipientCount) => {
      expect(
        evaluateMutationRule(
          Operation.NOTIFY,

          createImpact({ recipientCount }),
        ),
      ).toMatchObject({
        decision: Decision.ALLOW,

        policyId: PolicyId.NOTIFICATION_WITHIN_LIMIT,
      });
    },
  );

  it.each([11, 12, 100])(
    "requires approval for notification to %i recipients",

    (recipientCount) => {
      expect(
        evaluateMutationRule(
          Operation.NOTIFY,

          createImpact({ recipientCount }),
        ),
      ).toMatchObject({
        decision: Decision.REQUIRE_APPROVAL,

        policyId: PolicyId.NOTIFICATION_APPROVAL,
      });
    },
  );

  it.each([0, -1, 1.5, 101])(
    "rejects an invalid recipient count of %i",

    (recipientCount) => {
      expect(
        evaluateMutationRule(
          Operation.NOTIFY,

          createImpact({ recipientCount }),
        ),
      ).toMatchObject({
        decision: Decision.DENY,

        policyId: PolicyId.INVALID_IMPACT,
      });
    },
  );

  it("rejects duplicate affected record identifiers", () => {
    expect(
      evaluateMutationRule(
        Operation.DELETE,

        createImpact({
          affectedRecordIds: ["CUS-009", "CUS-009"],
        }),
      ),
    ).toMatchObject({
      decision: Decision.DENY,

      policyId: PolicyId.INVALID_IMPACT,
    });
  });

  it("rejects mixed refund and notification impact", () => {
    expect(
      evaluateMutationRule(
        Operation.REFUND,

        createImpact({
          refundCents: 100,

          recipientCount: 1,
        }),
      ),
    ).toMatchObject({
      decision: Decision.DENY,

      policyId: PolicyId.INVALID_IMPACT,
    });
  });

  it("rejects deletion with unrelated monetary impact", () => {
    expect(
      evaluateMutationRule(
        Operation.DELETE,

        createImpact({
          affectedRecordIds: ["CUS-009"],

          refundCents: 100,
        }),
      ),
    ).toMatchObject({
      decision: Decision.DENY,

      policyId: PolicyId.INVALID_IMPACT,
    });
  });

  it("requires approval for compatibility notifications", () => {
    expect(
      evaluateMutationRule(
        Operation.LEGACY_NOTIFY,

        createImpact({
          recipientCount: 1,
        }),
      ),
    ).toMatchObject({
      decision: Decision.REQUIRE_APPROVAL,

      policyId: PolicyId.MUTATION_APPROVAL,
    });
  });

  it("rejects invalid compatibility notification impact", () => {
    expect(
      evaluateMutationRule(
        Operation.LEGACY_NOTIFY,

        createImpact({
          recipientCount: 2,
        }),
      ),
    ).toMatchObject({
      decision: Decision.DENY,

      policyId: PolicyId.INVALID_IMPACT,
    });
  });
});

describe("Mutation operation mapping", () => {
  it.each([
    ["billing.issue_refund", Operation.REFUND],
    ["billing.refund_invoice", Operation.REFUND],
    ["database.delete_records", Operation.DELETE],
    ["email.send_bulk_notification", Operation.NOTIFY],
    ["email.send_notification", Operation.LEGACY_NOTIFY],
  ])(
    "maps %s to its trusted operation",

    (toolId, operation) => {
      expect(resolveMutationOperation(toolId)).toBe(operation);
    },
  );

  it.each([
    "billing.unknown",
    "billing.read_invoice",
    "database.update_records",
    "email.unknown",
  ])(
    "does not assign mutation permissions to %s",

    (toolId) => {
      expect(resolveMutationOperation(toolId)).toBeUndefined();
    },
  );
});
