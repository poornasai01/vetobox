import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { z } from "zod";

import { ExecutionEngine } from "../../src/execution/execution-engine.js";

import {
  ExecutionStatus as Status,
  ExecutionErrorCode as ErrorCode,
} from "../../src/execution/execution.types.js";

import { MockToolRegistry } from "../../src/tools/mock-tool-registry.js";

import { ToolDomain, ToolRisk } from "../../src/tools/tool-definition.types.js";

const SESSION_ID = "tool-registry-session";

const READ_SCRIPT = `
  return await tools.call(
    "billing.get_invoice",
    { invoiceId: "INV-001" }
  );
`;

const REFUND_SCRIPT = `
  return await tools.call(
    "billing.refund_invoice",
    {
      invoiceId: "INV-001",
      amount: 4500,
      reason: "Duplicate payment"
    }
  );
`;

describe("Sandbox typed tool registry integration", () => {
  let registry: MockToolRegistry;
  let engine: ExecutionEngine;

  beforeEach(() => {
    registry = new MockToolRegistry();

    engine = new ExecutionEngine(() => registry);
  });

  afterEach(() => {
    engine.dispose();
    vi.restoreAllMocks();
  });

  function execute(code: string) {
    return engine.execute({
      sessionId: SESSION_ID,
      code,
    });
  }

  it("invokes an enabled typed tool from the sandbox", async () => {
    const result = await execute(READ_SCRIPT);

    expect(result).toMatchObject({
      status: Status.COMPLETED,
      result: {
        invoiceId: "INV-001",
        amount: 4500,
      },
    });
  });

  it("rejects unknown tools before registry invocation", async () => {
    const invoke = vi.spyOn(registry, "invoke");

    const result = await execute(`
      return await tools.call(
        "billing.unknown",
        {}
      );
    `);

    expect(result.status).toBe(Status.FAILED);

    expect(invoke).not.toHaveBeenCalled();
  });

  it("rejects disabled read tools", async () => {
    registry.setEnabled("billing.get_invoice", false);

    const invoke = vi.spyOn(registry, "invoke");

    const result = await execute(READ_SCRIPT);

    expect(result).toMatchObject({
      status: Status.FAILED,
      error: {
        code: ErrorCode.SCRIPT_ERROR,
      },
    });

    expect(invoke).not.toHaveBeenCalled();
  });

  it("rejects disabled mutations before requesting approval", async () => {
    registry.setEnabled("billing.refund_invoice", false);

    const result = await execute(REFUND_SCRIPT);

    expect(result.status).toBe(Status.FAILED);

    expect(result.pendingApproval).toBeUndefined();

    expect(engine.suspendedCount).toBe(0);
    expect(engine.activeCount).toBe(0);
  });

  it("rejects a mutation disabled after suspension", async () => {
    const suspended = await execute(REFUND_SCRIPT);

    expect(suspended.status).toBe(Status.AWAITING_APPROVAL);

    registry.setEnabled("billing.refund_invoice", false);

    const result = engine.approve(
      suspended.id,
      SESSION_ID,
      suspended.pendingApproval!.id,
    );

    expect(result?.status).toBe(Status.FAILED);

    expect(
      registry.invoke("billing.get_invoice", {
        invoiceId: "INV-001",
      }),
    ).toMatchObject({
      refundedAmount: 0,
      status: "paid",
    });

    expect(engine.activeCount).toBe(0);
    expect(engine.suspendedCount).toBe(0);
  });

  it("allows sandbox invocation after a tool is re-enabled", async () => {
    registry.setEnabled("billing.get_invoice", false);

    registry.setEnabled("billing.get_invoice", true);

    const result = await execute(READ_SCRIPT);

    expect(result.status).toBe(Status.COMPLETED);
  });

  it("dispatches newly registered typed tools without host binding changes", async () => {
    registry.register({
      id: "database.count_records",
      domain: ToolDomain.DATABASE,
      description: "Count simulated records.",
      risk: ToolRisk.READ,

      argumentSchema: z.strictObject({}),

      resultSchema: z.strictObject({
        count: z.number().int().nonnegative(),
      }),

      handler: () => ({
        count: 12,
      }),
    });

    const result = await execute(`
      return await tools.call(
        "database.count_records",
        {}
      );
    `);

    expect(result).toMatchObject({
      status: Status.COMPLETED,
      result: {
        count: 12,
      },
    });
  });

  it("rejects invalid registered tool results inside the sandbox", async () => {
    registry.register({
      id: "database.invalid_result",
      domain: ToolDomain.DATABASE,
      description: "Test result contract enforcement.",
      risk: ToolRisk.READ,

      argumentSchema: z.strictObject({}),

      resultSchema: z.strictObject({
        count: z.number().int().nonnegative(),
      }),

      handler: () => ({
        count: -1,
      }),
    });

    const result = await execute(`
      return await tools.call(
        "database.invalid_result",
        {}
      );
    `);

    expect(result.status).toBe(Status.FAILED);

    expect(engine.activeCount).toBe(0);
  });
});
