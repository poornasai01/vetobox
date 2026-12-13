import { z } from "zod";

export const executionStatusSchema = z.enum([
  "CREATED",
  "RUNNING",
  "AWAITING_APPROVAL",
  "COMPLETED",
  "VETOED",
  "DENIED",
  "FAILED",
  "CANCELLED",
  "TIMED_OUT",
]);

export type ExecutionStatus = z.infer<typeof executionStatusSchema>;

const identifierSchema = z.string().min(1).max(128);

const timestampSchema = z.iso.datetime({
  offset: true,
});

const countSchema = z.number().int().nonnegative();

export const sessionSchema = z.object({
  sessionId: identifierSchema,
  expiresAt: timestampSchema.optional(),
});

export type OperatorSession = z.infer<typeof sessionSchema>;

export const trustedImpactSchema = z.object({
  refundCents: countSchema,
  affectedRecordIds: z.array(z.string()),
  recipientCount: countSchema,
});

export const pendingApprovalSchema = z.object({
  id: identifierSchema,
  toolId: z.string().min(1),
  arguments: z.json(),
  policyId: z.string().nullable(),
  reason: z.string().nullable(),
  impact: trustedImpactSchema.nullable(),
  requestedAt: timestampSchema,
  expiresAt: timestampSchema.nullable(),
});

export type PendingApproval = z.infer<typeof pendingApprovalSchema>;

export const executionSchema = z
  .object({
    runId: identifierSchema,

    latestEventId: countSchema.optional(),

    connectionId: z.uuid().nullable().optional(),

    source: z.enum(["mcp", "operator_or_legacy"]).optional(),

    status: executionStatusSchema,

    terminal: z.boolean(),

    createdAt: timestampSchema,

    startedAt: timestampSchema.nullable(),

    completedAt: timestampSchema.nullable(),

    result: z.json(),

    resultAvailable: z.boolean(),

    resultMetadata: z.json().optional(),

    error: z
      .object({
        code: z.string().min(1),
      })
      .nullable(),

    pendingApproval: pendingApprovalSchema.nullable().optional(),
  })
  .superRefine((run, context) => {
    if (run.source !== undefined && ((run.source === "mcp" && !run.connectionId) || (run.source === "operator_or_legacy" && run.connectionId !== null))) {
      context.addIssue({ code: "custom", path: ["connectionId"], message: "Inconsistent execution source." });
    }

    const terminal = !["CREATED", "RUNNING", "AWAITING_APPROVAL"].includes(
      run.status,
    );

    if (run.terminal !== terminal) {
      context.addIssue({
        code: "custom",
        path: ["terminal"],
        message: "Inconsistent execution status.",
      });
    }

    if (run.resultAvailable && run.status !== "COMPLETED") {
      context.addIssue({
        code: "custom",
        path: ["resultAvailable"],
        message: "Unexpected execution result.",
      });
    }

    if (run.pendingApproval && run.status !== "AWAITING_APPROVAL") {
      context.addIssue({
        code: "custom",
        path: ["pendingApproval"],
        message: "Unexpected pending approval.",
      });
    }
  });

export type ExecutionRun = z.infer<typeof executionSchema>;

export const executionHistorySchema = z.object({
  runs: z.array(executionSchema),
  limit: z.number().int().positive(),
  offset: countSchema,
  hasMore: z.boolean(),
});

export type ExecutionHistory = z.infer<typeof executionHistorySchema>;

export const agentConnectionSchema = z.object({
  connectionId: z.uuid(),
  clientName: z.string().min(1).max(64),
  authenticationMethod: z.enum(["oauth", "pairing"]),
  identityVerification: z.enum(["registered_client", "self_reported", "unknown"]),
  createdAt: timestampSchema,
  expiresAt: timestampSchema,
  initializedAt: timestampSchema.nullable(),
  lastSeenAt: timestampSchema.nullable(),
  status: z.enum(["authorized", "initialized"]),
}).superRefine((connection, context) => {
  if ((connection.status === "initialized") !== (connection.initializedAt !== null)) {
    context.addIssue({ code: "custom", path: ["status"], message: "Inconsistent connection initialization." });
  }
  if (Date.parse(connection.expiresAt) <= Date.parse(connection.createdAt)) {
    context.addIssue({ code: "custom", path: ["expiresAt"], message: "Invalid connection lifetime." });
  }
});

