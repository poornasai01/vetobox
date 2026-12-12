import { describe, expect, it } from "vitest";

import { ExecutionEngine } from "../../src/execution/execution-engine.js";

import { ExecutionStatus as Status } from "../../src/execution/execution.types.js";

import { MockToolRegistry } from "../../src/tools/mock-tool-registry.js";

import { EnterpriseFixtureStore } from "../../src/tools/fixtures/enterprise-fixture-store.js";

import {
  COMPATIBILITY_TOOL_IDS,
  getCanonicalToolIds,
} from "../../src/tools/tool-catalog.js";

import { ToolDiscoveryService } from "../../src/tools/tool-discovery.service.js";

const SESSION_ID = "phase-three-acceptance";

const EXPECTED_CANONICAL_IDS = [
  "billing.read_invoice",
  "billing.get_charge",
  "billing.find_duplicate_charges",
  "billing.preview_refund",
  "billing.issue_refund",

  "database.get_customer",
  "database.search_customers",
  "database.preview_delete",
  "database.delete_records",

  "email.draft_notification",
  "email.preview_notification",
  "email.send_bulk_notification",
];

const REFUND_INPUT = {
  chargeId: "CHG-002",
  amountCents: 450_000,
  currency: "USD",
  reason: "Duplicate payment",
};

const DELETE_INPUT = {
  customerIds: ["CUS-009", "CUS-010"],
  reason: "Remove inactive customer records",
};

const NOTIFICATION_INPUT = {
  customerIds: ["CUS-009", "CUS-010"],
  subject: "Account notification",
  message: "Please review your simulated account.",
};

const TOOL_CASES = [
  {
    id: "billing.read_invoice",
    input: {
      invoiceId: "INV-001",
    },
    expected: {
      id: "INV-001",
      amountCents: 450_000,
    },
  },
  {
    id: "billing.get_charge",
    input: {
      chargeId: "CHG-002",
    },
    expected: {
      id: "CHG-002",
      duplicateOf: "CHG-001",
    },
  },
  {
    id: "billing.find_duplicate_charges",
    input: {
      invoiceId: "INV-001",
    },
    expected: {
      totalRefundableCents: 450_000,
    },
  },
  {
    id: "billing.preview_refund",
    input: REFUND_INPUT,
    expected: {
      refundableBeforeCents: 450_000,
      refundableAfterCents: 0,
    },
  },
  {
    id: "billing.issue_refund",
    input: REFUND_INPUT,
    expected: {
      refundedCents: 450_000,
      simulated: true,
    },
  },
  {
    id: "database.get_customer",
    input: {
      customerId: "CUS-001",
    },
    expected: {
      id: "CUS-001",
      status: "active",
    },
  },
  {
    id: "database.search_customers",
    input: {
      status: "inactive",
    },
    expected: {
      totalMatches: 12,
      returnedCount: 12,
    },
  },
  {
    id: "database.preview_delete",
    input: DELETE_INPUT,
    expected: {
      affectedCount: 2,
    },
  },
  {
    id: "database.delete_records",
    input: DELETE_INPUT,
    expected: {
      affectedCount: 2,
      status: "deleted",
      simulated: true,
    },
  },
  {
    id: "email.draft_notification",
    input: NOTIFICATION_INPUT,
    expected: {
      recipientCount: 2,
      status: "draft",
    },
  },
  {
    id: "email.preview_notification",
    input: NOTIFICATION_INPUT,
    expected: {
      recipientCount: 2,
    },
  },
  {
    id: "email.send_bulk_notification",
    input: NOTIFICATION_INPUT,
    expected: {
      recipientCount: 2,
      status: "sent",
      simulated: true,
    },
  },
];

const SCENARIOS = [
  {
    name: "Duplicate payment refund",

    query: "billing.issue_refund",

    mutationId: "billing.issue_refund",

    script: `
      const duplicates = await tools.call(
        "billing.find_duplicate_charges",
        { invoiceId: "INV-001" }
      );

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

      const receipt = await tools.call(
        "billing.issue_refund",
        input
      );

      return { preview, receipt };
    `,

    initialState: 0,

    approvedState: 450_000,

    readState: (store: EnterpriseFixtureStore) =>
      store.getCharge("CHG-002")!.refundedCents,
  },

  {
    name: "Inactive customer deletion",

    query: "database.delete_records",

    mutationId: "database.delete_records",

    script: `
      const records = await tools.call(
        "database.search_customers",
        { status: "inactive" }
      );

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

      const receipt = await tools.call(
        "database.delete_records",
        input
      );

      return { preview, receipt };
    `,

    initialState: 20,

    approvedState: 8,

    readState: (store: EnterpriseFixtureStore) => store.listCustomers().length,
  },

  {
    name: "Bulk customer notification",

    query: "email.send_bulk_notification",

    mutationId: "email.send_bulk_notification",

    script: `
      const records = await tools.call(
        "database.search_customers",
        { status: "inactive" }
      );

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

      const receipt = await tools.call(
        "email.send_bulk_notification",
        input
      );

      return { draft, preview, receipt };
    `,

    initialState: 1,

    approvedState: 2,

    readState: (store: EnterpriseFixtureStore) =>
      store.listNotifications().length,
  },
];

