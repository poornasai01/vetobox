import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { QuickJsSandbox } from "../../src/sandbox/quickjs-runtime.js";

import { ExecutionErrorCode as ErrorCode } from "../../src/execution/execution.types.js";

describe("QuickJsSandbox", () => {
  let sandbox: QuickJsSandbox;

  beforeEach(async () => {
    sandbox = await QuickJsSandbox.create();
  });

  afterEach(() => {
    sandbox.dispose();
  });

  it("initializes a live sandbox", () => {
    expect(sandbox.disposed).toBe(false);
  });

  it("executes a script and returns a number", () => {
    expect(sandbox.evaluate("return 21 * 2;")).toEqual({
      ok: true,
      value: 42,
    });
  });

  it("returns a structured JSON object", () => {
    expect(
      sandbox.evaluate(`
        return {
          invoice: "INV-001",
          amount: 4500,
          duplicate: true
        };
      `),
    ).toEqual({
      ok: true,
      value: {
        invoice: "INV-001",
        amount: 4500,
        duplicate: true,
      },
    });
  });

  it("returns JSON arrays", () => {
    expect(sandbox.evaluate("return [1, 2, 3];")).toEqual({
      ok: true,
      value: [1, 2, 3],
    });
  });

  it("supports asynchronous JavaScript", () => {
    expect(
      sandbox.evaluate(`
        const value = await Promise.resolve(42);
        return value + 1;
      `),
    ).toEqual({
      ok: true,
      value: 43,
    });
  });

  it("supports multiple asynchronous operations", () => {
    expect(
      sandbox.evaluate(`
        const a = await Promise.resolve(10);
        const b = await Promise.resolve(20);
        return a + b;
      `),
    ).toEqual({
      ok: true,
      value: 30,
    });
  });

  it("normalizes undefined results to null", () => {
    expect(sandbox.evaluate("return;")).toEqual({
      ok: true,
      value: null,
    });
  });

  it("rejects empty scripts", () => {
    expect(sandbox.evaluate("   ")).toMatchObject({
      ok: false,
      error: {
        code: ErrorCode.INVALID_SCRIPT,
      },
    });
  });

  it("returns structured syntax errors", () => {
    expect(sandbox.evaluate("const = ;")).toMatchObject({
      ok: false,
      error: {
        code: ErrorCode.SCRIPT_ERROR,
      },
    });
  });

  it("returns structured script exceptions", () => {
    expect(
      sandbox.evaluate(`
        throw new Error("private error details");
      `),
    ).toEqual({
      ok: false,
      error: {
        code: ErrorCode.SCRIPT_ERROR,
        message: "The agent script could not be executed.",
      },
    });
  });

  it("handles rejected guest promises", () => {
    expect(
      sandbox.evaluate(`
        await Promise.reject(new Error("failed"));
      `),
    ).toMatchObject({
      ok: false,
      error: {
        code: ErrorCode.SCRIPT_ERROR,
      },
    });
  });

  it("does not expose host capabilities", () => {
    expect(
      sandbox.evaluate(`
        return {
          process: typeof process,
          require: typeof require,
          fetch: typeof fetch,
          Buffer: typeof Buffer,
          window: typeof window
        };
      `),
    ).toEqual({
      ok: true,
      value: {
        process: "undefined",
        require: "undefined",
        fetch: "undefined",
        Buffer: "undefined",
        window: "undefined",
      },
    });
  });

  it("isolates state between separate runtimes", async () => {
    sandbox.evaluate(`
      globalThis.privateValue = 4500;
      return true;
    `);

    const another = await QuickJsSandbox.create();

    try {
      expect(
        another.evaluate(`
          return typeof globalThis.privateValue;
        `),
      ).toEqual({
        ok: true,
        value: "undefined",
      });
    } finally {
      another.dispose();
    }
  });

  it("rejects scripts exceeding the input limit", () => {
    expect(sandbox.evaluate(" ".repeat(65537) + "return 1;")).toMatchObject({
      ok: false,
      error: {
        code: ErrorCode.INVALID_SCRIPT,
      },
    });
  });

  it("rejects oversized serialized results", () => {
    expect(
      sandbox.evaluate(`
        return "x".repeat(300000);
      `),
    ).toMatchObject({
      ok: false,
      error: {
        code: ErrorCode.RESOURCE_LIMIT_EXCEEDED,
      },
    });
  });

  it("rejects circular result structures", () => {
    expect(
      sandbox.evaluate(`
        const result = {};
        result.self = result;
        return result;
      `),
    ).toMatchObject({
      ok: false,
      error: {
        code: ErrorCode.SCRIPT_ERROR,
      },
    });
  });

  it("rejects non-serializable top-level results", () => {
    expect(
      sandbox.evaluate(`
        return function () {};
      `),
    ).toMatchObject({
      ok: false,
      error: {
        code: ErrorCode.INVALID_RESULT,
      },
    });
  });

  it("rejects unsupported unresolved promises", () => {
    expect(
      sandbox.evaluate(`
        await new Promise(() => {});
        return 42;
      `),
    ).toMatchObject({
      ok: false,
      error: {
        code: ErrorCode.RUNTIME_ERROR,
      },
    });
  });

  it("interrupts an infinite execution loop", () => {
    expect(sandbox.evaluate("while (true) {}")).toMatchObject({
      ok: false,
      error: {
        code: ErrorCode.EXECUTION_TIMEOUT,
      },
    });
  });

  it("prevents repeated script evaluation", () => {
    sandbox.evaluate("return 42;");

    expect(() => sandbox.evaluate("return 43;")).toThrow(
      "Sandbox has already evaluated a script",
    );
  });

  it("supports idempotent disposal", () => {
    sandbox.dispose();
    sandbox.dispose();

    expect(sandbox.disposed).toBe(true);
  });

  it("rejects execution after disposal", () => {
    sandbox.dispose();

    expect(() => sandbox.evaluate("return 42;")).toThrow(
      "Sandbox has already been disposed",
    );
  });
});
