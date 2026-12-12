import { beforeEach, describe, expect, it, vi } from "vitest";

import { z } from "zod";

import { ToolDomain, ToolRisk } from "../../src/tools/tool-definition.types.js";

import { ToolRegistry } from "../../src/tools/tool-registry.js";

import { MockToolRegistry } from "../../src/tools/mock-tool-registry.js";

import {
  COMPATIBILITY_TOOL_IDS,
  getCanonicalToolIds,
} from "../../src/tools/tool-catalog.js";

import {
  DISCOVERY_LIMITS,
  normalizeDiscoveryQuery,
  rankTools,
  validateDiscoveryLimit,
} from "../../src/tools/tool-ranking.js";

describe("Bounded tool keyword ranking", () => {
  let registry: MockToolRegistry;

  beforeEach(() => {
    registry = new MockToolRegistry();
  });

  function rank(
    query: string,
    limit: number = DISCOVERY_LIMITS.defaultResults,
  ) {
    return rankTools(
      registry.list(),
      query,
      getCanonicalToolIds(registry),
      limit,
    );
  }

  it("normalizes case and punctuation", () => {
    expect(normalizeDiscoveryQuery("BILLING.preview_refund")).toEqual([
      "billing",
      "preview",
      "refund",
    ]);
  });

  it("removes repeated query tokens", () => {
    expect(normalizeDiscoveryQuery("refund refund refund")).toEqual(["refund"]);
  });

  it("removes common natural language stop words", () => {
    expect(
      normalizeDiscoveryQuery("Please find the refund tools for me"),
    ).toEqual(["find", "refund"]);
  });

  it("normalizes supported keyword synonyms", () => {
    expect(normalizeDiscoveryQuery("remove inactive customers")).toEqual([
      "delete",
      "inactive",
      "customer",
    ]);
  });

  it("ranks an exact tool identifier first", () => {
    expect(rank("billing.issue_refund")[0]?.tool.id).toBe(
      "billing.issue_refund",
    );
  });

  it("discovers the duplicate charge tool", () => {
    expect(rank("duplicate charges")[0]?.tool.id).toBe(
      "billing.find_duplicate_charges",
    );
  });

  it("discovers refund preview functionality", () => {
    expect(rank("preview refund")[0]?.tool.id).toBe("billing.preview_refund");
  });

  it("discovers customer deletion functionality", () => {
    expect(rank("delete records").map(({ tool }) => tool.id)).toContain(
      "database.delete_records",
    );
  });

  it("discovers bulk notification functionality", () => {
    expect(rank("send bulk notification")[0]?.tool.id).toBe(
      "email.send_bulk_notification",
    );
  });

  it("supports domain-based discovery", () => {
    expect(
      rank("billing").every(({ tool }) => tool.domain === ToolDomain.BILLING),
    ).toBe(true);

    expect(rank("billing").length).toBeGreaterThan(0);
  });

  it("returns no irrelevant results", () => {
    expect(rank("astronomy")).toEqual([]);
  });

  it("returns deterministic results", () => {
    expect(rank("refund")).toEqual(rank("refund"));
  });

  it("breaks equal-score ties by tool identifier", () => {
    const registry = new ToolRegistry();

    for (const id of ["billing.beta", "billing.alpha"] as const) {
      registry.register({
        id,
        domain: ToolDomain.BILLING,
        description: "Test fixture.",
        risk: ToolRisk.READ,

        argumentSchema: z.strictObject({}),

        resultSchema: z.strictObject({
          count: z.number(),
        }),

        handler: () => ({
          count: 1,
        }),
      });
    }

    expect(
      rankTools(registry.list(), "billing", getCanonicalToolIds(registry)).map(
        ({ tool }) => tool.id,
      ),
    ).toEqual(["billing.alpha", "billing.beta"]);
  });

  it("applies the requested result limit", () => {
    expect(rank("billing", 2)).toHaveLength(2);
  });

  it("rejects excessive result limits", () => {
    expect(() => rank("billing", 11)).toThrow("Invalid discovery limit");
  });

  it("rejects invalid integer result limits", () => {
    for (const limit of [0, -1, 1.5, NaN, Infinity]) {
      expect(() => validateDiscoveryLimit(limit)).toThrow(
        "Invalid discovery limit",
      );
    }
  });

  it("rejects empty discovery queries", () => {
    expect(() => rank(" ")).toThrow("Invalid discovery query");
  });

  it("rejects oversized discovery queries", () => {
    expect(() => rank("a".repeat(257))).toThrow("Invalid discovery query");
  });

  it("rejects queries with too many unique tokens", () => {
    const query = Array.from({ length: 25 }, (_, index) => `word${index}`).join(
      " ",
    );

    expect(() => rank(query)).toThrow("Invalid discovery query");
  });

  it("excludes disabled tools even when allowlisted", () => {
    const allowed = getCanonicalToolIds(registry);

    registry.setEnabled("billing.issue_refund", false);

    const results = rankTools(registry.list(), "refund", allowed);

    expect(results.map(({ tool }) => tool.id)).not.toContain(
      "billing.issue_refund",
    );
  });

  it("excludes unauthorized tools", () => {
    const results = rankTools(
      registry.list(),
      "refund",
      new Set(["billing.preview_refund"]),
    );

    expect(results.map(({ tool }) => tool.id)).toEqual([
      "billing.preview_refund",
    ]);
  });

  it("fails closed for an empty authorization allowlist", () => {
    expect(rankTools(registry.list(), "billing", new Set())).toEqual([]);
  });

  it("excludes the three compatibility tools from the canonical catalog", () => {
    const canonical = getCanonicalToolIds(registry);

    expect(registry.size).toBe(15);

    expect(canonical.size).toBe(12);

    for (const id of COMPATIBILITY_TOOL_IDS) {
      expect(canonical.has(id)).toBe(false);
    }
  });

  it("excludes disabled tools from the canonical catalog", () => {
    registry.setEnabled("database.delete_records", false);

    const canonical = getCanonicalToolIds(registry);

    expect(canonical.size).toBe(11);

    expect(canonical.has("database.delete_records")).toBe(false);
  });

  it("does not invoke tool handlers during ranking", () => {
    const invoke = vi.spyOn(registry, "invoke");

    rank("refund");

    expect(invoke).not.toHaveBeenCalled();

    invoke.mockRestore();
  });
});

