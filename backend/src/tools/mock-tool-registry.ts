import { z } from "zod";

import type { JsonValue } from "../execution/execution.types.js";

import { ToolDomain, ToolRisk } from "./tool-definition.types.js";

import { ToolRegistry } from "./tool-registry.js";

import { registerBillingTools } from "./billing-tools.js";

import { registerDatabaseTools, deleteInputSchema } from "./database-tools.js";

import {
  registerEmailTools,
  notificationInputSchema as bulkNotificationInputSchema,
} from "./email-tools.js";

import { EnterpriseFixtureStore } from "./fixtures/enterprise-fixture-store.js";

import { createTrustedImpactResolver } from "../governance/trusted-impact-resolver.js";

import type { TrustedImpactResolver } from "../governance/policy-evaluator.js";

import type { PolicyDecision } from "../governance/policy.types.js";

import type { BoundApproval } from "../governance/approval.types.js";

export type { RegisteredTool } from "./tool-registry.js";

export type ToolClassification = ToolRisk;

const invoiceInputSchema = z.strictObject({
  invoiceId: z.string().min(1).max(64),
});

const invoiceResultSchema = z.strictObject({
  invoiceId: z.string(),
  amount: z.number().int().nonnegative(),
  currency: z.literal("USD"),
  duplicate: z.boolean(),
  status: z.enum(["paid", "refunded"]),
  refundedAmount: z.number().nonnegative(),
});

const refundInputSchema = z.strictObject({
  invoiceId: z.string().min(1).max(64),

  amount: z.number().int().positive().max(4500),

  reason: z.string().min(1).max(500),
});

const refundResultSchema = z.strictObject({
  invoiceId: z.string(),

  amount: z.number().int().positive(),

  currency: z.literal("USD"),

  status: z.literal("refunded"),

  simulated: z.literal(true),

  refundedAmount: z.number().nonnegative(),
});

const notificationInputSchema = z.strictObject({
  recipient: z.email().max(254),

  subject: z.string().min(1).max(200),

  message: z.string().min(1).max(2000),
});

const notificationResultSchema = z.strictObject({
  notificationId: z.string(),

  recipient: z.email(),

  subject: z.string(),

  status: z.literal("sent"),

  simulated: z.literal(true),
});

export class MockToolRegistry extends ToolRegistry {
  readonly #store: EnterpriseFixtureStore;

  constructor(store = new EnterpriseFixtureStore()) {
    super();

    this.#store = store;

    this.register({
      id: "billing.get_invoice",

      domain: ToolDomain.BILLING,

      description:
        "Compatibility invoice read using dollar-denominated amounts.",

      risk: ToolRisk.READ,

      argumentSchema: invoiceInputSchema,

      resultSchema: invoiceResultSchema,

      handler: (args): z.infer<typeof invoiceResultSchema> => {
        const invoice = this.#store.getInvoice(args.invoiceId);

        if (!invoice) {
          throw new Error("Invoice not found");
        }

        const duplicate = this.#findDuplicateCharge(args.invoiceId);

        const refundedCents = duplicate?.refundedCents ?? 0;

        return {
          invoiceId: invoice.id,

          amount: invoice.amountCents / 100,

          currency: invoice.currency,

          duplicate: duplicate !== undefined,

          status:
            duplicate && refundedCents === duplicate.amountCents
              ? "refunded"
              : "paid",

          refundedAmount: refundedCents / 100,
        };
      },
    });

    this.register({
      id: "billing.refund_invoice",

      domain: ToolDomain.BILLING,

      description: "Compatibility refund tool using whole-dollar amounts.",

      risk: ToolRisk.MUTATION,

      argumentSchema: refundInputSchema,

      resultSchema: refundResultSchema,

      handler: (args): z.infer<typeof refundResultSchema> => {
        const charge = this.#requireDuplicateCharge(args.invoiceId);

        const refund = this.#store.issueRefund(
          charge.id,
          args.amount * 100,
          charge.currency,
        );

        return {
          invoiceId: args.invoiceId,

          amount: args.amount,

          currency: charge.currency,

          status: "refunded",

          simulated: true,

          refundedAmount: refund.refundedCents / 100,
        };
      },
    });

    this.register({
      id: "email.send_notification",

      domain: ToolDomain.EMAIL,

      description:
        "Send a simulated email notification to a validated recipient.",

      risk: ToolRisk.MUTATION,

      argumentSchema: notificationInputSchema,

      resultSchema: notificationResultSchema,

      handler: (args): z.infer<typeof notificationResultSchema> => {
        const notification = this.#store.recordNotification(
          [args.recipient],
          args.subject,
          args.message,
        );

        return {
          notificationId: notification.id,

          recipient: args.recipient,

          subject: notification.subject,

          status: notification.status,

          simulated: notification.simulated,
        };
      },
    });

    registerBillingTools(this, this.#store);

    registerDatabaseTools(this, this.#store);

    registerEmailTools(this, this.#store);
  }

  createImpactResolver(): TrustedImpactResolver {
    return createTrustedImpactResolver(this.#store);
  }

  recordPolicyEvaluation(
    _toolId: string,
    _stage: "dispatch" | "revalidation",
    _decision: PolicyDecision,
  ): void {
    // In-memory registry has no durable journal.
  }

  recordApprovalAccepted(_approval: BoundApproval): void {
    // In-memory registry has no durable journal.
  }

  validateMutation(name: string, input: unknown): JsonValue {
    const tool = this.get(name);

    if (!tool || tool.classification !== ToolRisk.MUTATION) {
      throw new Error("Unsupported mutation tool");
    }

    const args = this.validateArguments(name, input);

    if (name === "billing.refund_invoice") {
      const refund = refundInputSchema.parse(args);

      const charge = this.#requireDuplicateCharge(refund.invoiceId);

      this.#store.previewRefund(
        charge.id,
        refund.amount * 100,
        charge.currency,
      );
    }

    if (name === "billing.issue_refund") {
      this.invoke("billing.preview_refund", args);
    }

    if (name === "database.delete_records") {
      const input = deleteInputSchema.parse(args);

      this.#store.previewDelete(input.customerIds);
    }

    if (name === "email.send_bulk_notification") {
      const input = bulkNotificationInputSchema.parse(args);

      this.#store.previewNotification(
        input.customerIds,
        input.subject,
        input.message,
      );
    }

    return args;
  }

  #findDuplicateCharge(invoiceId: string) {
    return this.#store
      .listCharges()
      .find(
        (charge) =>
          charge.invoiceId === invoiceId && charge.duplicateOf !== null,
      );
  }

  #requireDuplicateCharge(invoiceId: string) {
    const invoice = this.#store.getInvoice(invoiceId);

    if (!invoice) {
      throw new Error("Invoice not found");
    }

    const charge = this.#findDuplicateCharge(invoiceId);

    if (!charge) {
      throw new Error("Duplicate charge not found");
    }

    return charge;
  }
}
