import type { PolicyId, TrustedImpact } from "../governance/policy.types.js";

export type JsonPrimitive = string | number | boolean | null;

export type JsonValue =
  JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

export const ExecutionStatus = {
  CREATED: "CREATED",
  RUNNING: "RUNNING",
  AWAITING_APPROVAL: "AWAITING_APPROVAL",
  COMPLETED: "COMPLETED",
  VETOED: "VETOED",
  DENIED: "DENIED",
  FAILED: "FAILED",
  CANCELLED: "CANCELLED",
  TIMED_OUT: "TIMED_OUT",
} as const;

export type ExecutionStatus =
  (typeof ExecutionStatus)[keyof typeof ExecutionStatus];

export const ExecutionErrorCode = {
  INVALID_SCRIPT: "INVALID_SCRIPT",
  SCRIPT_ERROR: "SCRIPT_ERROR",
  RUNTIME_ERROR: "RUNTIME_ERROR",
  INVALID_RESULT: "INVALID_RESULT",
  POLICY_DENIED: "POLICY_DENIED",
  HUMAN_VETO: "HUMAN_VETO",
  EXECUTION_CANCELLED: "EXECUTION_CANCELLED",
  EXECUTION_TIMEOUT: "EXECUTION_TIMEOUT",
  APPROVAL_EXPIRED: "APPROVAL_EXPIRED",
  RESOURCE_LIMIT_EXCEEDED: "RESOURCE_LIMIT_EXCEEDED",
  TOOL_ERROR: "TOOL_ERROR",
  INTERNAL_ERROR: "INTERNAL_ERROR",
} as const;

export type ExecutionErrorCode =
  (typeof ExecutionErrorCode)[keyof typeof ExecutionErrorCode];

export interface ExecutionInput {
  sessionId: string;
  code: string;
  connectionId?: string;
}

export interface ExecutionError {
  code: ExecutionErrorCode;
  message: string;
}

export interface PendingApproval {
  readonly id: string;

  readonly toolName: string;

  readonly arguments: JsonValue;

  readonly requestedAt: string;

  readonly sessionId?: string;

  readonly runId?: string;

  readonly expiresAt?: string;

  readonly policyId?: PolicyId;

  readonly reason?: string;

  readonly impact?: TrustedImpact;
}

export interface ExecutionSnapshot {
  readonly id: string;
  readonly sessionId: string;
  readonly connectionId?: string;
  readonly status: ExecutionStatus;

  readonly createdAt: string;
  readonly startedAt: string | null;
  readonly completedAt: string | null;

  readonly result: JsonValue | null;
  readonly error: ExecutionError | null;
  readonly pendingApproval?: PendingApproval;
}

export type ExecutionOutcome =
  | {
      status: typeof ExecutionStatus.COMPLETED;
      result: JsonValue;
    }
  | {
      status:
        | typeof ExecutionStatus.VETOED
        | typeof ExecutionStatus.DENIED
        | typeof ExecutionStatus.FAILED
        | typeof ExecutionStatus.CANCELLED
        | typeof ExecutionStatus.TIMED_OUT;
      error: ExecutionError;
    };
