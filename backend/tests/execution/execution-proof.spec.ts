import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ExecutionEngine } from "../../src/execution/execution-engine.js";

import {
  ExecutionStatus as Status,
  ExecutionErrorCode as ErrorCode,
  type ExecutionSnapshot,
} from "../../src/execution/execution.types.js";

import { MockToolRegistry } from "../../src/tools/mock-tool-registry.js";

import { QuickJsSandbox } from "../../src/sandbox/quickjs-runtime.js";

const SESSION_ID = "technical-proof-session";

const WORKFLOW_SCRIPT = `
  const invoice = await tools.call(
    "billing.get_invoice",
    { invoiceId: "INV-001" }
  );

  const workflowMarker = "original-execution";
  const originalAmount = invoice.amount;

  if (!invoice.duplicate) {
    return { refunded: false };
  }

  const refund = await tools.call(
    "billing.refund_invoice",
    {
      invoiceId: invoice.invoiceId,
      amount: originalAmount,
      reason: "Duplicate payment"
    }
  );

  const notification = await tools.call(
    "email.send_notification",
    {
      recipient: "customer001@example.com",
      subject: "Refund completed",
      message: "Refunded $" + refund.amount +
        " for invoice " + invoice.invoiceId
    }
  );

  return {
    workflowMarker,
    invoiceId: invoice.invoiceId,
    originalAmount,
    refundedAmount: refund.amount,
    notificationId: notification.notificationId,
    notificationStatus: notification.status
  };
`;

describe("Complete sandbox technical proof", () => {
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

  function execute() {
    return engine.execute({
      sessionId: SESSION_ID,
      code: WORKFLOW_SCRIPT,
    });
  }

  function approve(snapshot: ExecutionSnapshot): ExecutionSnapshot {
    const approval = snapshot.pendingApproval;

    if (!approval) {
      throw new Error("Expected pending approval");
    }

    const result = engine.approve(snapshot.id, SESSION_ID, approval.id);

    if (!result) {
      throw new Error("Approval failed");
    }

    return result;
  }

  function veto(snapshot: ExecutionSnapshot): ExecutionSnapshot {
    const approval = snapshot.pendingApproval;

    if (!approval) {
      throw new Error("Expected pending approval");
    }

    const result = engine.veto(snapshot.id, SESSION_ID, approval.id);

    if (!result) {
      throw new Error("Veto failed");
    }

    return result;
  }

  it("completes the approved enterprise workflow", async () => {
    const invoke = vi.spyOn(registry, "invoke");

    const first = await execute();

    expect(first.status).toBe(Status.AWAITING_APPROVAL);

    expect(first.pendingApproval).toMatchObject({
      toolName: "billing.refund_invoice",
      arguments: {
        invoiceId: "INV-001",
        amount: 4500,
        reason: "Duplicate payment",
      },
    });

    expect(invoke).toHaveBeenCalledTimes(1);

    const second = approve(first);

    expect(second.status).toBe(Status.AWAITING_APPROVAL);

    expect(second.pendingApproval).toMatchObject({
      toolName: "email.send_notification",
      arguments: {
        recipient: "customer001@example.com",
        subject: "Refund completed",
        message: "Refunded $4500 for invoice INV-001",
      },
    });

    expect(invoke).toHaveBeenCalledTimes(2);

    const completed = approve(second);

    expect(completed).toMatchObject({
      id: first.id,
      status: Status.COMPLETED,
      result: {
        workflowMarker: "original-execution",
        invoiceId: "INV-001",
        originalAmount: 4500,
        refundedAmount: 4500,
        notificationId: "NOTIFICATION-1",
        notificationStatus: "sent",
      },
      error: null,
    });

    expect(invoke.mock.calls.map(([name]) => name)).toEqual([
      "billing.get_invoice",
      "billing.refund_invoice",
      "email.send_notification",
    ]);

    expect(engine.activeCount).toBe(0);
    expect(engine.suspendedCount).toBe(0);
  });

  it("retains one VM across both approvals", async () => {
    const create = vi.spyOn(QuickJsSandbox, "create");

    const evaluate = vi.spyOn(QuickJsSandbox.prototype, "evaluate");

    const dispose = vi.spyOn(QuickJsSandbox.prototype, "dispose");

    const first = await execute();

    expect(dispose).not.toHaveBeenCalled();

    const second = approve(first);

    expect(second.id).toBe(first.id);

    expect(second.startedAt).toBe(first.startedAt);

    expect(dispose).not.toHaveBeenCalled();

    const completed = approve(second);

    expect(completed.status).toBe(Status.COMPLETED);

    expect(completed.id).toBe(first.id);

    expect(create).toHaveBeenCalledTimes(1);
    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("prevents refund and notification after refund veto", async () => {
    const invoke = vi.spyOn(registry, "invoke");

    const first = await execute();

    const result = veto(first);

    expect(result).toMatchObject({
      id: first.id,
      status: Status.VETOED,
      result: null,
      error: {
        code: ErrorCode.HUMAN_VETO,
      },
    });

    expect(invoke.mock.calls.map(([name]) => name)).toEqual([
      "billing.get_invoice",
    ]);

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

  it("blocks notification while preserving a previously approved refund", async () => {
    const invoke = vi.spyOn(registry, "invoke");

    const first = await execute();

    const second = approve(first);

    const result = veto(second);

    expect(result.status).toBe(Status.VETOED);

    expect(invoke.mock.calls.map(([name]) => name)).toEqual([
      "billing.get_invoice",
      "billing.refund_invoice",
    ]);

    expect(
      registry.invoke("billing.get_invoice", {
        invoiceId: "INV-001",
      }),
    ).toMatchObject({
      refundedAmount: 4500,
      status: "refunded",
    });

    expect(engine.activeCount).toBe(0);
  });

  it("rejects replayed approvals across the complete workflow", async () => {
    const invoke = vi.spyOn(registry, "invoke");

    const first = await execute();

    const second = approve(first);

    expect(
      engine.approve(first.id, SESSION_ID, first.pendingApproval!.id),
    ).toBeNull();

    const result = approve(second);

    expect(result.status).toBe(Status.COMPLETED);

    expect(
      engine.approve(second.id, SESSION_ID, second.pendingApproval!.id),
    ).toBeNull();

    expect(invoke).toHaveBeenCalledTimes(3);
  });

  it("prevents notification through a catch or finally bypass", async () => {
    const invoke = vi.spyOn(registry, "invoke");

    const suspended = await engine.execute({
      sessionId: SESSION_ID,
      code: `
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
          return "Veto ignored";
        } finally {
          await tools.call(
            "email.send_notification",
            {
              recipient: "customer001@example.com",
              subject: "Refund completed",
              message: "Refund was processed."
            }
          );
        }
      `,
    });

    expect(suspended.status).toBe(Status.AWAITING_APPROVAL);

    expect(veto(suspended).status).toBe(Status.VETOED);

    expect(invoke).not.toHaveBeenCalled();

    expect(engine.activeCount).toBe(0);
  });
});
