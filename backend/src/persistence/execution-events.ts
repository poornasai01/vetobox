import { z } from "zod";

import {
  ExecutionStatus,
  ExecutionErrorCode,
} from "../execution/execution.types.js";

import { ApprovalStatus } from "../governance/approval.types.js";

import { PolicyDecisionType, PolicyId } from "../governance/policy.types.js";

export const ExecutionEventType = {
  STATE_CHANGED: "execution.state_changed",
  APPROVAL_REQUESTED: "approval.requested",
  APPROVAL_RESOLVED: "approval.resolved",
  POLICY_EVALUATED: "policy.evaluated",
  MUTATION_COMMITTED: "mutation.committed",
  TOOL_CALLED: "tool.called",
  TOOL_COMPLETED: "tool.completed",
  TOOL_BLOCKED: "tool.blocked",
} as const;

export type ExecutionEventType =
  (typeof ExecutionEventType)[keyof typeof ExecutionEventType];

export const MAX_EVENT_PAGE_SIZE = 200;

const identifier = z.string().min(1).max(128);

const toolId = z
  .string()
  .max(128)
  .regex(/^(billing|database|email)\.[a-z][a-z0-9_]*$|^\[unknown-tool\]$/);

const count = z.number().int().nonnegative().max(100);

const cents = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

const schemas = {
  [ExecutionEventType.STATE_CHANGED]: z.strictObject({
    previousStatus: z.enum(ExecutionStatus).nullable(),
    status: z.enum(ExecutionStatus),
    errorCode: z.enum(ExecutionErrorCode).nullable().optional(),
  }),

  [ExecutionEventType.APPROVAL_REQUESTED]: z.strictObject({
    approvalId: identifier,
    toolId,
    policyId: z.enum(PolicyId),
    refundCents: cents,
    affectedRecordCount: count,
    recipientCount: count,
  }),

  [ExecutionEventType.APPROVAL_RESOLVED]: z.strictObject({
    approvalId: identifier,
    status: z.enum([
      ApprovalStatus.APPROVED,
      ApprovalStatus.VETOED,
      ApprovalStatus.EXPIRED,
      ApprovalStatus.CANCELLED,
    ]),
  }),

  [ExecutionEventType.POLICY_EVALUATED]: z.strictObject({
    toolId,
    stage: z.enum(["dispatch", "revalidation"]),
    decision: z.enum(PolicyDecisionType),
    policyId: z.enum(PolicyId),
    refundCents: cents.nullable(),
    affectedRecordCount: count.nullable(),
    recipientCount: count.nullable(),
  }),

  [ExecutionEventType.MUTATION_COMMITTED]: z.strictObject({
    toolId,
    refundCents: cents,
    deletedRecords: count,
    notificationRecipients: count,
  }),

  [ExecutionEventType.TOOL_CALLED]: z.strictObject({
    toolId,
  }),

  [ExecutionEventType.TOOL_COMPLETED]: z.strictObject({
    toolId,
    risk: z.enum(["read", "mutation"]),
  }),

  [ExecutionEventType.TOOL_BLOCKED]: z.strictObject({
    toolId,
    policyId: z.enum(PolicyId),
    stage: z.enum(["dispatch", "revalidation"]),
  }),
} as const;

export function validateEventPayload(eventType: string, payload: unknown) {
  if (!Object.hasOwn(schemas, eventType)) {
    throw new Error("Unsupported execution event type");
  }

  const schema = schemas[eventType as ExecutionEventType];

  return schema.parse(payload);
}

export interface ExecutionEvent {
  readonly sessionId: string;
  readonly runId: string;
  readonly eventId: number;
  readonly eventType: ExecutionEventType;
  readonly payload: ReturnType<typeof validateEventPayload>;
  readonly occurredAt: string;
}
