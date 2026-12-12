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

    expect(result.status).toBe(Status.DENIED);

    expect(invoke).not.toHaveBeenCalled();
  });

  it("rejects disabled read tools", async () => {
    registry.setEnabled("billing.get_invoice", false);

    const invoke = vi.spyOn(registry, "invoke");

    const result = await execute(READ_SCRIPT);

    expect(result).toMatchObject({
      status: Status.DENIED,
      error: {
        code: ErrorCode.POLICY_DENIED,
      },
    });

    expect(invoke).not.toHaveBeenCalled();
  });

  it("rejects disabled mutations before requesting approval", async () => {
    registry.setEnabled("billing.refund_invoice", false);

    const result = await execute(REFUND_SCRIPT);

    expect(result.status).toBe(Status.DENIED);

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

    expect(result?.status).toBe(Status.DENIED);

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

  it("denies newly registered tools without trusted impact mappings", async () => {
    const handler = vi.fn(() => ({
      count: 12,
    }));

    registry.register({
      id: "database.count_records",
      domain: ToolDomain.DATABASE,
      description: "Count simulated records.",
      risk: ToolRisk.READ,

      argumentSchema: z.strictObject({}),

      resultSchema: z.strictObject({
        count: z.number().int().nonnegative(),
      }),

      handler,
    });

    const result = await execute(`
    return await tools.call(
      "database.count_records",
      {}
    );
  `);

    expect(result).toMatchObject({
      status: Status.DENIED,
      error: {
        code: ErrorCode.POLICY_DENIED,
      },
    });

    expect(handler).not.toHaveBeenCalled();

    expect(engine.activeCount).toBe(0);
  });

  it("rejects invalid registered tool results inside the governed sandbox", async () => {
    const registryWithInvalidResult = new MockToolRegistry();

    const original = registryWithInvalidResult.invoke.bind(
      registryWithInvalidResult,
    );

    const invoke = vi
      .spyOn(registryWithInvalidResult, "invoke")
      .mockImplementation((name, input) => {
        if (name === "billing.get_invoice") {
          const resultSchema = z.strictObject({
            count: z.number().int().nonnegative(),
          });

          return resultSchema.parse({
            count: -1,
          });
        }

        return original(name, input);
      });

    const governedEngine = new ExecutionEngine(() => registryWithInvalidResult);

    try {
      const result = await governedEngine.execute({
        sessionId: SESSION_ID,
        code: READ_SCRIPT,
      });

      expect(result).toMatchObject({
        status: Status.FAILED,
        error: {
          code: ErrorCode.TOOL_ERROR,
        },
      });

      expect(invoke).toHaveBeenCalledTimes(1);

      expect(governedEngine.activeCount).toBe(0);

      expect(governedEngine.suspendedCount).toBe(0);
    } finally {
      governedEngine.dispose();
    }
  });
});
