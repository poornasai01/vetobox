import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ExecutionEngine } from "../../src/execution/execution-engine.js";

import {
  ExecutionStatus as Status,
  ExecutionErrorCode as ErrorCode,
  type ExecutionSnapshot,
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
    invoiceId: invoice.invoiceId,
    refunded: refund.amount
  };
`;

describe("Execution approval and continuation", () => {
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

  function execute(code = REFUND_SCRIPT) {
    return engine.execute({
      sessionId: SESSION_ID,
      code,
    });
  }

  function approvalId(execution: ExecutionSnapshot): string {
    const id = execution.pendingApproval?.id;

    if (!id) {
      throw new Error("Expected a pending approval");
    }

    return id;
  }

  function approve(execution: ExecutionSnapshot) {
    return engine.approve(execution.id, SESSION_ID, approvalId(execution));
  }

  it("completes an approved execution", async () => {
    const suspended = await execute();

    expect(suspended.status).toBe(Status.AWAITING_APPROVAL);

    const result = approve(suspended);

    expect(result).toMatchObject({
      status: Status.COMPLETED,
      result: {
        localValue: 123,
        invoiceId: "INV-001",
        refunded: 4500,
      },
      error: null,
    });
  });

  it("preserves the original execution identity", async () => {
    const suspended = await execute();

    const result = approve(suspended);

    expect(result?.id).toBe(suspended.id);

    expect(result?.sessionId).toBe(suspended.sessionId);

    expect(result?.createdAt).toBe(suspended.createdAt);

    expect(result?.startedAt).toBe(suspended.startedAt);
  });

  it("does not recreate or reevaluate the sandbox", async () => {
    const create = vi.spyOn(QuickJsSandbox, "create");

    const evaluate = vi.spyOn(QuickJsSandbox.prototype, "evaluate");

    const suspended = await execute();

    const result = approve(suspended);

    expect(result?.status).toBe(Status.COMPLETED);

    expect(create).toHaveBeenCalledTimes(1);

    expect(evaluate).toHaveBeenCalledTimes(1);
  });

  it("invokes the approved mutation exactly once", async () => {
    const invoke = vi.spyOn(registry, "invoke");

    const suspended = await execute();

    expect(invoke).toHaveBeenCalledTimes(1);

    approve(suspended);

    expect(invoke).toHaveBeenCalledTimes(2);

    expect(
      invoke.mock.calls.filter(([name]) => name === "billing.refund_invoice"),
    ).toHaveLength(1);
  });

  it("invokes the original approved arguments", async () => {
    const invoke = vi.spyOn(registry, "invoke");

    const suspended = await execute();

    const args = suspended.pendingApproval?.arguments;

    if (typeof args !== "object" || args === null) {
      throw new Error("Expected approval arguments");
    }

    Object.assign(args, { amount: 1 });

    approve(suspended);

    expect(invoke).toHaveBeenCalledWith("billing.refund_invoice", {
      invoiceId: "INV-001",
      amount: 4500,
      reason: "Duplicate payment",
    });
  });

  it("rejects repeated approval submissions", async () => {
    const invoke = vi.spyOn(registry, "invoke");

    const suspended = await execute();

    expect(approve(suspended)?.status).toBe(Status.COMPLETED);

    expect(approve(suspended)).toBeNull();

    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("rejects an invalid approval ID", async () => {
    const suspended = await execute();

    expect(
      engine.approve(suspended.id, SESSION_ID, "invalid-approval"),
    ).toBeNull();

    expect(engine.suspendedCount).toBe(1);

    expect(approve(suspended)?.status).toBe(Status.COMPLETED);
  });

  it("rejects approval from another session", async () => {
    const invoke = vi.spyOn(registry, "invoke");

    const suspended = await execute();

    expect(
      engine.approve(suspended.id, "different-session", approvalId(suspended)),
    ).toBeNull();

    expect(invoke).toHaveBeenCalledTimes(1);

    expect(engine.suspendedCount).toBe(1);
  });

  it("rejects approval for an unknown execution", () => {
    expect(
      engine.approve("unknown-run", SESSION_ID, "unknown-approval"),
    ).toBeNull();
  });

  it("blocks reentrant approval during mutation invocation", async () => {
    const suspended = await execute();

    const originalInvoke = registry.invoke.bind(registry);

    let replay: ExecutionSnapshot | null | undefined;

    const invoke = vi
      .spyOn(registry, "invoke")
      .mockImplementation((name, input) => {
        if (name === "billing.refund_invoice") {
          replay = approve(suspended);
        }

        return originalInvoke(name, input);
      });

    const result = approve(suspended);

    expect(result?.status).toBe(Status.COMPLETED);

    expect(replay).toBeNull();

    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("allows a second approval in the same execution", async () => {
    const suspended = await execute(`
      const original = 123;

      const first = await tools.call(
        "billing.refund_invoice",
        {
          invoiceId: "INV-001",
          amount: 2000,
          reason: "First refund"
        }
      );

      const second = await tools.call(
        "billing.refund_invoice",
        {
          invoiceId: "INV-001",
          amount: 2500,
          reason: "Second refund"
        }
      );

      return {
        original,
        total: first.amount + second.amount
      };
    `);

    const second = approve(suspended);

    expect(second?.status).toBe(Status.AWAITING_APPROVAL);

    if (!second) {
      throw new Error("Expected second approval");
    }

    expect(second.id).toBe(suspended.id);

    expect(approvalId(second)).not.toBe(approvalId(suspended));

    expect(approve(suspended)).toBeNull();

    const result = approve(second);

    expect(result).toMatchObject({
      id: suspended.id,
      status: Status.COMPLETED,
      result: {
        original: 123,
        total: 4500,
      },
    });
  });

  it("continues with a subsequent read after approval", async () => {
    const suspended = await execute(`
      await tools.call(
        "billing.refund_invoice",
        {
          invoiceId: "INV-001",
          amount: 4500,
          reason: "Duplicate payment"
        }
      );

      return await tools.call(
        "billing.get_invoice",
        { invoiceId: "INV-001" }
      );
    `);

    expect(approve(suspended)).toMatchObject({
      status: Status.COMPLETED,
      result: {
        status: "refunded",
        refundedAmount: 4500,
      },
    });
  });

  it("excludes human waiting time from active execution budget", async () => {
    const suspended = await execute();

    const actualNow = performance.now();

    const clock = vi
      .spyOn(performance, "now")
      .mockImplementation(() => actualNow + 60_000);

    try {
      expect(approve(suspended)?.status).toBe(Status.COMPLETED);
    } finally {
      clock.mockRestore();
    }
  });

  it("returns a terminal tool failure if the approved tool fails", async () => {
    const suspended = await execute();

    vi.spyOn(registry, "invoke").mockImplementation(() => {
      throw new Error("Confidential provider failure");
    });

    const result = approve(suspended);

    expect(result).toMatchObject({
      status: Status.FAILED,
      error: {
        code: ErrorCode.TOOL_ERROR,
      },
    });

    expect(JSON.stringify(result)).not.toContain(
      "Confidential provider failure",
    );

    expect(engine.suspendedCount).toBe(0);
  });

  it("prevents guest catch blocks from continuing after a governed tool failure", async () => {
    const suspended = await execute(`
      try {
        await tools.call(
          "billing.refund_invoice",
          {
            invoiceId: "INV-001",
            amount: 4500,
            reason: "Duplicate payment"
          }
        );
      } catch (error) {
        return error.message;
      }
    `);

    vi.spyOn(registry, "invoke").mockImplementation(() => {
      throw new Error("Host failure");
    });

    const result = approve(suspended);

    expect(result).toMatchObject({
      status: Status.FAILED,
      result: null,
      error: {
        code: ErrorCode.TOOL_ERROR,
      },
    });

    expect(JSON.stringify(result)).not.toContain("Host failure");

    expect(engine.activeCount).toBe(0);

    expect(engine.suspendedCount).toBe(0);
  });

  it("interrupts an infinite loop after approval", async () => {
    const suspended = await execute(`
      await tools.call(
        "billing.refund_invoice",
        {
          invoiceId: "INV-001",
          amount: 4500,
          reason: "Duplicate payment"
        }
      );

      while (true) {}
    `);

    expect(approve(suspended)).toMatchObject({
      status: Status.TIMED_OUT,
      error: {
        code: ErrorCode.EXECUTION_TIMEOUT,
      },
    });

    expect(engine.suspendedCount).toBe(0);
  });

  it("removes pending approval metadata after completion", async () => {
    const suspended = await execute();

    const result = approve(suspended);

    expect(result?.completedAt).not.toBeNull();

    expect(result?.pendingApproval).toBeUndefined();

    expect(engine.suspendedCount).toBe(0);

    expect(engine.getSuspended(suspended.id, SESSION_ID)).toBeNull();
  });

  it("disposes the runtime after successful continuation", async () => {
    const dispose = vi.spyOn(QuickJsSandbox.prototype, "dispose");

    const suspended = await execute();

    expect(dispose).not.toHaveBeenCalled();

    expect(approve(suspended)?.status).toBe(Status.COMPLETED);

    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("rejects approval after cancellation", async () => {
    const invoke = vi.spyOn(registry, "invoke");

    const suspended = await execute();

    engine.cancelSuspended(suspended.id, SESSION_ID);

    expect(approve(suspended)).toBeNull();

    expect(invoke).toHaveBeenCalledTimes(1);
  });
});
