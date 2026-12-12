import { z } from "zod";

import { ToolRegistry } from "./tool-registry.js";

import { ToolDomain, ToolRisk } from "./tool-definition.types.js";

import { EnterpriseFixtureStore } from "./fixtures/enterprise-fixture-store.js";

const identifierSchema = z.string().min(1).max(64);

const centsSchema = z.number().int().nonnegative();

const currencySchema = z.literal("USD");

const invoiceInputSchema = z.strictObject({
  invoiceId: identifierSchema,
});

const chargeInputSchema = z.strictObject({
  chargeId: identifierSchema,
});

const invoiceResultSchema = z.strictObject({
  id: identifierSchema,
  organizationId: identifierSchema,
  customerId: identifierSchema,
  amountCents: centsSchema,
  currency: currencySchema,
  status: z.literal("paid"),
});

const chargeResultSchema = z.strictObject({
  id: identifierSchema,
  organizationId: identifierSchema,
  customerId: identifierSchema,
  invoiceId: identifierSchema,
  amountCents: centsSchema,
  currency: currencySchema,
  duplicateOf: identifierSchema.nullable(),
  refundedCents: centsSchema,
});

const refundInputSchema = z.strictObject({
  chargeId: identifierSchema,

  amountCents: z.number().int().positive(),

  currency: currencySchema,

  reason: z.string().trim().min(1).max(500),
});

const refundPreviewSchema = z.strictObject({
  chargeId: identifierSchema,
  invoiceId: identifierSchema,
  customerId: identifierSchema,

  amountCents: centsSchema,

  currency: currencySchema,

  refundableBeforeCents: centsSchema,

  refundableAfterCents: centsSchema,
});

const refundResultSchema = refundPreviewSchema.extend({
  refundId: identifierSchema,
  refundedCents: centsSchema,
  status: z.literal("refunded"),
  simulated: z.literal(true),
});

const duplicateSearchInputSchema = z.strictObject({
  invoiceId: identifierSchema,
});

const duplicateSearchResultSchema = z.strictObject({
  invoiceId: identifierSchema,

  charges: z.array(chargeResultSchema),

  totalRefundableCents: centsSchema,

  currency: currencySchema,
});

export function registerBillingTools(
  registry: ToolRegistry,
  store: EnterpriseFixtureStore,
): void {
  registry.register({
    id: "billing.read_invoice",

    domain: ToolDomain.BILLING,

    description:
      "Read a scoped invoice with its amount expressed in integer cents.",

    risk: ToolRisk.READ,

    argumentSchema: invoiceInputSchema,

    resultSchema: invoiceResultSchema,

    handler: (args): z.infer<typeof invoiceResultSchema> => {
      const invoice = store.getInvoice(args.invoiceId);

      if (!invoice) {
        throw new Error("Invoice not found");
      }

      return { ...invoice };
    },
  });

  registry.register({
    id: "billing.get_charge",

    domain: ToolDomain.BILLING,

    description:
      "Retrieve a payment charge, including duplicate and refunded amounts.",

    risk: ToolRisk.READ,

    argumentSchema: chargeInputSchema,

    resultSchema: chargeResultSchema,

    handler: (args): z.infer<typeof chargeResultSchema> => {
      const charge = store.getCharge(args.chargeId);

      if (!charge) {
        throw new Error("Charge not found");
      }

      return { ...charge };
    },
  });

  registry.register({
    id: "billing.find_duplicate_charges",

    domain: ToolDomain.BILLING,

    description:
      "Find duplicate payments associated with an invoice and calculate the remaining refundable balance.",

    risk: ToolRisk.READ,

    argumentSchema: duplicateSearchInputSchema,

    resultSchema: duplicateSearchResultSchema,

    handler: (args): z.infer<typeof duplicateSearchResultSchema> => {
      const invoice = store.getInvoice(args.invoiceId);

      if (!invoice) {
        throw new Error("Invoice not found");
      }

      const charges = store
        .listCharges()
        .filter(
          (charge) =>
            charge.invoiceId === invoice.id && charge.duplicateOf !== null,
        );

      const totalRefundableCents = charges.reduce(
        (total, charge) => total + charge.amountCents - charge.refundedCents,
        0,
      );

      return {
        invoiceId: invoice.id,

        charges: charges.map((charge) => ({ ...charge })),

        totalRefundableCents,

        currency: invoice.currency,
      };
    },
  });

  registry.register({
    id: "billing.preview_refund",

    domain: ToolDomain.BILLING,

    description:
      "Preview a simulated refund without modifying payment state. Amounts must be integer cents.",

    risk: ToolRisk.READ,

    argumentSchema: refundInputSchema,

    resultSchema: refundPreviewSchema,

    handler: (args) =>
      store.previewRefund(args.chargeId, args.amountCents, args.currency),
  });

  registry.register({
    id: "billing.issue_refund",

    domain: ToolDomain.BILLING,

    description:
      "Execute a simulated refund against a scoped charge using integer cents and validated currency.",

    risk: ToolRisk.MUTATION,

    argumentSchema: refundInputSchema,

    resultSchema: refundResultSchema,

    handler: (args) =>
      store.issueRefund(args.chargeId, args.amountCents, args.currency),
  });
}
