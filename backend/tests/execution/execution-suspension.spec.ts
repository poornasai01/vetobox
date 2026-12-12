import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ExecutionEngine } from "../../src/execution/execution-engine.js";

import {
  ExecutionStatus as Status,
  ExecutionErrorCode as ErrorCode,
} from "../../src/execution/execution.types.js";

import { MockToolRegistry } from "../../src/tools/mock-tool-registry.js";

import { QuickJsSandbox } from "../../src/sandbox/quickjs-runtime.js";

const SESSION_ID = "session-001";

const REFUND_SCRIPT = `
  const invoice = await tools.call(
    "billing.get_invoice",
    { invoiceId: "INV-001" }
  );

  const localValue = 123;

  const refund = await tools.call(
    "billing.refund_invoice",
    {
      invoiceId: invoice.invoiceId,
      amount: invoice.amount,
      reason: "Duplicate payment"
    }
  );

  return {
    localValue,
    refunded: refund.amount
  };
`;

describe("Mid-script execution suspension", () => {
  let registry: MockToolRegistry;
  let engine: ExecutionEngine;

  beforeEach(() => {
    registry = new MockToolRegistry();

    engine = new ExecutionEngine(() => registry);
  });

  afterEach(() => {
    engine.dispose();
  });

  function execute(code = REFUND_SCRIPT) {
    return engine.execute({
      sessionId: SESSION_ID,
      code,
    });
  }

  it("suspends before invoking a mutation", async () => {
    const invoke = vi.spyOn(registry, "invoke");

    const result = await execute();

    expect(result.status).toBe(Status.AWAITING_APPROVAL);

    expect(invoke).toHaveBeenCalledTimes(1);

    expect(invoke).toHaveBeenCalledWith("billing.get_invoice", {
      invoiceId: "INV-001",
    });
  });

  it("captures validated mutation arguments", async () => {
    const result = await execute();

    expect(result.pendingApproval).toMatchObject({
      toolName: "billing.refund_invoice",
      arguments: {
        invoiceId: "INV-001",
        amount: 4500,
        reason: "Duplicate payment",
      },
    });
  });

  it("generates a unique approval ID", async () => {
    const first = await execute();
    const second = await execute();

    expect(first.pendingApproval?.id).toMatch(/^[0-9a-f-]{36}$/i);

    expect(first.pendingApproval?.id).not.toBe(second.pendingApproval?.id);
  });

  it("retains the original execution identity", async () => {
    const result = await execute();

    const suspended = engine.getSuspended(result.id, SESSION_ID);

    expect(suspended).toEqual(result);
    expect(engine.suspendedCount).toBe(1);
  });

  it("does not mark a suspended execution completed", async () => {
    const result = await execute();

    expect(result.startedAt).not.toBeNull();
    expect(result.completedAt).toBeNull();
    expect(result.result).toBeNull();
    expect(result.error).toBeNull();
  });

  it("preserves the original approval arguments", async () => {
    const result = await execute(`
      const input = {
        invoiceId: "INV-001",
        amount: 4500,
        reason: "Duplicate payment"
      };

      const pending = tools.call(
        "billing.refund_invoice",
        input
      );

      input.amount = 1;

      return await pending;
    `);

    expect(result.pendingApproval?.arguments).toMatchObject({
      amount: 4500,
    });
  });

  it("protects retained approval data from snapshot mutation", async () => {
    const result = await execute();

    Object.assign(result.pendingApproval?.arguments as object, { amount: 1 });

    expect(
      engine.getSuspended(result.id, SESSION_ID)?.pendingApproval?.arguments,
    ).toMatchObject({
      amount: 4500,
    });
  });

  it("does not execute later queued operations", async () => {
    const invoke = vi.spyOn(registry, "invoke");

    const result = await execute(`
      return await Promise.all([
        tools.call(
          "billing.refund_invoice",
          {
            invoiceId: "INV-001",
            amount: 4500,
            reason: "Duplicate payment"
          }
        ),
        tools.call(
          "billing.get_invoice",
          { invoiceId: "INV-001" }
        )
      ]);
    `);

    expect(result.status).toBe(Status.AWAITING_APPROVAL);

    expect(invoke).not.toHaveBeenCalled();
  });

  it("rejects invalid mutations without requesting approval", async () => {
    const invoke = vi.spyOn(registry, "invoke");

    const result = await execute(`
      return await tools.call(
        "billing.refund_invoice",
        {
          invoiceId: "INV-001",
          amount: -1,
          reason: "Invalid refund"
        }
      );
    `);

    expect(result.status).toBe(Status.DENIED);

    expect(result.error?.code).toBe(ErrorCode.POLICY_DENIED);

    expect(result.pendingApproval).toBeUndefined();

    expect(invoke).not.toHaveBeenCalled();

    expect(engine.suspendedCount).toBe(0);
  });

  it("completes read-only scripts without approval", async () => {
    const result = await execute(`
      return await tools.call(
        "billing.get_invoice",
        { invoiceId: "INV-001" }
      );
    `);

    expect(result.status).toBe(Status.COMPLETED);
    expect(result.pendingApproval).toBeUndefined();
    expect(engine.suspendedCount).toBe(0);
  });

  it("does not expose another session's suspended execution", async () => {
    const result = await execute();

    expect(engine.getSuspended(result.id, "different-session")).toBeNull();
  });

  it("rejects cancellation by another session", async () => {
    const result = await execute();

    expect(engine.cancelSuspended(result.id, "different-session")).toBeNull();

    expect(engine.suspendedCount).toBe(1);
  });

  it("cancels and releases a suspended execution", async () => {
    const invoke = vi.spyOn(registry, "invoke");

    const result = await execute();

    const cancelled = engine.cancelSuspended(result.id, SESSION_ID);

    expect(cancelled?.status).toBe(Status.CANCELLED);

    expect(cancelled?.pendingApproval).toBeUndefined();

    expect(engine.suspendedCount).toBe(0);

    expect(invoke).toHaveBeenCalledTimes(1);

    expect(engine.getSuspended(result.id, SESSION_ID)).toBeNull();
  });

  it("leaves the underlying mock invoice unchanged", async () => {
    await execute();

    expect(
      registry.invoke("billing.get_invoice", { invoiceId: "INV-001" }),
    ).toMatchObject({
      refundedAmount: 0,
      status: "paid",
    });
  });

  it("disposes all retained executions safely", async () => {
    await execute();
    await execute();

    expect(engine.suspendedCount).toBe(2);

    engine.dispose();
    engine.dispose();

    expect(engine.suspendedCount).toBe(0);
  });
});

describe("Suspended QuickJS runtime ownership", () => {
  it("retains the live sandbox during approval", async () => {
    const registry = new MockToolRegistry();

    const sandbox = await QuickJsSandbox.create(registry);

    try {
      const result = sandbox.evaluate(REFUND_SCRIPT);

      expect(result.ok).toBeNull();

      expect(sandbox.disposed).toBe(false);

      expect(sandbox.pendingApproval).toMatchObject({
        toolName: "billing.refund_invoice",
      });

      expect(() => sandbox.evaluate("return 42;")).toThrow(
        "Sandbox has already evaluated a script",
      );
    } finally {
      sandbox.dispose();
    }

    expect(sandbox.disposed).toBe(true);
  });

  it("retains approval by default", async () => {
    const sandbox = await QuickJsSandbox.create();

    try {
      expect(sandbox.evaluate(REFUND_SCRIPT)).toMatchObject({
        ok: null,
        approval: {
          toolName: "billing.refund_invoice",
        },
      });
    } finally {
      sandbox.dispose();
    }
  });
});