describe("Discoverable tool schema projection", () => {
  let registry: MockToolRegistry;

  beforeEach(() => {
    registry = new MockToolRegistry();
  });

  it("projects argument and result schemas for every canonical tool", () => {
    for (const id of getCanonicalToolIds(registry)) {
      const metadata = registry.describe(id);

      expect(metadata).toBeDefined();

      expect(metadata?.argumentSchema).toMatchObject({
        type: "object",
      });

      expect(metadata?.resultSchema).toMatchObject({
        type: "object",
      });
    }
  });

  it("preserves required refund argument fields", () => {
    const metadata = registry.describe("billing.issue_refund");

    expect(metadata?.argumentSchema).toMatchObject({
      type: "object",
      required: expect.arrayContaining([
        "chargeId",
        "amountCents",
        "currency",
        "reason",
      ]),
      properties: {
        amountCents: {
          type: "integer",
        },
        currency: {
          const: "USD",
        },
      },
    });
  });

  it("preserves optional caller inputs that have defaults", () => {
    const metadata = registry.describe("database.search_customers");

    const schema = z
      .object({
        required: z.array(z.string()).optional(),

        properties: z.record(z.string(), z.unknown()),
      })
      .parse(metadata?.argumentSchema);

    expect(schema.required ?? []).not.toContain("query");

    expect(schema.required ?? []).not.toContain("status");

    expect(schema.required ?? []).not.toContain("limit");

    expect(schema.properties.query).toMatchObject({
      default: "",
    });

    expect(schema.properties.limit).toMatchObject({
      default: 50,
    });
  });

  it("does not expose executable handlers or fixture state", () => {
    const metadata = registry.describe("billing.issue_refund");

    expect(Object.keys(metadata!).sort()).toEqual([
      "argumentSchema",
      "description",
      "domain",
      "id",
      "resultSchema",
      "risk",
    ]);

    expect(metadata).not.toHaveProperty("handler");

    expect(metadata).not.toHaveProperty("credentials");

    expect(metadata).not.toHaveProperty("secrets");

    expect(JSON.stringify(metadata)).not.toContain("CHG-002");
  });

  it("does not describe disabled tools", () => {
    registry.setEnabled("billing.issue_refund", false);

    expect(registry.describe("billing.issue_refund")).toBeUndefined();
  });

  it("does not describe unknown tools", () => {
    expect(registry.describe("billing.unknown")).toBeUndefined();
  });

  it("returns independent schema snapshots", () => {
    const first = registry.describe("billing.issue_refund");

    Object.assign(first!.argumentSchema!, {
      type: "modified",
    });

    const second = registry.describe("billing.issue_refund");

    expect(second?.argumentSchema).toMatchObject({
      type: "object",
    });
  });

  it("produces serializable discovery metadata", () => {
    const metadata = registry.describe("database.delete_records");

    expect(JSON.parse(JSON.stringify(metadata))).toEqual(metadata);
  });

  it("does not invoke handlers during schema projection", () => {
    const invoke = vi.spyOn(registry, "invoke");

    registry.describe("billing.issue_refund");

    expect(invoke).not.toHaveBeenCalled();

    invoke.mockRestore();
  });
});
