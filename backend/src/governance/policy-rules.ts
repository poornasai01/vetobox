import {
  PolicyDecisionType,
  PolicyId,
  type TrustedImpact,
} from "./policy.types.js";

export const POLICY_THRESHOLDS = Object.freeze({
  refundCents: 50_000,
  updatedRecords: 3,
  notificationRecipients: 10,
});

export const MutationOperation = {
  REFUND: "refund",
  UPDATE: "update",
  DELETE: "delete",
  NOTIFY: "notify",
  LEGACY_NOTIFY: "legacy_notify",
} as const;

export type MutationOperation =
  (typeof MutationOperation)[keyof typeof MutationOperation];

export interface MutationRuleDecision {
  readonly decision: PolicyDecisionType;

  readonly policyId: PolicyId;

  readonly reason: string;
}

export function resolveMutationOperation(
  toolId: string,
): MutationOperation | undefined {
  switch (toolId) {
    case "billing.issue_refund":
    case "billing.refund_invoice":
      return MutationOperation.REFUND;

    case "database.delete_records":
      return MutationOperation.DELETE;

    case "email.send_bulk_notification":
      return MutationOperation.NOTIFY;

    case "email.send_notification":
      return MutationOperation.LEGACY_NOTIFY;

    default:
      return undefined;
  }
}

function invalidImpact(): MutationRuleDecision {
  return {
    decision: PolicyDecisionType.DENY,

    policyId: PolicyId.INVALID_IMPACT,

    reason: "The trusted impact does not match the mutation operation.",
  };
}

export function evaluateMutationRule(
  operation: MutationOperation,

  impact: TrustedImpact,
): MutationRuleDecision {
  const { refundCents, affectedRecordIds, recipientCount } = impact;

  const recordCount = affectedRecordIds.length;

  if (
    !Number.isSafeInteger(refundCents) ||
    refundCents < 0 ||
    !Number.isSafeInteger(recipientCount) ||
    recipientCount < 0 ||
    recipientCount > 100 ||
    recordCount > 100 ||
    new Set(affectedRecordIds).size !== recordCount ||
    affectedRecordIds.some(
      (id) =>
        typeof id !== "string" || id.trim().length === 0 || id.length > 128,
    )
  ) {
    return invalidImpact();
  }

  switch (operation) {
    case MutationOperation.REFUND: {
      if (refundCents <= 0 || recordCount !== 0 || recipientCount !== 0) {
        return invalidImpact();
      }

      if (refundCents > POLICY_THRESHOLDS.refundCents) {
        return {
          decision: PolicyDecisionType.REQUIRE_APPROVAL,

          policyId: PolicyId.REFUND_APPROVAL,

          reason: "The refund exceeds the $500 approval threshold.",
        };
      }

      return {
        decision: PolicyDecisionType.ALLOW,

        policyId: PolicyId.REFUND_WITHIN_LIMIT,

        reason: "The refund is within the automatic approval limit.",
      };
    }

    case MutationOperation.UPDATE: {
      if (recordCount === 0 || refundCents !== 0 || recipientCount !== 0) {
        return invalidImpact();
      }

      if (recordCount > POLICY_THRESHOLDS.updatedRecords) {
        return {
          decision: PolicyDecisionType.REQUIRE_APPROVAL,

          policyId: PolicyId.UPDATE_APPROVAL,

          reason: "Updating more than three records requires approval.",
        };
      }

      return {
        decision: PolicyDecisionType.ALLOW,

        policyId: PolicyId.UPDATE_WITHIN_LIMIT,

        reason: "The update is within the automatic approval limit.",
      };
    }

    case MutationOperation.DELETE: {
      if (recordCount === 0 || refundCents !== 0 || recipientCount !== 0) {
        return invalidImpact();
      }

      return {
        decision: PolicyDecisionType.REQUIRE_APPROVAL,

        policyId: PolicyId.DELETION_APPROVAL,

        reason: "Deleting any customer record requires human approval.",
      };
    }

    case MutationOperation.NOTIFY: {
      if (recipientCount === 0 || refundCents !== 0 || recordCount !== 0) {
        return invalidImpact();
      }

      if (recipientCount > POLICY_THRESHOLDS.notificationRecipients) {
        return {
          decision: PolicyDecisionType.REQUIRE_APPROVAL,

          policyId: PolicyId.NOTIFICATION_APPROVAL,

          reason: "Notifying more than ten recipients requires approval.",
        };
      }

      return {
        decision: PolicyDecisionType.ALLOW,

        policyId: PolicyId.NOTIFICATION_WITHIN_LIMIT,

        reason: "The recipient count is within the automatic approval limit.",
      };
    }

    case MutationOperation.LEGACY_NOTIFY: {
      if (recipientCount !== 1 || refundCents !== 0 || recordCount !== 0) {
        return invalidImpact();
      }

      return {
        decision: PolicyDecisionType.REQUIRE_APPROVAL,

        policyId: PolicyId.MUTATION_APPROVAL,

        reason: "The compatibility notification requires human approval.",
      };
    }

    default:
      return {
        decision: PolicyDecisionType.DENY,

        policyId: PolicyId.UNSUPPORTED_MUTATION,

        reason: "The mutation operation has no supported policy.",
      };
  }
}
