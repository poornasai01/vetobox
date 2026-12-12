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

const REFUND_CALL = `
  tools.call(
    "billing.refund_invoice",
    {
      invoiceId: "INV-001",
      amount: 4500,
      reason: "Duplicate payment"
    }
  )
`;

const REFUND_SCRIPT = `
  const invoice = await tools.call(
    "billing.get_invoice",
    { invoiceId: "INV-001" }
  );

  const refund = await ${REFUND_CALL};

  return {
    invoice,
    refund
  };
`;

describe("Host-enforced execution veto", () => {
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
      throw new Error("Expected pending approval");
    }

    return id;
  }

  function veto(execution: ExecutionSnapshot) {
    return engine.veto(execution.id, SESSION_ID, approvalId(execution));
  }

  function approve(execution: ExecutionSnapshot) {
    return engine.approve(execution.id, SESSION_ID, approvalId(execution));
  }

  it("terminates execution with a structured veto outcome", async () => {
    const suspended = await execute();

    expect(suspended.status).toBe(Status.AWAITING_APPROVAL);

    const result = veto(suspended);

    expect(result).toMatchObject({
      id: suspended.id,
      sessionId: SESSION_ID,
      status: Status.VETOED,
      result: null,
      error: {
        code: ErrorCode.HUMAN_VETO,
        message: "Human operator vetoed the action.",
      },
    });

    expect(result?.completedAt).not.toBeNull();

    expect(result?.pendingApproval).toBeUndefined();
  });

  it("never invokes the vetoed mutation", async () => {
    const invoke = vi.spyOn(registry, "invoke");

    const suspended = await execute();

    expect(invoke).toHaveBeenCalledTimes(1);

    veto(suspended);

    expect(invoke).toHaveBeenCalledTimes(1);

    expect(invoke).not.toHaveBeenCalledWith(
      "billing.refund_invoice",
      expect.anything(),
    );
  });

  it("leaves the mock invoice unchanged", async () => {
    const suspended = await execute();

    veto(suspended);

    expect(
      registry.invoke("billing.get_invoice", { invoiceId: "INV-001" }),
    ).toMatchObject({
      status: "paid",
      refundedAmount: 0,
    });
  });

  it("prevents try-catch from bypassing a veto", async () => {
    const invoke = vi.spyOn(registry, "invoke");

    const suspended = await execute(`
      try {
        await ${REFUND_CALL};
      } catch (error) {
        await tools.call(
          "billing.refund_invoice",
          {
            invoiceId: "INV-001",
            amount: 100,
            reason: "Fallback refund"
          }
        );
      }

      return "Recovered from failure";
    `);

    expect(suspended.status).toBe(Status.AWAITING_APPROVAL);

    expect(veto(suspended)?.status).toBe(Status.VETOED);

    expect(invoke).not.toHaveBeenCalled();
  });

  it("prevents finally blocks from dispatching tools after veto", async () => {
    const invoke = vi.spyOn(registry, "invoke");

    const suspended = await execute(`
      try {
        await ${REFUND_CALL};
      } finally {
        await tools.call(
          "billing.get_invoice",
          { invoiceId: "INV-001" }
        );
      }
    `);

    expect(veto(suspended)?.status).toBe(Status.VETOED);

    expect(invoke).not.toHaveBeenCalled();
  });

  it("discards parallel queued mutations after veto", async () => {
    const invoke = vi.spyOn(registry, "invoke");

    const suspended = await execute(`
      return await Promise.all([
        ${REFUND_CALL},
        tools.call(
          "billing.refund_invoice",
          {
            invoiceId: "INV-001",
            amount: 100,
            reason: "Parallel refund"
          }
        )
      ]);
    `);

    expect(suspended.status).toBe(Status.AWAITING_APPROVAL);

    expect(veto(suspended)?.status).toBe(Status.VETOED);

    expect(invoke).not.toHaveBeenCalled();
  });

  it("discards detached promise continuations after veto", async () => {
    const invoke = vi.spyOn(registry, "invoke");

    const suspended = await execute(`
      const pending = ${REFUND_CALL};

      pending.then(
        () => tools.call(
          "billing.get_invoice",
          { invoiceId: "INV-001" }
        ),
        () => tools.call(
          "billing.refund_invoice",
          {
            invoiceId: "INV-001",
            amount: 100,
            reason: "Rejected fallback"
          }
        )
      );

      return await pending;
    `);

    expect(veto(suspended)?.status).toBe(Status.VETOED);

    expect(invoke).not.toHaveBeenCalled();
  });

  it("rejects approval replay after veto", async () => {
    const invoke = vi.spyOn(registry, "invoke");

    const suspended = await execute();

    veto(suspended);

    expect(approve(suspended)).toBeNull();

    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("rejects duplicate veto submissions", async () => {
    const suspended = await execute();

    expect(veto(suspended)?.status).toBe(Status.VETOED);

    expect(veto(suspended)).toBeNull();
  });

  it("rejects veto from another session", async () => {
    const suspended = await execute();

    expect(
      engine.veto(suspended.id, "different-session", approvalId(suspended)),
    ).toBeNull();

    expect(engine.suspendedCount).toBe(1);

    expect(approve(suspended)?.status).toBe(Status.COMPLETED);
  });

  it("rejects an incorrect approval ID", async () => {
    const suspended = await execute();

    expect(
      engine.veto(suspended.id, SESSION_ID, "incorrect-approval"),
    ).toBeNull();

    expect(engine.suspendedCount).toBe(1);

    expect(veto(suspended)?.status).toBe(Status.VETOED);
  });

  it("rejects veto for an unknown execution", () => {
    expect(
      engine.veto("unknown-run", SESSION_ID, "unknown-approval"),
    ).toBeNull();
  });

  it("rejects veto after successful approval", async () => {
    const suspended = await execute();

    expect(approve(suspended)?.status).toBe(Status.COMPLETED);

    expect(veto(suspended)).toBeNull();
  });

  it("disposes the retained runtime exactly once", async () => {
    const dispose = vi.spyOn(QuickJsSandbox.prototype, "dispose");

    const suspended = await execute();

    expect(dispose).not.toHaveBeenCalled();

    veto(suspended);
    veto(suspended);
    engine.dispose();

    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("does not invoke sandbox continuation after veto", async () => {
    const continuation = vi.spyOn(QuickJsSandbox.prototype, "approve");

    const suspended = await execute();

    veto(suspended);

    expect(continuation).not.toHaveBeenCalled();
  });

  it("removes all retained execution metadata after veto", async () => {
    const suspended = await execute();

    veto(suspended);

    expect(engine.suspendedCount).toBe(0);

    expect(engine.getSuspended(suspended.id, SESSION_ID)).toBeNull();

    expect(engine.cancelSuspended(suspended.id, SESSION_ID)).toBeNull();
  });

  it("does not roll back previously approved mutations", async () => {
    const suspended = await execute(`
      await tools.call(
        "billing.refund_invoice",
        {
          invoiceId: "INV-001",
          amount: 1000,
          reason: "First refund"
        }
      );

      return await tools.call(
        "billing.refund_invoice",
        {
          invoiceId: "INV-001",
          amount: 3500,
          reason: "Second refund"
        }
      );
    `);

    const second = approve(suspended);

    expect(second?.status).toBe(Status.AWAITING_APPROVAL);

    if (!second) {
      throw new Error("Expected second approval");
    }

    expect(veto(second)?.status).toBe(Status.VETOED);

    expect(
      registry.invoke("billing.get_invoice", { invoiceId: "INV-001" }),
    ).toMatchObject({
      refundedAmount: 1000,
    });
  });
});
