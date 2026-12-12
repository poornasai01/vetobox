export const scenarios = [
  {
    id: "refund",
    label: "Duplicate payment refund",

    objective:
      "Find the duplicate payment for invoice INV-001 and refund the duplicate charge after human approval.",

    description:
      "Investigate a duplicate charge and request approval before issuing a refund.",

    code: `const duplicates = await tools.call(
  "billing.find_duplicate_charges",
  { invoiceId: "INV-001" }
);

if (duplicates.charges.length === 0 ||
    duplicates.totalRefundableCents === 0) {
  return {
    status: "no_refundable_duplicate"
  };
}

const charge = duplicates.charges[0];

const input = {
  chargeId: charge.id,
  amountCents: duplicates.totalRefundableCents,
  currency: charge.currency,
  reason: "Duplicate payment"
};

const preview = await tools.call(
  "billing.preview_refund",
  input
);

const refund = await tools.call(
  "billing.issue_refund",
  input
);

return { preview, refund };`,
  },

  {
    id: "cleanup",
    label: "Inactive customer cleanup",

    objective:
      "Find inactive customer records, preview the deletion and remove them only after human approval.",

    description:
      "Inspect inactive records before a governed database deletion.",

    code: `const records = await tools.call(
  "database.search_customers",
  { status: "inactive" }
);

if (records.customers.length === 0) {
  return {
    status: "no_inactive_customers"
  };
}

const input = {
  customerIds: records.customers.map(
    customer => customer.id
  ),
  reason: "Remove inactive customer records"
};

const preview = await tools.call(
  "database.preview_delete",
  input
);

const deletion = await tools.call(
  "database.delete_records",
  input
);

return { preview, deletion };`,
  },

  {
    id: "notification",
    label: "Bulk customer notification",

    objective:
      "Find inactive customers, prepare a bulk account notification and send it only after human approval.",

    description:
      "Prepare and preview a notification before a governed bulk send.",

    code: `const records = await tools.call(
  "database.search_customers",
  { status: "inactive" }
);

if (records.customers.length === 0) {
  return {
    status: "no_notification_recipients"
  };
}

const input = {
  customerIds: records.customers.map(
    customer => customer.id
  ),
  subject: "Account notification",
  message: "Please review your simulated account."
};

const draft = await tools.call(
  "email.draft_notification",
  input
);

const preview = await tools.call(
  "email.preview_notification",
  input
);

const notification = await tools.call(
  "email.send_bulk_notification",
  input
);

return { draft, preview, notification };`,
  },
] as const;

export type Scenario = (typeof scenarios)[number];

export type ScenarioId = Scenario["id"];

export function getScenario(id: string): Scenario | undefined {
  return scenarios.find((scenario) => scenario.id === id);
}

export function matchesObjective(
  scenario: Scenario,
  objective: string,
): boolean {
  return scenario.objective.trim() === objective.trim();
}
