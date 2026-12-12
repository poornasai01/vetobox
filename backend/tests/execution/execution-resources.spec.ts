import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ExecutionEngine } from "../../src/execution/execution-engine.js";

import { EXECUTION_LIMITS } from "../../src/execution/execution-limits.js";

import {
  ExecutionStatus as Status,
  ExecutionErrorCode as ErrorCode,
} from "../../src/execution/execution.types.js";

import { MockToolRegistry } from "../../src/tools/mock-tool-registry.js";

import { QuickJsSandbox } from "../../src/sandbox/quickjs-runtime.js";

const SESSION_ID = "resource-session";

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

describe("Execution resource enforcement", () => {
  let registry: MockToolRegistry;
  let engine: ExecutionEngine;

  beforeEach(() => {
    registry = new MockToolRegistry();

    engine = new ExecutionEngine(() => registry);
  });

  afterEach(() => {
    engine.dispose();

    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function execute(code = REFUND_SCRIPT) {
    return engine.execute({
      sessionId: SESSION_ID,
      code,
    });
  }

  it("releases capacity after successful execution", async () => {
    const result = await execute("return 42;");

    expect(result.status).toBe(Status.COMPLETED);
    expect(engine.activeCount).toBe(0);
  });

  it("releases capacity after script failure", async () => {
    const result = await execute(`
      throw new Error("failure");
    `);

    expect(result.status).toBe(Status.FAILED);
    expect(engine.activeCount).toBe(0);
  });

  it("retains capacity during human approval", async () => {
    const result = await execute();

    expect(result.status).toBe(Status.AWAITING_APPROVAL);

    expect(engine.activeCount).toBe(1);
    expect(engine.suspendedCount).toBe(1);
  });

  it("enforces concurrent execution capacity", async () => {
    for (let i = 0; i < EXECUTION_LIMITS.maxConcurrentExecutions; i++) {
      const result = await execute();

      expect(result.status).toBe(Status.AWAITING_APPROVAL);
    }

    const create = vi.spyOn(QuickJsSandbox, "create");

    const rejected = await execute();

    expect(rejected).toMatchObject({
      status: Status.FAILED,
      error: {
        code: ErrorCode.RESOURCE_LIMIT_EXCEEDED,
      },
    });

    expect(create).not.toHaveBeenCalled();

    expect(engine.activeCount).toBe(EXECUTION_LIMITS.maxConcurrentExecutions);
  });

  it("reserves capacity before VM initialization", async () => {
    const executions = await Promise.all(
      Array.from(
        {
          length: EXECUTION_LIMITS.maxConcurrentExecutions + 1,
        },
        () => execute(),
      ),
    );

    expect(
      executions.filter((result) => result.status === Status.AWAITING_APPROVAL),
    ).toHaveLength(EXECUTION_LIMITS.maxConcurrentExecutions);

    expect(
      executions.filter(
        (result) => result.error?.code === ErrorCode.RESOURCE_LIMIT_EXCEEDED,
      ),
    ).toHaveLength(1);
  });

  it("releases capacity after cancellation", async () => {
    const suspended = await execute();

    engine.cancelSuspended(suspended.id, SESSION_ID);

    expect(engine.activeCount).toBe(0);
  });

  it("releases capacity after veto", async () => {
    const suspended = await execute();

    engine.veto(suspended.id, SESSION_ID, suspended.pendingApproval!.id);

    expect(engine.activeCount).toBe(0);
  });

  it("releases capacity after approval", async () => {
    const suspended = await execute();

    const result = engine.approve(
      suspended.id,
      SESSION_ID,
      suspended.pendingApproval!.id,
    );

    expect(result?.status).toBe(Status.COMPLETED);

    expect(engine.activeCount).toBe(0);
  });

  it("automatically disposes expired approvals", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout"],
    });

    const invoke = vi.spyOn(registry, "invoke");

    const dispose = vi.spyOn(QuickJsSandbox.prototype, "dispose");

    const suspended = await execute();

    vi.advanceTimersByTime(EXECUTION_LIMITS.approvalTimeoutMs + 1);

    expect(engine.suspendedCount).toBe(0);
    expect(engine.activeCount).toBe(0);

    expect(dispose).toHaveBeenCalledTimes(1);
    expect(invoke).not.toHaveBeenCalled();

    expect(
      engine.approve(suspended.id, SESSION_ID, suspended.pendingApproval!.id),
    ).toBeNull();
  });

  it("rejects expired approval before invoking a mutation", async () => {
    const suspended = await execute();

    const invoke = vi.spyOn(registry, "invoke");

    const now = performance.now();

    const clock = vi
      .spyOn(performance, "now")
      .mockReturnValue(now + EXECUTION_LIMITS.approvalTimeoutMs + 1);

    try {
      const result = engine.approve(
        suspended.id,
        SESSION_ID,
        suspended.pendingApproval!.id,
      );

      expect(result).toMatchObject({
        status: Status.TIMED_OUT,
        error: {
          code: ErrorCode.APPROVAL_EXPIRED,
        },
      });

      expect(invoke).not.toHaveBeenCalled();
      expect(engine.activeCount).toBe(0);
    } finally {
      clock.mockRestore();
    }
  });

  it("enforces overall elapsed execution lifetime", async () => {
    const suspended = await execute();

    const invoke = vi.spyOn(registry, "invoke");

    const now = performance.now();

    const clock = vi
      .spyOn(performance, "now")
      .mockReturnValue(now + EXECUTION_LIMITS.wallTimeMs + 1);

    try {
      const result = engine.approve(
        suspended.id,
        SESSION_ID,
        suspended.pendingApproval!.id,
      );

      expect(result).toMatchObject({
        status: Status.TIMED_OUT,
        error: {
          code: ErrorCode.EXECUTION_TIMEOUT,
        },
      });

      expect(invoke).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it("clears approval timers after successful continuation", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout"],
    });

    const suspended = await execute();

    const result = engine.approve(
      suspended.id,
      SESSION_ID,
      suspended.pendingApproval!.id,
    );

    expect(result?.status).toBe(Status.COMPLETED);

    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears approval timers after veto", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout"],
    });

    const suspended = await execute();

    engine.veto(suspended.id, SESSION_ID, suspended.pendingApproval!.id);

    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears approval timers after cancellation", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout"],
    });

    const suspended = await execute();

    engine.cancelSuspended(suspended.id, SESSION_ID);

    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not permit guest code to suppress the tool call limit", async () => {
    const result = await execute(`
      try {
        for (let i = 0; i < 33; i++) {
          await tools.call(
            "billing.get_invoice",
            { invoiceId: "INV-001" }
          );
        }
      } catch (error) {
        return "Ignored resource violation";
      }

      return "Completed";
    `);

    expect(result).toMatchObject({
      status: Status.FAILED,
      error: {
        code: ErrorCode.RESOURCE_LIMIT_EXCEEDED,
      },
    });
  });

  it("blocks new execution after engine disposal", async () => {
    engine.dispose();

    const create = vi.spyOn(QuickJsSandbox, "create");

    const result = await execute();

    expect(result.status).toBe(Status.CANCELLED);

    expect(create).not.toHaveBeenCalled();
  });

  it("cleans up an initializing execution after engine disposal", async () => {
    const pending = execute();

    engine.dispose();

    const result = await pending;

    expect(result.status).toBe(Status.CANCELLED);

    expect(engine.activeCount).toBe(0);
    expect(engine.suspendedCount).toBe(0);
  });

  it("releases all retained executions on disposal", async () => {
    await execute();
    await execute();

    engine.dispose();
    engine.dispose();

    expect(engine.activeCount).toBe(0);
    expect(engine.suspendedCount).toBe(0);
  });

  it("interrupts an unbounded guest memory allocation", async () => {
    const result = await execute(`
      const retained = [];

      while (true) {
        retained.push(
          new Array(100000).fill(123)
        );
      }
    `);

    expect([Status.FAILED, Status.TIMED_OUT]).toContain(result.status);

    expect(engine.activeCount).toBe(0);
  });

  it("bounds recursive guest stack growth", async () => {
    const result = await execute(`
      function recurse() {
        return 1 + recurse();
      }

      return recurse();
    `);

    expect(result.status).toBe(Status.FAILED);
    expect(engine.activeCount).toBe(0);
  });
});
