import type { JsonValue } from "../execution/execution.types.js";

import type { PolicyId, TrustedImpact } from "./policy.types.js";

export const ApprovalStatus = {
  PENDING: "PENDING",

  APPROVED: "APPROVED",

  VETOED: "VETOED",

  EXPIRED: "EXPIRED",

  CANCELLED: "CANCELLED",
} as const;

export type ApprovalStatus =
  (typeof ApprovalStatus)[keyof typeof ApprovalStatus];

export const ApprovalDecision = {
  APPROVE: "APPROVE",

  VETO: "VETO",
} as const;

export type ApprovalDecision =
  (typeof ApprovalDecision)[keyof typeof ApprovalDecision];

export type ImmutableJsonValue =
  | string
  | number
  | boolean
  | null
  | readonly ImmutableJsonValue[]
  | {
      readonly [key: string]: ImmutableJsonValue;
    };

export interface ApprovalIdentity {
  readonly sessionId: string;

  readonly runId: string;
}

export interface BoundApproval extends ApprovalIdentity {
  readonly id: string;

  readonly toolId: string;

  readonly arguments: ImmutableJsonValue;

  readonly policyId: PolicyId;

  readonly reason: string;

  readonly impact: TrustedImpact;

  readonly requestedAt: string;

  readonly expiresAt: string;

  readonly status: ApprovalStatus;

  readonly resolvedAt: string | null;
}

export interface ResolveApprovalInput extends ApprovalIdentity {
  readonly approvalId: string;

  readonly decision: ApprovalDecision;
}

export interface ApprovedInvocation extends ApprovalIdentity {
  readonly approvalId: string;

  readonly toolId: string;

  readonly canonicalArguments: JsonValue;

  readonly policyId: PolicyId;

  readonly impact: TrustedImpact;
}

export type ApprovalResolution =
  | {
      readonly status: typeof ApprovalStatus.APPROVED;

      readonly approval: BoundApproval;

      readonly invocation: ApprovedInvocation;
    }
  | {
      readonly status: typeof ApprovalStatus.VETOED;

      readonly approval: BoundApproval;
    };
