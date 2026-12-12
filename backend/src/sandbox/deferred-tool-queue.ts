import { randomUUID } from "node:crypto";

import type {
  QuickJSContext,
  QuickJSDeferredPromise,
  QuickJSHandle,
} from "quickjs-emscripten";

import type { MockToolRegistry } from "../tools/mock-tool-registry.js";

import {
  ExecutionErrorCode,
  type ExecutionError,
  type PendingApproval,
  type JsonValue,
} from "../execution/execution.types.js";

import { GovernedToolDispatcher } from "../governance/governed-tool-dispatcher.js";

import {
  DispatcherLifecycle,
  DispatchStatus,
  type DispatchResult,
} from "../governance/dispatch.types.js";

import {
  ApprovalDecision,
  type ApprovalIdentity,
  type BoundApproval,
} from "../governance/approval.types.js";

interface PendingToolCall {
  readonly name: string;

  readonly input: unknown;

  readonly deferred: QuickJSDeferredPromise;
}

export interface GovernedQueueOptions {
  readonly identity: ApprovalIdentity;

  readonly allowedToolIds: ReadonlySet<string>;
}

export class DeferredToolQueue {
  readonly #context: QuickJSContext;

  readonly #dispatcher: GovernedToolDispatcher;

  readonly #identity: ApprovalIdentity;

  readonly #pending: PendingToolCall[] = [];

  #approval: PendingApproval | null = null;

  #terminalError: ExecutionError | null = null;

  #disposed = false;

  #active = true;

  #resourceLimitExceeded = false;

  constructor(
    context: QuickJSContext,

    registry: MockToolRegistry,

    options: GovernedQueueOptions | boolean = true,
  ) {
    this.#context = context;

    // Preserve the old constructor signature for
    // existing callers without preserving its
    // ability to bypass governance.
    const configuration =
      typeof options === "boolean"
        ? {
            identity: {
              sessionId: "internal-sandbox",

              runId: randomUUID(),
            },

            allowedToolIds: new Set(registry.list().map((tool) => tool.id)),
          }
        : options;

    this.#identity = {
      ...configuration.identity,
    };

    this.#dispatcher = new GovernedToolDispatcher({
      ...this.#identity,

      registry,

