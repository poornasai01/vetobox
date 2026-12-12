import { beforeEach, describe, expect, it, vi } from "vitest";

import { MockToolRegistry } from "../../src/tools/mock-tool-registry.js";

import { EnterpriseFixtureStore } from "../../src/tools/fixtures/enterprise-fixture-store.js";

import {
  ToolDiscoveryService,
  discoverToolsInputSchema,
} from "../../src/tools/tool-discovery.service.js";

import {
  COMPATIBILITY_TOOL_IDS,
  getCanonicalToolIds,
} from "../../src/tools/tool-catalog.js";

describe("ToolDiscoveryService", () => {
  let store: EnterpriseFixtureStore;

  let registry: MockToolRegistry;

  let service: ToolDiscoveryService;

  let allowedToolIds: ReadonlySet<string>;

  beforeEach(() => {
    store = new EnterpriseFixtureStore();

    registry = new MockToolRegistry(store);

    service = new ToolDiscoveryService(registry);

    allowedToolIds = getCanonicalToolIds(registry);
  });

  function discover(query: string, limit = 5) {
    return service.discoverTools({ query, limit }, allowedToolIds);
  }

  it("discovers callable billing definitions", () => {
    const result = discover("duplicate charges");

    expect(result.tools[0]).toMatchObject({
      id: "billing.find_duplicate_charges",

      domain: "billing",

      risk: "read",

      argumentSchema: {
        type: "object",
      },

      resultSchema: {
        type: "object",
      },
    });

    expect(result.returnedCount).toBe(result.tools.length);
  });

  it("discovers refund preview functionality", () => {
    const result = discover("preview refund", 1);

    expect(result.returnedCount).toBe(1);

    expect(result.tools[0]?.id).toBe("billing.preview_refund");
  });

  it("discovers database deletion tools", () => {
    const result = discover("database.delete_records", 1);

    expect(result.tools[0]).toMatchObject({
      id: "database.delete_records",

      domain: "database",

      risk: "mutation",
    });
  });

  it("discovers bulk notification tools", () => {
    const result = discover("send bulk notification", 1);

    expect(result.tools[0]).toMatchObject({
      id: "email.send_bulk_notification",

      domain: "email",

      risk: "mutation",
    });
  });

  it("returns an empty result for irrelevant queries", () => {
    expect(discover("astronomy")).toEqual({
      returnedCount: 0,
      tools: [],
    });
  });

  it("returns deterministic discovery results", () => {
    const first = discover("refund");

    const second = discover("refund");

    expect(first).toEqual(second);
  });

  it("normalizes surrounding query whitespace", () => {
    expect(discover("  preview refund  ")).toEqual(discover("preview refund"));
  });

  it("uses the default result limit when omitted", () => {
    const parsed = discoverToolsInputSchema.parse({
      query: "billing",
    });

    expect(parsed.limit).toBe(5);

    expect(service.discoverTools({ query: "billing" }, allowedToolIds)).toEqual(
      discover("billing", 5),
    );
  });

  it("respects the requested result limit", () => {
    const result = discover("billing", 2);

    expect(result.returnedCount).toBe(2);

    expect(result.tools).toHaveLength(2);
  });

  it("rejects invalid discovery limits", () => {
    for (const limit of [0, -1, 1.5, 11, NaN, Infinity]) {
      expect(() => discover("billing", limit)).toThrow();
    }
  });

  it("rejects invalid discovery queries", () => {
    for (const query of ["", " ", "the and for", "x".repeat(257)]) {
      expect(() => discover(query)).toThrow();
    }
  });

  it("rejects malformed request objects", () => {
    for (const input of [
      null,
      [],
      {},
      { query: 123 },
      { query: "billing", limit: "5" },
    ]) {
      expect(() => service.discoverTools(input, allowedToolIds)).toThrow();
    }
  });

  it("rejects caller-supplied authorization fields", () => {
    expect(() =>
      service.discoverTools(
        {
          query: "refund",

          allowedToolIds: ["billing.issue_refund"],
        },

        new Set(["billing.preview_refund"]),
      ),
    ).toThrow();
  });

  it("filters unauthorized tool definitions", () => {
    const result = service.discoverTools(
      {
        query: "refund",
        limit: 10,
      },

      new Set(["billing.preview_refund"]),
    );

    expect(result.tools.map((tool) => tool.id)).toEqual([
      "billing.preview_refund",
    ]);
  });

  it("returns no tools for an empty allowlist", () => {
    expect(
      service.discoverTools(
        {
          query: "billing",
        },

        new Set(),
      ),
    ).toEqual({
      returnedCount: 0,
      tools: [],
    });
  });

  it("filters tools disabled after authorization was assigned", () => {
    registry.setEnabled("billing.issue_refund", false);

    const result = service.discoverTools(
      {
        query: "refund",
        limit: 10,
      },

      allowedToolIds,
    );

    expect(result.tools.map((tool) => tool.id)).not.toContain(
      "billing.issue_refund",
    );
  });

  it("excludes compatibility tools even when explicitly allowlisted", () => {
    const result = service.discoverTools(
      {
        query: "refund",
        limit: 10,
      },

      new Set(COMPATIBILITY_TOOL_IDS),
    );

    expect(result).toEqual({
      returnedCount: 0,
      tools: [],
    });
  });

  it("ignores unknown tool identifiers in the allowlist", () => {
    const result = service.discoverTools(
      {
        query: "billing",
      },

      new Set(["billing.unknown", "billing.read_invoice"]),
    );

    expect(result.tools.map((tool) => tool.id)).toEqual([
      "billing.read_invoice",
    ]);
  });

  it("returns only the public discovery metadata fields", () => {
    const result = discover("billing.issue_refund", 1);

    expect(Object.keys(result.tools[0]!).sort()).toEqual([
      "argumentSchema",
      "description",
      "domain",
      "id",
      "resultSchema",
      "risk",
    ]);

    expect(Object.keys(result).sort()).toEqual(["returnedCount", "tools"]);
  });

  it("does not leak seeded enterprise fixture data", () => {
    const results = [
      discover("billing", 10),

      discover("database", 10),

      discover("email", 10),
    ];

    const serialized = JSON.stringify(results);

    for (const value of [
      "CUS-001",
      "CUS-101",
      "INV-001",
      "CHG-002",
      "ORG-001",
      "ORG-002",
      "customer001@example.com",
      "Demo Customer 001",
      "NOTIFICATION-SEED-001",
    ]) {
      expect(serialized).not.toContain(value);
    }
  });

  it("produces a fully JSON-serializable response", () => {
    const result = discover("database", 10);

    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
  });

  it("does not invoke any registered tool handlers", () => {
    const invoke = vi.spyOn(registry, "invoke");

    try {
      discover("refund");

      discover("delete records");

      discover("send bulk notification");

      expect(invoke).not.toHaveBeenCalled();
    } finally {
      invoke.mockRestore();
    }
  });

  it("does not modify enterprise fixture state", () => {
    const before = {
      customers: store.listCustomers(),

      invoices: store.listInvoices(),

      charges: store.listCharges(),

      notifications: store.listNotifications(),
    };

    discover("billing", 10);

    discover("database", 10);

    discover("email", 10);

    expect({
      customers: store.listCustomers(),

      invoices: store.listInvoices(),

      charges: store.listCharges(),

      notifications: store.listNotifications(),
    }).toEqual(before);
  });

  it("returns independent discovery schema snapshots", () => {
    const first = discover("billing.issue_refund", 1);

    Object.assign(first.tools[0]!.argumentSchema!, {
      type: "modified",
    });

    const second = discover("billing.issue_refund", 1);

    expect(second.tools[0]?.argumentSchema).toMatchObject({
      type: "object",
    });
  });
});