export type AgentConnection = z.infer<typeof agentConnectionSchema>;

export const agentConnectionsSchema = z.object({
  connections: z.array(agentConnectionSchema).max(8),
}).refine(({ connections }) => new Set(connections.map((item) => item.connectionId)).size === connections.length,
  { message: "Duplicate connection identifier." });

export const activeRunsSchema = z.object({
  runs: z.array(executionSchema).max(8),
  pendingApprovalCount: countSchema,
}).superRefine(({ runs, pendingApprovalCount }, context) => {
  if (runs.some((run) => run.terminal || run.latestEventId === undefined || run.source === undefined || run.connectionId === undefined)) {
    context.addIssue({ code: "custom", path: ["runs"], message: "Invalid active execution snapshot." });
  }
  if (new Set(runs.map((run) => run.runId)).size !== runs.length) {
    context.addIssue({ code: "custom", path: ["runs"], message: "Duplicate run identifier." });
  }
  if (runs.filter((run) => run.status === "AWAITING_APPROVAL").length !== pendingApprovalCount) {
    context.addIssue({ code: "custom", path: ["pendingApprovalCount"], message: "Inconsistent pending approval count." });
  }
});

export type ActiveRuns = z.infer<typeof activeRunsSchema>;


export const approvalDecisionSchema = z.enum(["APPROVE", "VETO"]);

export type ApprovalDecision = z.infer<typeof approvalDecisionSchema>;

export const approvalHistorySchema = z.object({
  approvals: z.array(
    z.object({
      id: identifierSchema,
      toolId: z.string(),
      policyId: z.string(),
      status: z.enum(["PENDING", "APPROVED", "VETOED", "EXPIRED", "CANCELLED"]),
      requestedAt: timestampSchema,
      expiresAt: timestampSchema,
      resolvedAt: timestampSchema.nullable(),

      impact: z.object({
        refundCents: countSchema,
        affectedRecordCount: countSchema,
        recipientCount: countSchema,
      }),

      arguments: z.json().optional(),
      reason: z.string().nullable().optional(),
    }),
  ),
});

export type ApprovalHistory = z.infer<typeof approvalHistorySchema>;

export const auditEventSchema = z.object({
  runId: identifierSchema,
  eventId: z.number().int().positive(),
  eventType: z.string().min(1),
  payload: z.json(),
  occurredAt: timestampSchema,
});

export type AuditEvent = z.infer<typeof auditEventSchema>;

export const auditPageSchema = z.object({
  events: z.array(auditEventSchema),
  nextCursor: countSchema,
});

export type AuditPage = z.infer<typeof auditPageSchema>;

export const pairingSchema = z.object({
  pairingSecret: z.string().regex(/^[A-Za-z0-9_-]{43}$/),

  expiresAt: timestampSchema,
});

export type PairingSecret = z.infer<typeof pairingSchema>;

export const apiErrorSchema = z.object({
  error: z.object({
    code: z.string().min(1),
    message: z.string(),
    requestId: z.string().optional(),
  }),
});

export const MAX_SCRIPT_BYTES = 64 * 1024;

export const scriptInputSchema = z
  .object({
    code: z.string().min(1),
  })
  .strict()
  .refine(
    ({ code }) =>
      code.trim().length > 0 &&
      new TextEncoder().encode(code).byteLength <= MAX_SCRIPT_BYTES,
    {
      path: ["code"],
      message: "A non-empty script of at most 64 KiB is required.",
    },
  );
