import { randomUUID } from "node:crypto";

import type {
  QuickJSContext,
  QuickJSDeferredPromise,
  QuickJSHandle,
} from "quickjs-emscripten";

import type { MockToolRegistry } from "../tools/mock-tool-registry.js";

import type { PendingApproval } from "../execution/execution.types.js";

interface PendingToolCall {
  readonly name: string;
  readonly input: unknown;
  readonly deferred: QuickJSDeferredPromise;
}

export class DeferredToolQueue {
  readonly #context: QuickJSContext;
  readonly #registry: MockToolRegistry;
  readonly #requireApproval: boolean;

  readonly #pending: PendingToolCall[] = [];

  #approval: PendingApproval | null = null;
  #disposed = false;
  #active = true;
  #resourceLimitExceeded = false;

  constructor(
    context: QuickJSContext,
    registry: MockToolRegistry,
    requireApproval = true,
  ) {
    this.#context = context;
    this.#registry = registry;
    this.#requireApproval = requireApproval;
  }

  get pendingCount(): number {
    return this.#pending.length;
  }

  get resourceLimitExceeded(): boolean {
    return this.#resourceLimitExceeded;
  }

  exceedResourceLimit(): void {
    this.#resourceLimitExceeded = true;
    this.#active = false;
  }

  get pendingApproval(): PendingApproval | null {
    return this.#approval ? structuredClone(this.#approval) : null;
  }

  enqueue(name: string, input: unknown): QuickJSHandle {
    if (this.#disposed || !this.#active) {
      throw new Error("Tool queue is not active");
    }

    const canonicalInput = structuredClone(input);

    const deferred = this.#context.newPromise();

    try {
      const handle = deferred.handle.dup();

      this.#pending.push({
        name,
        input: canonicalInput,
        deferred,
      });

      return handle;
    } catch (error) {
      deferred.dispose();
      throw error;
    }
  }

  processNext(): boolean {
    if (this.#disposed || !this.#active || this.#approval) {
      return false;
    }

    const call = this.#pending[0];

    if (!call) {
      return false;
    }

    const tool = this.#registry.get(call.name);

    if (!tool || !tool.enabled) {
      this.#pending.shift();

      this.#settle(
        call,
        JSON.stringify({
          ok: false,
          error: "Tool invocation failed",
        }),
      );

      return true;
    }

    if (this.#requireApproval && tool.classification === "mutation") {
      let canonicalArguments;

      try {
        canonicalArguments = this.#registry.validateMutation(
          call.name,
          call.input,
        );
      } catch {
        this.#pending.shift();

        this.#settle(
          call,
          JSON.stringify({
            ok: false,
            error: "Tool invocation failed",
          }),
        );

        return true;
      }

      this.#approval = {
        id: randomUUID(),
        toolName: call.name,
        arguments: canonicalArguments,
        requestedAt: new Date().toISOString(),
      };

      // Keep the queued call and its promise alive.
      // The mutation handler must not execute.
      return false;
    }

    this.#pending.shift();

    let response: string;

    try {
      const result = this.#registry.invoke(call.name, call.input);

      response = JSON.stringify({
        ok: true,
        result,
      });
    } catch {
      response = JSON.stringify({
        ok: false,
        error: "Tool invocation failed",
      });
    }

    this.#settle(call, response);

    return true;
  }

  approve(approvalId: string): boolean {
    if (
      this.#disposed ||
      !this.#active ||
      !this.#approval ||
      this.#approval.id !== approvalId
    ) {
      return false;
    }

    const approval = this.#approval;
    const call = this.#pending[0];

    if (!call || call.name !== approval.toolName) {
      throw new Error("Pending approval does not match queued call");
    }

    // Consume approval before invoking the handler.
    this.#approval = null;
    this.#pending.shift();

    let response: string;

    try {
      const result = this.#registry.invoke(
        approval.toolName,
        approval.arguments,
      );

      response = JSON.stringify({
        ok: true,
        result,
      });
    } catch {
      response = JSON.stringify({
        ok: false,
        error: "Tool invocation failed",
      });
    }

    this.#settle(call, response);

    return true;
  }

  deactivate(): void {
    this.#active = false;
    this.#approval = null;

    while (this.#pending.length > 0) {
      const call = this.#pending.shift();

      call?.deferred.dispose();
    }
  }

  dispose(): void {
    if (this.#disposed) {
      return;
    }

    this.#disposed = true;
    this.deactivate();
  }

  #settle(call: PendingToolCall, response: string): void {
    try {
      const value = this.#context.newString(response);

      try {
        call.deferred.resolve(value);
      } finally {
        value.dispose();
      }
    } finally {
      call.deferred.dispose();
    }
  }
}
