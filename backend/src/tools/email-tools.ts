import { z } from "zod";

import { ToolRegistry } from "./tool-registry.js";

import {
  ToolDomain,
  ToolRisk,
} from "./tool-definition.types.js";

import { EnterpriseFixtureStore } from "./fixtures/enterprise-fixture-store.js";

const identifierSchema = z.string().min(1).max(64);

export const notificationInputSchema = z.strictObject({
  customerIds: z.array(identifierSchema).min(1).max(100),

  subject: z.string().trim().min(1).max(200),

  message: z.string().trim().min(1).max(2000),
});

const notificationPreviewSchema = z.strictObject({
  customerIds: z.array(identifierSchema),

  recipients: z.array(z.email()),

  recipientCount: z.number().int().nonnegative(),

  subject: z.string(),

  message: z.string(),
});

const notificationDraftSchema =
  notificationPreviewSchema.extend({
    status: z.literal("draft"),
  });

const notificationResultSchema =
  notificationPreviewSchema.extend({
    notificationId: identifierSchema,

    status: z.literal("sent"),

    simulated: z.literal(true),
  });

export function registerEmailTools(
  registry: ToolRegistry,
  store: EnterpriseFixtureStore,
): void {
  registry.register({
    id: "email.draft_notification",

    domain: ToolDomain.EMAIL,

    description:
      "Prepare a notification draft for selected scoped customers without sending it.",

    risk: ToolRisk.READ,

    argumentSchema: notificationInputSchema,

    resultSchema: notificationDraftSchema,

    handler: (
      args,
    ): z.infer<typeof notificationDraftSchema> => ({
      ...store.previewNotification(
        args.customerIds,
        args.subject,
        args.message,
      ),

      status: "draft",
    }),
  });

  registry.register({
    id: "email.preview_notification",

    domain: ToolDomain.EMAIL,

    description:
      "Validate notification recipients and calculate the actual recipient count from scoped customer records.",

    risk: ToolRisk.READ,

    argumentSchema: notificationInputSchema,

    resultSchema: notificationPreviewSchema,

    handler: (args) =>
      store.previewNotification(
        args.customerIds,
        args.subject,
        args.message,
      ),
  });

  registry.register({
    id: "email.send_bulk_notification",

    domain: ToolDomain.EMAIL,

    description:
      "Send a simulated notification to validated scoped customers and record a delivery receipt.",

    risk: ToolRisk.MUTATION,

    argumentSchema: notificationInputSchema,

    resultSchema: notificationResultSchema,

    handler: (args) =>
      store.sendNotification(
        args.customerIds,
        args.subject,
        args.message,
      ),
  });
}