describe("Phase 03 functional catalog acceptance", () => {
  it("contains exactly the twelve canonical functional tools", () => {
    const registry = new MockToolRegistry();

    const canonical = getCanonicalToolIds(registry);

    expect([...canonical].sort()).toEqual([...EXPECTED_CANONICAL_IDS].sort());

    expect(canonical.size).toBe(12);
  });

  it("contains exactly fifteen registered tools including compatibility adapters", () => {
    const registry = new MockToolRegistry();

    expect(registry.size).toBe(15);

    expect(
      registry
        .list()
        .map((tool) => tool.id)
        .sort(),
    ).toEqual([...EXPECTED_CANONICAL_IDS, ...COMPATIBILITY_TOOL_IDS].sort());
  });

  it("classifies nine canonical reads and three canonical mutations", () => {
    const registry = new MockToolRegistry();

    const canonical = getCanonicalToolIds(registry);

    const tools = registry.list().filter((tool) => canonical.has(tool.id));

    expect(tools.filter((tool) => tool.risk === "read")).toHaveLength(9);

    expect(tools.filter((tool) => tool.risk === "mutation")).toHaveLength(3);
  });

  it("provides an executable acceptance case for every canonical tool", () => {
    expect(TOOL_CASES.map((testCase) => testCase.id).sort()).toEqual(
      [...EXPECTED_CANONICAL_IDS].sort(),
    );
  });

  it.each(TOOL_CASES)(
    "discovers and successfully executes $id",
    async ({ id, input, expected }) => {
      const registry = new MockToolRegistry();

      const service = new ToolDiscoveryService(registry);

      const engine = new ExecutionEngine(() => registry);

      try {
        const discovered = service.discoverTools(
          {
            query: id,
            limit: 1,
          },
          getCanonicalToolIds(registry),
        );

        expect(discovered.returnedCount).toBe(1);

        expect(discovered.tools[0]).toMatchObject({
          id,
          argumentSchema: {
            type: "object",
          },
          resultSchema: {
            type: "object",
          },
        });

        const result = await engine.execute({
          sessionId: SESSION_ID,

          code: `
            return await tools.call(
              ${JSON.stringify(id)},
              ${JSON.stringify(input)}
            );
          `,
        });

        const requiresApproval =
          id === "billing.issue_refund" || id === "database.delete_records";

        if (requiresApproval) {
          expect(result.status).toBe(Status.AWAITING_APPROVAL);

          expect(result.pendingApproval?.toolName).toBe(id);

          const completed = engine.approve(
            result.id,
            SESSION_ID,
            result.pendingApproval!.id,
          );

          expect(completed).toMatchObject({
            id: result.id,
            status: Status.COMPLETED,
            result: expected,
          });
        } else {
          expect(result).toMatchObject({
            status: Status.COMPLETED,
            result: expected,
          });
        }

        expect(engine.activeCount).toBe(0);

        expect(engine.suspendedCount).toBe(0);
      } finally {
        engine.dispose();
      }
    },
  );
});

describe("Phase 03 enterprise scenario acceptance", () => {
  it.each(SCENARIOS)(
    "$name: discovery, suspension and approval",
    async (scenario) => {
      const store = new EnterpriseFixtureStore();

      const registry = new MockToolRegistry(store);

      const service = new ToolDiscoveryService(registry);

      const engine = new ExecutionEngine(() => registry);

      try {
        const discovered = service.discoverTools(
          {
            query: scenario.query,
            limit: 1,
          },
          getCanonicalToolIds(registry),
        );

        expect(discovered.tools[0]?.id).toBe(scenario.mutationId);

        expect(scenario.readState(store)).toBe(scenario.initialState);

        const suspended = await engine.execute({
          sessionId: SESSION_ID,
          code: scenario.script,
        });

        expect(suspended.status).toBe(Status.AWAITING_APPROVAL);

        expect(suspended.pendingApproval?.toolName).toBe(scenario.mutationId);

        expect(scenario.readState(store)).toBe(scenario.initialState);

        const completed = engine.approve(
          suspended.id,
          SESSION_ID,
          suspended.pendingApproval!.id,
        );

        expect(completed).toMatchObject({
          id: suspended.id,
          status: Status.COMPLETED,
          result: {
            receipt: {
              simulated: true,
            },
          },
        });

        expect(scenario.readState(store)).toBe(scenario.approvedState);

        expect(engine.activeCount).toBe(0);

        expect(engine.suspendedCount).toBe(0);
      } finally {
        engine.dispose();
      }
    },
  );

  it.each(SCENARIOS)("$name: veto prevents mutation", async (scenario) => {
    const store = new EnterpriseFixtureStore();

    const registry = new MockToolRegistry(store);

    const engine = new ExecutionEngine(() => registry);

    try {
      const suspended = await engine.execute({
        sessionId: SESSION_ID,
        code: scenario.script,
      });

      expect(suspended.status).toBe(Status.AWAITING_APPROVAL);

      expect(suspended.pendingApproval?.toolName).toBe(scenario.mutationId);

      expect(scenario.readState(store)).toBe(scenario.initialState);

      const vetoed = engine.veto(
        suspended.id,
        SESSION_ID,
        suspended.pendingApproval!.id,
      );

      expect(vetoed).toMatchObject({
        id: suspended.id,
        status: Status.VETOED,
      });

      expect(scenario.readState(store)).toBe(scenario.initialState);

      expect(engine.activeCount).toBe(0);

      expect(engine.suspendedCount).toBe(0);
    } finally {
      engine.dispose();
    }
  });
});