      allowedToolIds: configuration.allowedToolIds,
    });
  }

  get pendingCount(): number {
    return this.#pending.length;
  }

  get resourceLimitExceeded(): boolean {
    return this.#resourceLimitExceeded;
  }

  get terminalError(): ExecutionError | null {
    return this.#terminalError ? { ...this.#terminalError } : null;
  }

  get pendingApproval(): PendingApproval | null {
    return this.#approval ? structuredClone(this.#approval) : null;
  }

  get remainingWallTimeMs(): number {
    return this.#dispatcher.remainingWallTimeMs;
  }

  exceedResourceLimit(): void {
    this.#resourceLimitExceeded = true;

    this.#active = false;
  }

  rejectInvalidHostRequest(): void {
    if (!this.#terminalError) {
      this.#terminalError = {
        code: ExecutionErrorCode.POLICY_DENIED,

        message: "Invalid tool request rejected by the host.",
      };
    }

    this.#active = false;
  }

  enqueue(
    name: string,

    input: unknown,
  ): QuickJSHandle {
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

    const result = this.#dispatcher.dispatch({
      toolId: call.name,

      arguments: call.input,
    });

    return this.#applyDispatchResult(result);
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

    const result = this.#dispatcher.resolveApproval({
      ...this.#identity,

      approvalId,

      decision: ApprovalDecision.APPROVE,
    });

    if (result.status === DispatchStatus.INVALID_DECISION) {
      return false;
    }

    this.#approval = null;

    this.#applyDispatchResult(result);

    return true;
  }

  veto(approvalId: string): boolean {
    if (
      this.#disposed ||
      !this.#active ||
      !this.#approval ||
      this.#approval.id !== approvalId
    ) {
      return false;
    }

    const result = this.#dispatcher.resolveApproval({
      ...this.#identity,

      approvalId,

      decision: ApprovalDecision.VETO,
    });

    if (result.status === DispatchStatus.INVALID_DECISION) {
      return false;
    }

    this.#approval = null;

    this.#applyDispatchResult(result);

    return result.status === DispatchStatus.VETOED;
  }

  checkExpiry(): void {
    if (!this.#active) {
      return;
    }

    this.#dispatcher.checkExpiry();

    const lifecycle = this.#dispatcher.lifecycleSnapshot();

    if (lifecycle.state === DispatcherLifecycle.EXPIRED) {
      this.#terminate(
        ExecutionErrorCode.APPROVAL_EXPIRED,

        "Human approval window expired.",
      );
    } else if (lifecycle.state === DispatcherLifecycle.TIMED_OUT) {
      this.#terminate(
        ExecutionErrorCode.EXECUTION_TIMEOUT,

        "Execution exceeded its overall time limit.",
      );
    }
  }

  complete(): boolean {
    return this.#dispatcher.complete(this.#identity);
  }

  deactivate(): void {
    this.#active = false;

    this.#approval = null;

    this.#dispatcher.cancel(this.#identity);

    this.#clearPending();
  }

  dispose(): void {
    if (this.#disposed) {
      return;
    }

    this.#disposed = true;

    this.deactivate();
  }

  #applyDispatchResult(result: DispatchResult): boolean {
    switch (result.status) {
      case DispatchStatus.AWAITING_APPROVAL:
        this.#approval = this.#toPendingApproval(result.approval);

        return false;

      case DispatchStatus.COMPLETED: {
        const call = this.#pending.shift();

        if (!call) {
          this.#terminate(
            ExecutionErrorCode.INTERNAL_ERROR,

            "Tool dispatch queue is inconsistent.",
          );

          return true;
        }

        this.#settle(
          call,

          JSON.stringify({
            ok: true,

            result: result.result,
          }),
        );

        return true;
      }

      case DispatchStatus.DENIED:
        this.#terminate(
          ExecutionErrorCode.POLICY_DENIED,

          result.reason,
        );

        return true;

      case DispatchStatus.VETOED:
        this.#terminate(
          ExecutionErrorCode.HUMAN_VETO,

          "Human operator vetoed the action.",
        );

        return true;

      case DispatchStatus.EXPIRED:
        this.#terminate(
          ExecutionErrorCode.APPROVAL_EXPIRED,

          "Human approval window expired.",
        );

        return true;

      case DispatchStatus.CANCELLED:
        this.#terminate(
          ExecutionErrorCode.EXECUTION_CANCELLED,

          "Execution was cancelled.",
        );

        return true;

      case DispatchStatus.FAILED: {
        const lifecycle = this.#dispatcher.lifecycleSnapshot();

        this.#terminate(
          lifecycle.state === DispatcherLifecycle.TIMED_OUT
            ? ExecutionErrorCode.EXECUTION_TIMEOUT
            : ExecutionErrorCode.TOOL_ERROR,

          result.reason,
        );

        return true;
      }

      case DispatchStatus.BLOCKED:
      case DispatchStatus.INVALID_DECISION:
        this.#terminate(
          ExecutionErrorCode.INTERNAL_ERROR,

          "Governed tool dispatch was blocked.",
        );

        return true;
    }
  }

  #toPendingApproval(approval: BoundApproval): PendingApproval {
    return {
      id: approval.id,

      toolName: approval.toolId,

      arguments: JSON.parse(JSON.stringify(approval.arguments)) as JsonValue,

      requestedAt: approval.requestedAt,

      sessionId: approval.sessionId,

      runId: approval.runId,

      expiresAt: approval.expiresAt,

      policyId: approval.policyId,

      reason: approval.reason,

      impact: structuredClone(approval.impact),
    };
  }

  #terminate(
    code: ExecutionError["code"],

    message: string,
  ): void {
    if (!this.#terminalError) {
      this.#terminalError = {
        code,

        message,
      };
    }

    this.deactivate();
  }

  #clearPending(): void {
    while (this.#pending.length > 0) {
      const call = this.#pending.shift();

      call?.deferred.dispose();
    }
  }

  #settle(
    call: PendingToolCall,

    response: string,
  ): void {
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
