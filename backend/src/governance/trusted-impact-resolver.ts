import { z } from "zod";

import type { EnterpriseFixtureStore } from "../tools/fixtures/enterprise-fixture-store.js";

import { deleteInputSchema } from "../tools/database-tools.js";

import { notificationInputSchema } from "../tools/email-tools.js";

import type { TrustedImpactResolver } from "./policy-evaluator.js";

import type { TrustedImpact } from "./policy.types.js";

const invoiceInputSchema = z.strictObject({
  invoiceId: z.string().min(1).max(64),
});

const chargeInputSchema = z.strictObject({
  chargeId: z.string().min(1).max(64),
});

const customerInputSchema = z.strictObject({
  customerId: z.string().min(1).max(64),
});

const refundInputSchema = z.strictObject({
  chargeId: z.string().min(1).max(64),

  amountCents: z.number().int().positive(),

  currency: z.literal("USD"),

  reason: z.string().trim().min(1).max(500),
});

const legacyRefundInputSchema = z.strictObject({
  invoiceId: z.string().min(1).max(64),

  amount: z.number().int().positive().max(4500),

  reason: z.string().min(1).max(500),
});

const legacyNotificationInputSchema = z.strictObject({
  recipient: z.email().max(254),

  subject: z.string().min(1).max(200),

  message: z.string().min(1).max(2000),
});

function createImpact(overrides: Partial<TrustedImpact> = {}): TrustedImpact {
  return {
    refundCents: 0,

    affectedRecordIds: [],

    recipientCount: 0,

    ...overrides,
  };
}

export function createTrustedImpactResolver(
  store: EnterpriseFixtureStore,
): TrustedImpactResolver {
  return (toolId, args) => {
    switch (toolId) {
      case "billing.get_invoice":
      case "billing.read_invoice":
      case "billing.find_duplicate_charges": {
        const input = invoiceInputSchema.parse(args);

        if (!store.getInvoice(input.invoiceId)) {
          throw new Error("Invoice unavailable");
        }

        return createImpact();
      }

      case "billing.get_charge": {
        const input = chargeInputSchema.parse(args);

        if (!store.getCharge(input.chargeId)) {
          throw new Error("Charge unavailable");
        }

        return createImpact();
      }

      case "billing.preview_refund":
      case "billing.issue_refund": {
        const input = refundInputSchema.parse(args);

        const preview = store.previewRefund(
          input.chargeId,

          input.amountCents,

          input.currency,
        );

        return createImpact({
          refundCents:
            toolId === "billing.issue_refund" ? preview.amountCents : 0,
        });
      }

      case "billing.refund_invoice": {
        const input = legacyRefundInputSchema.parse(args);

        const invoice = store.getInvoice(input.invoiceId);

        if (!invoice) {
          throw new Error("Invoice unavailable");
        }

        const charge = store
          .listCharges()
          .find(
            (record) =>
              record.invoiceId === invoice.id && record.duplicateOf !== null,
          );

        if (!charge) {
          throw new Error("Duplicate charge unavailable");
        }

        const preview = store.previewRefund(
          charge.id,

          input.amount * 100,

          charge.currency,
        );

        return createImpact({
          refundCents: preview.amountCents,
        });
      }

      case "database.get_customer": {
        const input = customerInputSchema.parse(args);

        if (!store.getCustomer(input.customerId)) {
          throw new Error("Customer unavailable");
        }

        return createImpact();
      }

      case "database.search_customers": {
        // The registry already validates the search
        // arguments. The handler searches only the
        // host-assigned scoped fixture store.
        return createImpact();
      }

      case "database.preview_delete":
      case "database.delete_records": {
        const input = deleteInputSchema.parse(args);

        const preview = store.previewDelete(input.customerIds);

        return createImpact({
          affectedRecordIds:
            toolId === "database.delete_records" ? preview.affectedIds : [],
        });
      }

      case "email.draft_notification":
      case "email.preview_notification":
      case "email.send_bulk_notification": {
        const input = notificationInputSchema.parse(args);

        const preview = store.previewNotification(
          input.customerIds,

          input.subject,

          input.message,
        );

        return createImpact({
          recipientCount:
            toolId === "email.send_bulk_notification"
              ? preview.recipientCount
              : 0,
        });
      }

      case "email.send_notification": {
        const input = legacyNotificationInputSchema.parse(args);

        const customer = store
          .listCustomers()
          .find((record) => record.email === input.recipient);

        if (!customer) {
          throw new Error("Notification recipient unavailable");
        }

        store.previewNotification(
          [customer.id],

          input.subject,

          input.message,
        );

        return createImpact({
          recipientCount: 1,
        });
      }

      default:
        throw new Error("Unsupported trusted impact operation");
    }
  };
}
