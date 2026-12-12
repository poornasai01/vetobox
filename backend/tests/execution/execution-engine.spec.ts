import { describe, expect, it } from "vitest";

import { ExecutionEngine } from "../../src/execution/execution-engine.js";

import {
  ExecutionStatus as Status,
  ExecutionErrorCode as ErrorCode,
} from "../../src/execution/execution.types.js";

describe("ExecutionEngine", () => {
  const engine = new ExecutionEngine();

  it("completes a successful execution", async () => {
    const result = await engine.execute({
      sessionId: "session-001",
      code: "return 42;",
    });

    expect(result).toMatchObject({
      sessionId: "session-001",
      status: Status.COMPLETED,
      result: 42,
      error: null,
    });

    expect(result.startedAt).not.toBeNull();
    expect(result.completedAt).not.toBeNull();
  });

  it("completes asynchronous execution", async () => {
    const result = await engine.execute({
      sessionId: "session-001",
      code: `
        const value = await Promise.resolve(4500);
        return { amount: value };
      `,
    });

    expect(result).toMatchObject({
      status: Status.COMPLETED,
      result: {
        amount: 4500,
      },
    });
  });

  it("returns a terminal script failure", async () => {
    const result = await engine.execute({
      sessionId: "session-001",
      code: `throw new Error("failure");`,
    });

    expect(result).toMatchObject({
      status: Status.FAILED,
      result: null,
      error: {
        code: ErrorCode.SCRIPT_ERROR,
      },
    });
  });

  it("maps interrupted execution to TIMED_OUT", async () => {
    const result = await engine.execute({
      sessionId: "session-001",
      code: "while (true) {}",
    });

    expect(result).toMatchObject({
      status: Status.TIMED_OUT,
      error: {
        code: ErrorCode.EXECUTION_TIMEOUT,
      },
    });
  });

  it("isolates independent executions", async () => {
    const first = await engine.execute({
      sessionId: "session-001",
      code: `
        globalThis.secret = 123;
        return globalThis.secret;
      `,
    });

    const second = await engine.execute({
      sessionId: "session-002",
      code: `
        return typeof globalThis.secret;
      `,
    });

    expect(first.id).not.toBe(second.id);
    expect(first.result).toBe(123);
    expect(second.result).toBe("undefined");
  });

  it("does not expose private execution resources", async () => {
    const result = await engine.execute({
      sessionId: "session-001",
      code: "return 42;",
    });

    expect(result).not.toHaveProperty("runtime");
    expect(result).not.toHaveProperty("context");
    expect(result).not.toHaveProperty("code");
  });

  it("rejects invalid execution input", async () => {
    await expect(
      engine.execute({
        sessionId: "",
        code: "return 42;",
      }),
    ).rejects.toThrow("Execution session ID is required");
  });
});
