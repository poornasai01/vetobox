import { describe, expect, it, vi } from "vitest";

import { catalogSchema, policiesSchema } from "../src/api/catalog-contracts";

import { createApiClient } from "../src/api/client";

const tool = {
  id: "billing.read_invoice",
  domain: "billing",
  risk: "read",
  description: "Read an invoice.",
  argumentSchema: {
    type: "object",
  },
  resultSchema: {
    type: "object",
  },
};

const catalog = {
  returnedCount: 1,
  tools: [tool],
};

const policies = {
  thresholds: {
    refundCents: 50000,
    updatedRecords: 3,
    notificationRecipients: 10,
  },

  rules: {
    readOperations: "ALLOW_IF_AUTHORIZED",
    refunds: "APPROVAL_ABOVE_THRESHOLD",
    updates: "APPROVAL_ABOVE_THRESHOLD",
    deletions: "ALWAYS_REQUIRE_APPROVAL",
    notifications: "APPROVAL_ABOVE_THRESHOLD",
    cumulativeImpact: true,
  },

  limits: {
    memoryBytes: 33554432,
    stackBytes: 131072,
    maxScriptBytes: 65536,
    maxResultBytes: 262144,
    maxArgumentBytes: 16384,
    maxToolCalls: 32,
    activeExecutionMs: 1000,
    approvalTimeoutMs: 120000,
    wallTimeMs: 300000,
    maxConcurrentExecutions: 8,
    maxConcurrentExecutionsPerSession: 2,
    pendingJobsPerBatch: 100,
  },
};

function response(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      "Content-Type": "application/json",
    },
  });
}

describe("Tool catalog contracts", () => {
  it("accepts a canonical connector catalog", () => {
    expect(catalogSchema.parse(catalog)).toEqual(catalog);
  });

  it("accepts an empty authorized catalog", () => {
    expect(
      catalogSchema.safeParse({
        returnedCount: 0,
        tools: [],
      }).success,
    ).toBe(true);
  });

  it("rejects inconsistent connector counts", () => {
    expect(
      catalogSchema.safeParse({
        ...catalog,
        returnedCount: 2,
      }).success,
    ).toBe(false);
  });

  it("rejects duplicate connector identifiers", () => {
    expect(
      catalogSchema.safeParse({
        returnedCount: 2,
        tools: [tool, tool],
      }).success,
    ).toBe(false);
  });

  it("rejects unknown connector risks", () => {
    expect(
      catalogSchema.safeParse({
        ...catalog,
        tools: [
          {
            ...tool,
            risk: "unknown",
          },
        ],
      }).success,
    ).toBe(false);
  });

  it("rejects mismatched connector domains", () => {
    expect(
      catalogSchema.safeParse({
        ...catalog,
        tools: [
          {
            ...tool,
            domain: "database",
          },
        ],
      }).success,
    ).toBe(false);
  });

  it("requires both connector schemas", () => {
    expect(
      catalogSchema.safeParse({
        ...catalog,
        tools: [
          {
            ...tool,
            resultSchema: undefined,
          },
        ],
      }).success,
    ).toBe(false);
  });
});

describe("Governance policy contracts", () => {
  it("accepts the current server policy configuration", () => {
    expect(policiesSchema.parse(policies)).toEqual(policies);
  });

  it("accepts different valid server thresholds", () => {
    expect(
      policiesSchema.safeParse({
        ...policies,
        thresholds: {
          ...policies.thresholds,
          refundCents: 75000,
        },
      }).success,
    ).toBe(true);
  });

  it("rejects negative resource limits", () => {
    expect(
      policiesSchema.safeParse({
        ...policies,
        limits: {
          ...policies.limits,
          maxToolCalls: -1,
        },
      }).success,
    ).toBe(false);
  });

  it("rejects an unexpected deletion policy", () => {
    expect(
      policiesSchema.safeParse({
        ...policies,
        rules: {
          ...policies.rules,
          deletions: "ALLOW",
        },
      }).success,
    ).toBe(false);
  });
});

describe("Workspace API integration", () => {
  it("retrieves the authenticated catalog", async () => {
    const fetcher = vi.fn<typeof fetch>();

    fetcher.mockResolvedValue(response(catalog));

    const api = createApiClient({ fetcher });

    await expect(api.getCatalog()).resolves.toEqual(catalog);

    expect(fetcher).toHaveBeenCalledWith(
      "/api/catalog",
      expect.objectContaining({
        method: "GET",
        credentials: "same-origin",
        cache: "no-store",
      }),
    );
  });

  it("retrieves actual governance policy defaults", async () => {
    const fetcher = vi.fn<typeof fetch>();

    fetcher.mockResolvedValue(response(policies));

    await expect(createApiClient({ fetcher }).getPolicies()).resolves.toEqual(
      policies,
    );

    expect(fetcher).toHaveBeenCalledWith(
      "/api/policies",
      expect.objectContaining({
        method: "GET",
        credentials: "same-origin",
      }),
    );
  });

  it("rejects malformed catalog responses", async () => {
    const fetcher = vi.fn<typeof fetch>();

    fetcher.mockResolvedValue(
      response({
        returnedCount: 12,
        tools: [],
      }),
    );

    await expect(
      createApiClient({ fetcher }).getCatalog(),
    ).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
    });
  });

  it("generates a pairing secret through the authenticated API", async () => {
    const fetcher = vi.fn<typeof fetch>();

    const pairing = {
      pairingSecret: "A".repeat(43),
      expiresAt: "2026-12-12T10:05:00.000Z",
    };

    fetcher.mockResolvedValue(response(pairing, 201));

    await expect(createApiClient({ fetcher }).createPairing()).resolves.toEqual(
      pairing,
    );

    expect(fetcher).toHaveBeenCalledWith(
      "/api/session/pairing",
      expect.objectContaining({
        method: "POST",
        credentials: "same-origin",
        body: "{}",
      }),
    );
  });

  it("rejects invalid pairing credentials", async () => {
    const fetcher = vi.fn<typeof fetch>();

    fetcher.mockResolvedValue(
      response({
        pairingSecret: "invalid",
        expiresAt: "2026-12-12T10:05:00.000Z",
      }),
    );

    await expect(
      createApiClient({ fetcher }).createPairing(),
    ).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
    });
  });

  it("notifies the workspace when catalog access expires", async () => {
    const fetcher = vi.fn<typeof fetch>();

    const onUnauthorized = vi.fn();

    fetcher.mockResolvedValue(
      response(
        {
          error: {
            code: "UNAUTHORIZED",
            message: "Session required.",
          },
        },
        401,
      ),
    );

    await expect(
      createApiClient({
        fetcher,
        onUnauthorized,
      }).getCatalog(),
    ).rejects.toMatchObject({
      status: 401,
    });

    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });
});
