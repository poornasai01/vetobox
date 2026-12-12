import { describe, expect, it } from "vitest";

import { z } from "zod";

import {
  ToolDomain,
  ToolRisk,
  type ToolDefinition,
  type DiscoverableTool,
} from "../../src/tools/tool-definition.types.js";

const argumentSchema = z.strictObject({
  invoiceId: z.string().min(1).max(64),
});

const resultSchema = z.strictObject({
  invoiceId: z.string(),
  amount: z.number().int().nonnegative(),
  currency: z.literal("USD"),
});

const definition: ToolDefinition<
  z.infer<typeof argumentSchema>,
  z.infer<typeof resultSchema>
> = {
  id: "billing.get_invoice",
  domain: ToolDomain.BILLING,
  description: "Retrieve a simulated invoice.",
  risk: ToolRisk.READ,

  argumentSchema,
  resultSchema,

  handler: (args) => ({
    invoiceId: args.invoiceId,
    amount: 4500,
    currency: "USD",
  }),
};

describe("Typed tool definition contracts", () => {
  it("defines the supported enterprise domains", () => {
    expect(Object.values(ToolDomain)).toEqual(["billing", "database", "email"]);
  });

  it("defines read and mutation risk classifications", () => {
    expect(Object.values(ToolRisk)).toEqual(["read", "mutation"]);
  });

  it("associates a stable tool identifier with its domain", () => {
    expect(definition.id).toBe("billing.get_invoice");

    expect(definition.id.startsWith(`${definition.domain}.`)).toBe(true);
  });

  it("provides a human-readable tool description", () => {
    expect(definition.description.trim().length).toBeGreaterThan(0);
  });

  it("validates legitimate tool arguments", () => {
    expect(
      definition.argumentSchema.parse({
        invoiceId: "INV-001",
      }),
    ).toEqual({
      invoiceId: "INV-001",
    });
  });

  it("rejects invalid tool arguments", () => {
    expect(
      definition.argumentSchema.safeParse({
        invoiceId: "",
      }).success,
    ).toBe(false);
  });

  it("rejects unexpected argument properties", () => {
    expect(
      definition.argumentSchema.safeParse({
        invoiceId: "INV-001",
        unauthorized: true,
      }).success,
    ).toBe(false);
  });

  it("returns a result matching the declared schema", () => {
    const args = definition.argumentSchema.parse({
      invoiceId: "INV-001",
    });

    const result = definition.handler(args);

    expect(definition.resultSchema.parse(result)).toEqual({
      invoiceId: "INV-001",
      amount: 4500,
      currency: "USD",
    });
  });

  it("rejects results outside the declared contract", () => {
    expect(
      definition.resultSchema.safeParse({
        invoiceId: "INV-001",
        amount: -100,
        currency: "USD",
      }).success,
    ).toBe(false);
  });

  it("supports a mutation tool definition", () => {
    const mutation: ToolDefinition<
      z.infer<typeof argumentSchema>,
      z.infer<typeof resultSchema>
    > = {
      ...definition,
      id: "billing.refund_invoice",
      description: "Execute a simulated refund.",
      risk: ToolRisk.MUTATION,
    };

    expect(mutation.risk).toBe("mutation");
  });

  it("supports serializable discovery metadata without handlers", () => {
    const metadata: DiscoverableTool = {
      id: definition.id,
      domain: definition.domain,
      description: definition.description,
      risk: definition.risk,

      argumentSchema: {
        type: "object",
        properties: {
          invoiceId: {
            type: "string",
          },
        },
        required: ["invoiceId"],
      },

      resultSchema: {
        type: "object",
        properties: {
          invoiceId: {
            type: "string",
          },
          amount: {
            type: "integer",
          },
          currency: {
            const: "USD",
          },
        },
      },
    };

    expect(JSON.parse(JSON.stringify(metadata))).toEqual(metadata);

    expect(metadata).not.toHaveProperty("handler");
    expect(metadata).not.toHaveProperty("credentials");
    expect(metadata).not.toHaveProperty("secrets");
  });
});
