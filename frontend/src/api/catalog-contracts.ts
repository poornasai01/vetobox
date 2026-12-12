import { z } from "zod";

const count = z.number().int().nonnegative();

export const toolDomainSchema = z.enum(["billing", "database", "email"]);

export const catalogToolSchema = z
  .object({
    id: z.string().min(1).max(128),
    domain: toolDomainSchema,
    description: z.string(),
    risk: z.enum(["read", "mutation"]),
    argumentSchema: z.json(),
    resultSchema: z.json(),
  })
  .refine((tool) => tool.id.startsWith(`${tool.domain}.`), {
    message: "Invalid connector domain.",
  });

export const catalogSchema = z
  .object({
    returnedCount: count,
    tools: z.array(catalogToolSchema),
  })
  .refine(
    (catalog) =>
      catalog.returnedCount === catalog.tools.length &&
      new Set(catalog.tools.map((tool) => tool.id)).size ===
        catalog.tools.length,
    {
      message: "Inconsistent connector catalog.",
    },
  );

export type CatalogTool = z.infer<typeof catalogToolSchema>;

export type ToolCatalog = z.infer<typeof catalogSchema>;

export const policiesSchema = z.object({
  thresholds: z.object({
    refundCents: count,
    updatedRecords: count,
    notificationRecipients: count,
  }),

  rules: z.object({
    readOperations: z.literal("ALLOW_IF_AUTHORIZED"),
    refunds: z.literal("APPROVAL_ABOVE_THRESHOLD"),
    updates: z.literal("APPROVAL_ABOVE_THRESHOLD"),
    deletions: z.literal("ALWAYS_REQUIRE_APPROVAL"),
    notifications: z.literal("APPROVAL_ABOVE_THRESHOLD"),
    cumulativeImpact: z.boolean(),
  }),

  limits: z.object({
    memoryBytes: count,
    stackBytes: count,
    maxScriptBytes: count,
    maxResultBytes: count,
    maxArgumentBytes: count,
    maxToolCalls: count,
    activeExecutionMs: count,
    approvalTimeoutMs: count,
    wallTimeMs: count,
    maxConcurrentExecutions: count,
    maxConcurrentExecutionsPerSession: count,
    pendingJobsPerBatch: count,
  }),
});

export type GovernancePolicies = z.infer<typeof policiesSchema>;
