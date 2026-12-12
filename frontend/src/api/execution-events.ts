import { z } from "zod";

import { auditEventSchema, executionStatusSchema } from "./contracts";

import type { AuditEvent, ExecutionRun, ExecutionStatus } from "./contracts";

export const executionEventTypes = [
  "execution.state_changed",
  "tool.called",
  "tool.completed",
  "tool.blocked",
  "policy.evaluated",
  "approval.requested",
  "approval.resolved",
  "mutation.committed",
] as const;

export type ExecutionEventType = (typeof executionEventTypes)[number];

const identifier = z.string().min(1).max(128);

const toolId = z
  .string()
  .max(128)
  .regex(/^(billing|database|email)\.[a-z][a-z0-9_]*$|^\[unknown-tool\]$/);

const count = z.number().int().nonnegative();

const timestamp = z.iso.datetime({
  offset: true,
});

const payloadSchemas = {
  "execution.state_changed": z.strictObject({
    previousStatus: executionStatusSchema.nullable(),
    status: executionStatusSchema,
    errorCode: z.string().nullable().optional(),
  }),

  "tool.called": z.strictObject({
    toolId,
  }),

  "tool.completed": z.strictObject({
    toolId,
    risk: z.enum(["read", "mutation"]),
  }),

  "tool.blocked": z.strictObject({
    toolId,
    policyId: identifier,
    stage: z.enum(["dispatch", "revalidation"]),
  }),

  "policy.evaluated": z.strictObject({
    toolId,
    stage: z.enum(["dispatch", "revalidation"]),
    decision: z.enum(["ALLOW", "REQUIRE_APPROVAL", "DENY"]),
    policyId: identifier,
    refundCents: count.nullable(),
    affectedRecordCount: count.nullable(),
    recipientCount: count.nullable(),
  }),

  "approval.requested": z.strictObject({
    approvalId: identifier,
    toolId,
    policyId: identifier,
    refundCents: count,
    affectedRecordCount: count,
    recipientCount: count,
  }),

  "approval.resolved": z.strictObject({
    approvalId: identifier,
    status: z.enum(["APPROVED", "VETOED", "EXPIRED", "CANCELLED"]),
  }),

  "mutation.committed": z.strictObject({
    toolId,
    refundCents: count,
    deletedRecords: count,
    notificationRecipients: count,
  }),
} as const;

export const streamSnapshotSchema = z.object({
  runId: identifier,

  status: executionStatusSchema,

  createdAt: timestamp,

  startedAt: timestamp.nullable(),

  completedAt: timestamp.nullable(),

  errorCode: z.string().nullable(),

  latestEventId: count,

  pendingApproval: z
    .object({
      id: identifier,
      toolId,
      policyId: identifier,
      refundCents: count,
      affectedRecordCount: count,
      recipientCount: count,
      requestedAt: timestamp,
      expiresAt: timestamp,
    })
    .nullable(),
});

export type StreamSnapshot = z.infer<typeof streamSnapshotSchema>;

export function isTerminalStatus(status: ExecutionStatus): boolean {
  return !["CREATED", "RUNNING", "AWAITING_APPROVAL"].includes(status);
}

function parseJson(data: string): unknown {
  try {
    return JSON.parse(data);
  } catch {
    return null;
  }
}

export function decodeStreamSnapshot(
  data: string,
  expectedRunId: string,
): StreamSnapshot | null {
  const parsed = streamSnapshotSchema.safeParse(parseJson(data));

  if (!parsed.success || parsed.data.runId !== expectedRunId) {
    return null;
  }

  return parsed.data;
}

export function decodeExecutionEvent(
  data: string,
  expectedType: ExecutionEventType,
  expectedRunId: string,
  lastEventId: string,
): AuditEvent | null {
  const envelope = auditEventSchema.safeParse(parseJson(data));

  if (
    !envelope.success ||
    envelope.data.runId !== expectedRunId ||
    envelope.data.eventType !== expectedType ||
    String(envelope.data.eventId) !== lastEventId
  ) {
    return null;
  }

  const payload = payloadSchemas[expectedType].safeParse(envelope.data.payload);

  if (!payload.success) {
    return null;
  }

  return envelope.data;
}

export function readEventPayload(event: AuditEvent): Record<string, unknown> {
  if (
    event.payload === null ||
    typeof event.payload !== "object" ||
    Array.isArray(event.payload)
  ) {
    return {};
  }

  return event.payload;
}

export function isPendingInvocation(
  event: AuditEvent,
  run: ExecutionRun,
): boolean {
  if (
    event.runId !== run.runId ||
    event.eventType !== "approval.requested" ||
    run.status !== "AWAITING_APPROVAL" ||
    !run.pendingApproval
  ) {
    return false;
  }

  const payload = readEventPayload(event);

  return (
    payload.approvalId === run.pendingApproval.id &&
    payload.toolId === run.pendingApproval.toolId
  );
}
