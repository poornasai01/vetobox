import {
  getQuickJS,
  type QuickJSContext,
  type QuickJSRuntime,
} from "quickjs-emscripten";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DeferredToolQueue } from "../../src/sandbox/deferred-tool-queue.js";

import { MockToolRegistry } from "../../src/tools/mock-tool-registry.js";

describe("DeferredToolQueue", () => {
  let runtime: QuickJSRuntime;
  let context: QuickJSContext;
  let registry: MockToolRegistry;
  let queue: DeferredToolQueue;

  beforeEach(async () => {
    const QuickJS = await getQuickJS();

    runtime = QuickJS.newRuntime();
    context = runtime.newContext();

    registry = new MockToolRegistry();

    queue = new DeferredToolQueue(context, registry, false);
  });

  afterEach(() => {
    queue.dispose();
    context.dispose();
    runtime.dispose();
  });

  it("creates an unresolved guest promise", () => {
    const handle = queue.enqueue("billing.get_invoice", {
      invoiceId: "INV-001",
    });

    try {
      const state = context.getPromiseState(handle);

      expect(state.type).toBe("pending");
      expect(queue.pendingCount).toBe(1);
    } finally {
      handle.dispose();
    }
  });

  it("does not invoke a tool during enqueue", () => {
    const invoke = vi.spyOn(registry, "invoke");

    const handle = queue.enqueue("billing.get_invoice", {
      invoiceId: "INV-001",
    });

    handle.dispose();

    expect(invoke).not.toHaveBeenCalled();
  });

  it("invokes and resolves a queued tool call", () => {
    const handle = queue.enqueue("billing.get_invoice", {
      invoiceId: "INV-001",
    });

    try {
      expect(queue.processNext()).toBe(true);

      const state = context.getPromiseState(handle);

      expect(state.type).toBe("fulfilled");

      if (state.type !== "fulfilled") {
        throw new Error("Expected fulfilled promise");
      }

      try {
        expect(JSON.parse(context.getString(state.value))).toMatchObject({
          ok: true,
          result: {
            amount: 4500,
            invoiceId: "INV-001",
          },
        });
      } finally {
        state.value.dispose();
      }

      expect(queue.pendingCount).toBe(0);
    } finally {
      handle.dispose();
    }
  });

  it("processes each queued request only once", () => {
    const invoke = vi.spyOn(registry, "invoke");

    const handle = queue.enqueue("billing.get_invoice", {
      invoiceId: "INV-001",
    });

    handle.dispose();

    expect(queue.processNext()).toBe(true);
    expect(queue.processNext()).toBe(false);

    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("preserves canonical input after enqueue", () => {
    const invoke = vi.spyOn(registry, "invoke");

    const input = {
      invoiceId: "INV-001",
    };

    const handle = queue.enqueue("billing.get_invoice", input);

    handle.dispose();

    input.invoiceId = "INV-999";

    queue.processNext();

    expect(invoke).toHaveBeenCalledWith("billing.get_invoice", {
      invoiceId: "INV-001",
    });
  });

  it("processes requests in FIFO order while enforcing approval", () => {
    const invoke = vi.spyOn(registry, "invoke");

    const first = queue.enqueue("billing.get_invoice", {
      invoiceId: "INV-001",
    });

    const second = queue.enqueue("billing.refund_invoice", {
      invoiceId: "INV-001",
      amount: 4500,
      reason: "Duplicate payment",
    });

    first.dispose();
    second.dispose();

    expect(queue.processNext()).toBe(true);

    expect(queue.processNext()).toBe(false);

    expect(invoke).toHaveBeenCalledTimes(1);

    expect(invoke.mock.calls[0]?.[0]).toBe("billing.get_invoice");

    const approval = queue.pendingApproval;

    expect(approval?.toolName).toBe("billing.refund_invoice");

    expect(queue.processNext()).toBe(false);

    expect(invoke).toHaveBeenCalledTimes(1);

    expect(queue.approve(approval!.id)).toBe(true);

    expect(invoke).toHaveBeenCalledTimes(2);

    expect(invoke.mock.calls[1]?.[0]).toBe("billing.refund_invoice");

    expect(queue.pendingCount).toBe(0);
  });

  it("terminates tool dispatch without exposing internal details", () => {
    const invoke = vi.spyOn(registry, "invoke").mockImplementation(() => {
      throw new Error("Confidential host failure");
    });

    const handle = queue.enqueue("billing.get_invoice", {
      invoiceId: "INV-001",
    });

    try {
      expect(queue.processNext()).toBe(true);

      expect(queue.terminalError).toMatchObject({
        code: "TOOL_ERROR",
      });

      expect(JSON.stringify(queue.terminalError)).not.toContain(
        "Confidential host failure",
      );

      expect(queue.pendingCount).toBe(0);

      expect(queue.processNext()).toBe(false);

      expect(invoke).toHaveBeenCalledTimes(1);

      expect(() =>
        queue.enqueue("billing.get_invoice", {
          invoiceId: "INV-001",
        }),
      ).toThrow("Tool queue is not active");
    } finally {
      handle.dispose();
    }
  });

  it("blocks queued calls after deactivation", () => {
    const invoke = vi.spyOn(registry, "invoke");

    const handle = queue.enqueue("billing.refund_invoice", {
      invoiceId: "INV-001",
      amount: 4500,
      reason: "Duplicate payment",
    });

    handle.dispose();

    queue.deactivate();

    expect(queue.pendingCount).toBe(0);
    expect(queue.processNext()).toBe(false);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("rejects new requests after deactivation", () => {
    queue.deactivate();

    expect(() =>
      queue.enqueue("billing.get_invoice", { invoiceId: "INV-001" }),
    ).toThrow("Tool queue is not active");
  });

  it("disposes outstanding deferred promises", () => {
    const first = queue.enqueue("billing.get_invoice", {
      invoiceId: "INV-001",
    });

    const second = queue.enqueue("billing.get_invoice", {
      invoiceId: "INV-001",
    });

    first.dispose();
    second.dispose();

    queue.dispose();

    expect(queue.pendingCount).toBe(0);
  });

  it("supports idempotent disposal", () => {
    queue.dispose();
    queue.dispose();

    expect(queue.processNext()).toBe(false);

    expect(() =>
      queue.enqueue("billing.get_invoice", { invoiceId: "INV-001" }),
    ).toThrow("Tool queue is not active");
  });
});
