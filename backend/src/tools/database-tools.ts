import { z } from "zod";

import { ToolRegistry } from "./tool-registry.js";

import { ToolDomain, ToolRisk } from "./tool-definition.types.js";

import { EnterpriseFixtureStore } from "./fixtures/enterprise-fixture-store.js";

const identifierSchema = z.string().min(1).max(64);

const customerSchema = z.strictObject({
  id: identifierSchema,
  organizationId: identifierSchema,
  name: z.string(),
  email: z.email(),
  status: z.enum(["active", "inactive"]),
});

const customerInputSchema = z.strictObject({
  customerId: identifierSchema,
});

const customerSearchSchema = z.strictObject({
  query: z.string().trim().max(100).default(""),
  status: z.enum(["active", "inactive", "all"]).default("all"),
  limit: z.number().int().min(1).max(100).default(50),
});

const customerSearchResultSchema = z.strictObject({
  customers: z.array(customerSchema),
  totalMatches: z.number().int().nonnegative(),
  returnedCount: z.number().int().nonnegative(),
});

export const deleteInputSchema = z.strictObject({
  customerIds: z.array(identifierSchema).min(1).max(100),

  reason: z.string().trim().min(1).max(500),
});

const deletePreviewSchema = z.strictObject({
  affectedIds: z.array(identifierSchema),
  affectedCount: z.number().int().nonnegative(),
});

const deleteResultSchema = deletePreviewSchema.extend({
  status: z.literal("deleted"),
  simulated: z.literal(true),
});

export function registerDatabaseTools(
  registry: ToolRegistry,
  store: EnterpriseFixtureStore,
): void {
  registry.register({
    id: "database.get_customer",

    domain: ToolDomain.DATABASE,

    description: "Retrieve a customer record within the current organization.",

    risk: ToolRisk.READ,

    argumentSchema: customerInputSchema,

    resultSchema: customerSchema,

    handler: (args): z.infer<typeof customerSchema> => {
      const customer = store.getCustomer(args.customerId);

      if (!customer) {
        throw new Error("Customer not found");
      }

      return { ...customer };
    },
  });

  registry.register({
    id: "database.search_customers",

    domain: ToolDomain.DATABASE,

    description:
      "Search scoped customer records by name, email, ID or active/inactive status.",

    risk: ToolRisk.READ,

    argumentSchema: customerSearchSchema,

    resultSchema: customerSearchResultSchema,

    handler: (args): z.infer<typeof customerSearchResultSchema> => {
      const query = args.query.toLowerCase();

      const limit = args.limit;

      const matches = store
        .listCustomers(args.status === "all" ? undefined : args.status)
        .filter((customer) => {
          if (!query) {
            return true;
          }

          return [customer.id, customer.name, customer.email].some((value) =>
            value.toLowerCase().includes(query),
          );
        });

      const customers = matches.slice(0, limit);

      return {
        customers: customers.map((customer) => ({ ...customer })),

        totalMatches: matches.length,

        returnedCount: customers.length,
      };
    },
  });

  registry.register({
    id: "database.preview_delete",

    domain: ToolDomain.DATABASE,

    description:
      "Preview deletion of inactive customer records and calculate affected IDs without changing state.",

    risk: ToolRisk.READ,

    argumentSchema: deleteInputSchema,

    resultSchema: deletePreviewSchema,

    handler: (args) => store.previewDelete(args.customerIds),
  });

  registry.register({
    id: "database.delete_records",

    domain: ToolDomain.DATABASE,

    description:
      "Delete validated inactive customer records from the simulated scoped database.",

    risk: ToolRisk.MUTATION,

    argumentSchema: deleteInputSchema,

    resultSchema: deleteResultSchema,

    handler: (args) => store.deleteCustomers(args.customerIds),
  });
}
