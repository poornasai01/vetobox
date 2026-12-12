import type { JsonValue } from "../execution/execution.types.js";

import type { BoundApproval } from "./approval.types.js";

import type { PolicyId, TrustedImpact } from "./policy.types.js";

export const DispatchStatus = {
  COMPLETED: "COMPLETED",

  AWAITING_APPROVAL: "AWAITING_APPROVAL",

  DENIED: "DENIED",

  FAILED: "FAILED",

  BLOCKED: "BLOCKED",

  VETOED: "VETOED",

  EXPIRED: "EXPIRED",

  CANCELLED: "CANCELLED",

  INVALID_DECISION: "INVALID_DECISION",
} as const;

export type DispatchStatus =
  (typeof DispatchStatus)[keyof typeof DispatchStatus];

export interface CompletedDispatch {
  readonly status: typeof DispatchStatus.COMPLETED;

  readonly toolId: string;

  readonly result: JsonValue;

  readonly policyId: PolicyId;

  readonly impact: TrustedImpact;

  readonly approvalId: string | null;
}

export const DispatcherLifecycle = {
  ACTIVE: "ACTIVE",

  VETOED: "VETOED",

  CANCELLED: "CANCELLED",

  EXPIRED: "EXPIRED",

  TIMED_OUT: "TIMED_OUT",

  DENIED: "DENIED",

  FAILED: "FAILED",

  COMPLETED: "COMPLETED",
} as const;

export type DispatcherLifecycle =
  (typeof DispatcherLifecycle)[keyof typeof DispatcherLifecycle];

export interface DispatcherLifecycleSnapshot {
  readonly state: DispatcherLifecycle;

  readonly sessionId: string;

  readonly runId: string;

  readonly terminalApproval: BoundApproval | null;
}

export interface AwaitingApprovalDispatch {
  readonly status: typeof DispatchStatus.AWAITING_APPROVAL;

  readonly approval: BoundApproval;
}

export interface DeniedDispatch {
  readonly status: typeof DispatchStatus.DENIED;

  readonly policyId: PolicyId;

  readonly reason: string;
}

export interface FailedDispatch {
  readonly status: typeof DispatchStatus.FAILED;

  readonly reason: string;
}

export interface BlockedDispatch {
  readonly status: typeof DispatchStatus.BLOCKED;

  readonly reason: string;
}

export interface InvalidDecisionDispatch {
  readonly status: typeof DispatchStatus.INVALID_DECISION;

  readonly reason: string;
}

export interface TerminalApprovalDispatch {
  readonly status:
    | typeof DispatchStatus.VETOED
    | typeof DispatchStatus.EXPIRED
    | typeof DispatchStatus.CANCELLED;

  readonly approval: BoundApproval;
}

export type DispatchResult =
  | CompletedDispatch
  | AwaitingApprovalDispatch
  | DeniedDispatch
  | FailedDispatch
  | BlockedDispatch
  | InvalidDecisionDispatch
  | TerminalApprovalDispatch;
