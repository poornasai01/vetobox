import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { QuickJsSandbox } from "../../src/sandbox/quickjs-runtime.js";

import { MockToolRegistry } from "../../src/tools/mock-tool-registry.js";

import { ExecutionErrorCode as ErrorCode } from "../../src/execution/execution.types.js";

describe("Sandbox host tool binding", () => {
  let sandbox: QuickJsSandbox;
  let registry: MockToolRegistry;

  beforeEach(async () => {
    registry = new MockToolRegistry();

    sandbox = await QuickJsSandbox.create(registry);
  });

  afterEach(() => {
    sandbox.dispose();
  });

  it("exposes the controlled tool interface", () => {
    expect(
      sandbox.evaluate(`
        return typeof tools.call;
      `),
    ).toEqual({
      ok: true,
      value: "function",
    });
  });

  it("executes a registered read tool", () => {
    expect(
      sandbox.evaluate(`
        return await tools.call(
          "billing.get_invoice",
          { invoiceId: "INV-001" }
        );
      `),
    ).toMatchObject({
      ok: true,
      value: {
        invoiceId: "INV-001",
        amount: 4500,
        duplicate: true,
      },
    });
  });

  it("executes a simulated mutation tool after approval", () => {
    const suspended = sandbox.evaluate(`
      return await tools.call(
        "billing.refund_invoice",
        {
          invoiceId: "INV-001",
          amount: 4500,
          reason: "Duplicate payment"
        }
      );
    `);

    expect(suspended.ok).toBeNull();

    if (suspended.ok !== null) {
      throw new Error("Expected suspended execution");
    }

    expect(sandbox.approve(suspended.approval.id)).toMatchObject({
      ok: true,
      value: {
        amount: 4500,
        status: "refunded",
        simulated: true,
      },
    });
  });

  it("supports sequential read and approved mutation calls", () => {
    const suspended = sandbox.evaluate(`
      const invoice = await tools.call(
        "billing.get_invoice",
        { invoiceId: "INV-001" }
      );

      const refund = await tools.call(
        "billing.refund_invoice",
        {
          invoiceId: invoice.invoiceId,
          amount: invoice.amount,
          reason: "Duplicate payment"
        }
      );

      return {
        amount: refund.amount,
        status: refund.status
      };
    `);

    expect(suspended.ok).toBeNull();

    if (suspended.ok !== null) {
      throw new Error("Expected suspended execution");
    }

    expect(sandbox.approve(suspended.approval.id)).toEqual({
      ok: true,
      value: {
        amount: 4500,
        status: "refunded",
      },
    });
  });

  it("rejects unregistered host operations", () => {
    expect(
      sandbox.evaluate(`
        return await tools.call(
          "system.execute",
          { command: "example" }
        );
      `),
    ).toMatchObject({
      ok: false,
      error: {
        code: ErrorCode.POLICY_DENIED,
      },
    });
  });

  it("rejects malformed tool inputs", () => {
    expect(
      sandbox.evaluate(`
        return await tools.call(
          "billing.get_invoice",
          { invoiceId: 123 }
        );
      `),
    ).toMatchObject({
      ok: false,
      error: {
        code: ErrorCode.POLICY_DENIED,
      },
    });
  });

  it("does not expose the raw host dispatch function", () => {
    expect(
      sandbox.evaluate(`
        return typeof globalThis.__vetoboxDispatch;
      `),
    ).toEqual({
      ok: true,
      value: "undefined",
    });
  });

  it("prevents replacement of the tool interface", () => {
    expect(
      sandbox.evaluate(`
        globalThis.tools = {};
        return true;
      `),
    ).toMatchObject({
      ok: false,
      error: {
        code: ErrorCode.SCRIPT_ERROR,
      },
    });
  });

  it("prevents replacement of the call function", () => {
    expect(
      sandbox.evaluate(`
        tools.call = () => "bypass";
        return true;
      `),
    ).toMatchObject({
      ok: false,
      error: {
        code: ErrorCode.SCRIPT_ERROR,
      },
    });
  });

  it("rejects oversized arguments before dispatch", () => {
    const invoke = vi.spyOn(registry, "invoke");

    expect(
      sandbox.evaluate(`
        return await tools.call(
          "billing.get_invoice",
          { invoiceId: "x".repeat(20000) }
        );
      `),
    ).toMatchObject({
      ok: false,
    });

    expect(invoke).not.toHaveBeenCalled();
  });

  it("enforces the preliminary tool call limit", () => {
    const invoke = vi.spyOn(registry, "invoke");

    expect(
      sandbox.evaluate(`
        for (let i = 0; i < 33; i++) {
          await tools.call(
            "billing.get_invoice",
            { invoiceId: "INV-001" }
          );
        }

        return true;
      `),
    ).toMatchObject({
      ok: false,
    });

    expect(invoke).toHaveBeenCalledTimes(32);
  });

  it("does not expose internal host error details", () => {
    vi.spyOn(registry, "invoke").mockImplementation(() => {
      throw new Error("Internal confidential host details");
    });

    const result = sandbox.evaluate(`
      try {
        await tools.call(
          "billing.get_invoice",
          { invoiceId: "INV-001" }
        );
      } catch (error) {
        return error.message;
      }
    `);

    expect(result).toMatchObject({
      ok: false,
      error: {
        code: ErrorCode.TOOL_ERROR,
      },
    });

    expect(JSON.stringify(result)).not.toContain(
      "Internal confidential host details",
    );
  });

  it("does not introduce host environment capabilities", () => {
    expect(
      sandbox.evaluate(`
        return {
          process: typeof process,
          require: typeof require,
          fetch: typeof fetch,
          Buffer: typeof Buffer
        };
      `),
    ).toEqual({
      ok: true,
      value: {
        process: "undefined",
        require: "undefined",
        fetch: "undefined",
        Buffer: "undefined",
      },
    });
  });

  it("preserves local variables across deferred tool calls and approval", () => {
    const suspended = sandbox.evaluate(`
      const localValue = 123;

      const invoice = await tools.call(
        "billing.get_invoice",
        { invoiceId: "INV-001" }
      );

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
    `);

    expect(suspended.ok).toBeNull();

    if (suspended.ok !== null) {
      throw new Error("Expected suspended execution");
    }

    expect(sandbox.approve(suspended.approval.id)).toEqual({
      ok: true,
      value: {
        localValue: 123,
        refunded: 4500,
      },
    });
  });

  it("supports parallel deferred read requests", () => {
    const invoke = vi.spyOn(registry, "invoke");

    expect(
      sandbox.evaluate(`
        const results = await Promise.all([
          tools.call(
            "billing.get_invoice",
            { invoiceId: "INV-001" }
          ),
          tools.call(
            "billing.get_invoice",
            { invoiceId: "INV-001" }
          )
        ]);

        return results.map(
          invoice => invoice.amount
        );
      `),
    ).toEqual({
      ok: true,
      value: [4500, 4500],
    });

    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("discards an unawaited mutation after completion", () => {
    const invoke = vi.spyOn(registry, "invoke");

    expect(
      sandbox.evaluate(`
        tools.call(
          "billing.refund_invoice",
          {
            invoiceId: "INV-001",
            amount: 4500,
            reason: "Detached mutation"
          }
        );

        return 42;
      `),
    ).toEqual({
      ok: true,
      value: 42,
    });

    expect(invoke).not.toHaveBeenCalled();
  });

  it("discards a queued mutation after script failure", () => {
    const invoke = vi.spyOn(registry, "invoke");

    expect(
      sandbox.evaluate(`
        tools.call(
          "billing.refund_invoice",
          {
            invoiceId: "INV-001",
            amount: 4500,
            reason: "Detached mutation"
          }
        );

        throw new Error("Script failed");
      `),
    ).toMatchObject({
      ok: false,
      error: {
        code: ErrorCode.SCRIPT_ERROR,
      },
    });

    expect(invoke).not.toHaveBeenCalled();
  });

  it("discards a queued mutation when execution times out", () => {
    const invoke = vi.spyOn(registry, "invoke");

    expect(
      sandbox.evaluate(`
        tools.call(
          "billing.refund_invoice",
          {
            invoiceId: "INV-001",
            amount: 4500,
            reason: "Detached mutation"
          }
        );

        while (true) {}
      `),
    ).toMatchObject({
      ok: false,
      error: {
        code: ErrorCode.EXECUTION_TIMEOUT,
      },
    });

    expect(invoke).not.toHaveBeenCalled();
  });
});
