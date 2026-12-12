import { describe, expect, it, vi } from "vitest";

import { ExecutionRun } from "../../src/execution/execution-run.js";

import {
  ExecutionStatus as Status,
  ExecutionErrorCode as ErrorCode,
} from "../../src/execution/execution.types.js";

function createRun(): ExecutionRun {
  return new ExecutionRun({
    sessionId: "session-001",
    code: "return 42;",
  });
}

describe("ExecutionRun", () => {
  it("creates a unique execution ID", () => {
    const first = createRun();
    const second = createRun();

    expect(first.id).not.toBe(second.id);

    expect(first.id).toMatch(/^[0-9a-f-]{36}$/i);
  });

  it("initializes with the correct state", () => {
    const run = createRun();

    expect(run.snapshot()).toMatchObject({
      sessionId: "session-001",
      status: Status.CREATED,
      startedAt: null,
      completedAt: null,
      result: null,
      error: null,
    });
  });

  it("rejects an empty session ID", () => {
    expect(
      () =>
        new ExecutionRun({
          sessionId: "",
          code: "return 42;",
        }),
    ).toThrow("Execution session ID is required");
  });

  it("rejects empty execution code", () => {
    expect(
      () =>
        new ExecutionRun({
          sessionId: "session-001",
          code: "   ",
        }),
    ).toThrow("Execution code is required");
  });

  it("preserves the original execution identity", () => {
    const run = createRun();
    const id = run.id;

    run.start();
    run.suspend();
    run.resume();

    expect(run.id).toBe(id);
    expect(run.sessionId).toBe("session-001");
    expect(run.code).toBe("return 42;");
    expect(run.status).toBe(Status.RUNNING);
  });

  it("records execution start time", () => {
    const run = createRun();

    run.start();

    expect(run.snapshot().startedAt).not.toBeNull();
  });

  it("rejects repeated execution starts", () => {
    const run = createRun();

    run.start();

    expect(() => run.start()).toThrow();
  });

  it("completes with a JSON-compatible result", () => {
    const run = createRun();

    run.start();

    run.finish({
      status: Status.COMPLETED,
      result: {
        amount: 4500,
        success: true,
      },
    });

    expect(run.terminal).toBe(true);

    expect(run.snapshot()).toMatchObject({
      status: Status.COMPLETED,
      result: {
        amount: 4500,
        success: true,
      },
      error: null,
    });

    expect(run.snapshot().completedAt).not.toBeNull();
  });

  it("records a structured veto outcome", () => {
    const run = createRun();

    run.start();
    run.suspend();

    run.finish({
      status: Status.VETOED,
      error: {
        code: ErrorCode.HUMAN_VETO,
        message: "Human operator vetoed the action",
      },
    });

    expect(run.terminal).toBe(true);

    expect(run.snapshot()).toMatchObject({
      status: Status.VETOED,
      result: null,
      error: {
        code: ErrorCode.HUMAN_VETO,
      },
    });
  });

  it("cannot resume after a veto", () => {
    const run = createRun();

    run.start();
    run.suspend();

    run.finish({
      status: Status.VETOED,
      error: {
        code: ErrorCode.HUMAN_VETO,
        message: "Vetoed",
      },
    });

    expect(() => run.resume()).toThrow();
  });

  it("accepts only one owned runtime", () => {
    const run = createRun();

    run.attachRuntime({
      dispose: vi.fn(),
    });

    expect(() =>
      run.attachRuntime({
        dispose: vi.fn(),
      }),
    ).toThrow("Execution already owns a runtime");
  });

  it("does not expose runtime handles in snapshots", () => {
    const run = createRun();

    run.attachRuntime({
      dispose: vi.fn(),
    });

    const snapshot = run.snapshot();

    expect(snapshot).not.toHaveProperty("runtime");
    expect(snapshot).not.toHaveProperty("context");
    expect(snapshot).not.toHaveProperty("code");
  });

  it("does not dispose an active runtime", () => {
    const run = createRun();
    const dispose = vi.fn();

    run.attachRuntime({ dispose });
    run.start();

    expect(() => run.disposeRuntime()).toThrow();

    expect(dispose).not.toHaveBeenCalled();
  });

  it("preserves runtime ownership during suspension", () => {
    const run = createRun();
    const dispose = vi.fn();

    run.attachRuntime({ dispose });

    run.start();
    run.suspend();
    run.resume();

    expect(dispose).not.toHaveBeenCalled();
  });

  it("disposes the owned runtime at most once", () => {
    const run = createRun();
    const dispose = vi.fn();

    run.attachRuntime({ dispose });

    run.start();

    run.finish({
      status: Status.COMPLETED,
      result: 42,
    });

    run.disposeRuntime();
    run.disposeRuntime();

    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("rejects runtime attachment after completion", () => {
    const run = createRun();

    run.start();

    run.finish({
      status: Status.COMPLETED,
      result: 42,
    });

    expect(() =>
      run.attachRuntime({
        dispose: vi.fn(),
      }),
    ).toThrow();
  });

  it("protects stored results from snapshot mutation", () => {
    const run = createRun();

    run.start();

    const result = { amount: 4500 };

    run.finish({
      status: Status.COMPLETED,
      result,
    });

    result.amount = 9999;

    const first = run.snapshot();

    expect(first.result).toEqual({
      amount: 4500,
    });

    Object.assign(first.result as object, {
      amount: 123,
    });

    expect(run.snapshot().result).toEqual({
      amount: 4500,
    });
  });
});
