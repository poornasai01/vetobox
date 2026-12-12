import type { JsonValue } from "../execution/execution.types.js";

import type { RunImpactBudget } from "./run-impact-budget.js";

export const PolicyDecisionType = {
  ALLOW: "ALLOW",
  REQUIRE_APPROVAL: "REQUIRE_APPROVAL",
  DENY: "DENY",
} as const;

export type PolicyDecisionType =
  (typeof PolicyDecisionType)[keyof typeof PolicyDecisionType];

export const PolicyId = {
  UNKNOWN_TOOL: "policy.unknown_tool",

  DISABLED_TOOL: "policy.disabled_tool",

  UNAUTHORIZED_TOOL: "policy.unauthorized_tool",

  INVALID_ARGUMENTS: "policy.invalid_arguments",

  INVALID_IMPACT: "policy.invalid_impact",

  UNSUPPORTED_RISK: "policy.unsupported_risk",

  EVALUATION_FAILED: "policy.evaluation_failed",

  SCOPED_READ: "policy.scoped_read",

  MUTATION_APPROVAL: "policy.mutation_approval",

  REFUND_WITHIN_LIMIT: "policy.refund_within_limit",

  REFUND_APPROVAL: "policy.refund_approval",

  UPDATE_WITHIN_LIMIT: "policy.update_within_limit",

  UPDATE_APPROVAL: "policy.update_approval",

  DELETION_APPROVAL: "policy.deletion_approval",

  NOTIFICATION_WITHIN_LIMIT: "policy.notification_within_limit",

  NOTIFICATION_APPROVAL: "policy.notification_approval",

  UNSUPPORTED_MUTATION: "policy.unsupported_mutation",

  CUMULATIVE_REFUND_APPROVAL: "policy.cumulative_refund_approval",

  CUMULATIVE_UPDATE_APPROVAL: "policy.cumulative_update_approval",

  CUMULATIVE_NOTIFICATION_APPROVAL: "policy.cumulative_notification_approval",

  INVALID_BUDGET: "policy.invalid_budget",
} as const;

export type PolicyId = (typeof PolicyId)[keyof typeof PolicyId];

export interface TrustedImpact {
  readonly refundCents: number;

  readonly affectedRecordIds: readonly string[];

  readonly recipientCount: number;
}

export interface PolicyContext {
  readonly sessionId: string;

  readonly runId: string;

  readonly allowedToolIds: ReadonlySet<string>;

  readonly budget?: RunImpactBudget;
}

export interface PolicyRequest {
  readonly toolId: string;

  readonly arguments: unknown;
}

interface PolicyDecisionBase {
  readonly policyId: PolicyId;

  readonly reason: string;
}

export interface AllowedPolicyDecision extends PolicyDecisionBase {
  readonly decision: typeof PolicyDecisionType.ALLOW;

  readonly canonicalArguments: JsonValue;

  readonly impact: TrustedImpact;
}

export interface ApprovalPolicyDecision extends PolicyDecisionBase {
  readonly decision: typeof PolicyDecisionType.REQUIRE_APPROVAL;

  readonly canonicalArguments: JsonValue;

  readonly impact: TrustedImpact;
}

export interface DeniedPolicyDecision extends PolicyDecisionBase {
  readonly decision: typeof PolicyDecisionType.DENY;

  readonly canonicalArguments: null;

  readonly impact: null;
}

export type PolicyDecision =
  AllowedPolicyDecision | ApprovalPolicyDecision | DeniedPolicyDecision;
