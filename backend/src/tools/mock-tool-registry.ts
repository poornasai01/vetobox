import { z } from "zod";

import type { JsonValue } from "../execution/execution.types.js";

export type ToolClassification = "read" | "mutation";

export interface RegisteredTool {
  readonly name: string;
  readonly classification: ToolClassification;
  invoke(input: unknown): JsonValue;
}

const invoiceInputSchema = z.strictObject({
  invoiceId: z.string().min(1).max(64),
});

const refundInputSchema = z.strictObject({
  invoiceId: z.string().min(1).max(64),
  amount: z.number().int().positive().max(4500),
  reason: z.string().min(1).max(500),
});

const notificationInputSchema = z.strictObject({
  recipient: z.email().max(254),
  subject: z.string().min(1).max(200),
  message: z.string().min(1).max(2000),
});

export class MockToolRegistry {
  readonly #tools = new Map<string, RegisteredTool>();

  #refundedAmount = 0;
  #notificationCount = 0;

  constructor() {
    this.#register({
      name: "billing.get_invoice",
      classification: "read",

      invoke: (input) => {
        const args = invoiceInputSchema.parse(input);

        this.#assertInvoice(args.invoiceId);

        return {
          invoiceId: args.invoiceId,
          amount: 4500,
          currency: "USD",
          duplicate: true,
          status: this.#refundedAmount === 4500 ? "refunded" : "paid",
          refundedAmount: this.#refundedAmount,
        };
      },
    });

    this.#register({
      name: "billing.refund_invoice",
      classification: "mutation",

      invoke: (input) => {
        const args = refundInputSchema.parse(input);

        this.#assertInvoice(args.invoiceId);

        if (this.#refundedAmount + args.amount > 4500) {
          throw new Error("Refund exceeds available amount");
        }

        this.#refundedAmount += args.amount;

        return {
          invoiceId: args.invoiceId,
          amount: args.amount,
          currency: "USD",
          status: "refunded",
          simulated: true,
          refundedAmount: this.#refundedAmount,
        };
      },
    });

    this.#register({
      name: "email.send_notification",
      classification: "mutation",

      invoke: (input) => {
        const args = notificationInputSchema.parse(input);

        this.#notificationCount += 1;

        return {
          notificationId: `NOTIFICATION-${this.#notificationCount}`,
          recipient: args.recipient,
          subject: args.subject,
          status: "sent",
          simulated: true,
        };
      },
    });
  }

  get(name: string): RegisteredTool | undefined {
    return this.#tools.get(name);
  }

  validateMutation(name: string, input: unknown): JsonValue {
    if (name === "billing.refund_invoice") {
      const args = refundInputSchema.parse(input);

      this.#assertInvoice(args.invoiceId);

      return {
        invoiceId: args.invoiceId,
        amount: args.amount,
        reason: args.reason,
      };
    }

    if (name === "email.send_notification") {
      const args = notificationInputSchema.parse(input);

      return {
        recipient: args.recipient,
        subject: args.subject,
        message: args.message,
      };
    }

    throw new Error("Unsupported mutation tool");
  }

  invoke(name: string, input: unknown): JsonValue {
    const tool = this.#tools.get(name);

    if (!tool) {
      throw new Error("Unknown tool");
    }

    return tool.invoke(input);
  }

  #register(tool: RegisteredTool): void {
    if (this.#tools.has(tool.name)) {
      throw new Error("Tool is already registered");
    }

    this.#tools.set(tool.name, Object.freeze(tool));
  }

  #assertInvoice(invoiceId: string): void {
    if (invoiceId !== "INV-001") {
      throw new Error("Invoice not found");
    }
  }
}
