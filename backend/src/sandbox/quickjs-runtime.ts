import { performance } from "node:perf_hooks";

import {
  getQuickJS,
  type QuickJSRuntime,
  type QuickJSContext,
  type QuickJSHandle,
} from "quickjs-emscripten";

import { installHostToolBinding } from "./host-tool-binding.js";

import {
  DeferredToolQueue,
  type GovernedQueueOptions,
} from "./deferred-tool-queue.js";

import { MockToolRegistry } from "../tools/mock-tool-registry.js";

import { EXECUTION_LIMITS } from "../execution/execution-limits.js";

import type { OwnedRuntime } from "../execution/execution-run.js";

import {
  ExecutionErrorCode,
  type ExecutionError,
  type JsonValue,
  type PendingApproval,
} from "../execution/execution.types.js";

export type SandboxEvaluationResult =
  | {
      ok: true;
      value: JsonValue;
    }
  | {
      ok: false;
      error: ExecutionError;
    }
  | {
      ok: null;
      approval: PendingApproval;
    };

export class QuickJsSandbox implements OwnedRuntime {
  readonly #runtime: QuickJSRuntime;
  readonly #context: QuickJSContext;
  readonly #toolQueue: DeferredToolQueue;

  #promiseHandle: QuickJSHandle | null = null;

  #disposed = false;
  #evaluated = false;

  #deadline = 0;
  #wallDeadline = 0;

  #remainingExecutionMs: number = EXECUTION_LIMITS.activeExecutionMs;

  #interrupted = false;

  private constructor(
    runtime: QuickJSRuntime,
    context: QuickJSContext,
    toolQueue: DeferredToolQueue,
  ) {
    this.#runtime = runtime;
    this.#context = context;
    this.#toolQueue = toolQueue;

    this.#runtime.setInterruptHandler(() => {
      if (this.#toolQueue.resourceLimitExceeded) {
        return true;
      }

      if (
        performance.now() >= this.#deadline ||
        performance.now() >= this.#wallDeadline
      ) {
        this.#interrupted = true;

        return true;
      }

      return false;
    });
  }

  static async create(
    registry = new MockToolRegistry(),

    governance: GovernedQueueOptions | boolean = true,
  ): Promise<QuickJsSandbox> {
    const QuickJS = await getQuickJS();

    const runtime = QuickJS.newRuntime();

    try {
      runtime.setMemoryLimit(EXECUTION_LIMITS.memoryBytes);

      runtime.setMaxStackSize(EXECUTION_LIMITS.stackBytes);

      const context = runtime.newContext();

      const toolQueue = new DeferredToolQueue(
        context,

        registry,

        governance,
      );

      try {
        installHostToolBinding(context, toolQueue);

        return new QuickJsSandbox(runtime, context, toolQueue);
      } catch (error) {
        toolQueue.dispose();
        context.dispose();

        throw error;
      }
    } catch (error) {
      runtime.dispose();

      throw error;
    }
  }

  veto(approvalId: string): boolean {
    this.#assertAlive();

    return this.#toolQueue.veto(approvalId);
  }

  get disposed(): boolean {
    return this.#disposed;
  }

  get pendingApproval(): PendingApproval | null {
    return this.#toolQueue.pendingApproval;
  }

  get remainingWallTimeMs(): number {
    return Math.min(
      this.#toolQueue.remainingWallTimeMs,

      Math.max(
        0,

        this.#wallDeadline - performance.now(),
      ),
    );
  }

  evaluate(code: string): SandboxEvaluationResult {
    this.#assertAlive();

    if (this.#evaluated) {
      throw new Error("Sandbox has already evaluated a script");
    }

    this.#evaluated = true;

    if (
      code.trim().length === 0 ||
      Buffer.byteLength(code, "utf8") > EXECUTION_LIMITS.maxScriptBytes
    ) {
      this.#toolQueue.deactivate();

      return this.#failure(
        ExecutionErrorCode.INVALID_SCRIPT,
        "Script is empty or exceeds the size limit.",
      );
    }

    const now = performance.now();

    this.#deadline = now + EXECUTION_LIMITS.activeExecutionMs;

    this.#wallDeadline = now + EXECUTION_LIMITS.wallTimeMs;

    let retainRuntime = false;

    try {
      const wrappedCode = `
        (async () => {
          "use strict";

          const serialize = JSON.stringify;

          const result = await (async () => {
            ${code}
          })();

          return serialize(
            result === undefined ? null : result
          );
        })()
      `;

      const evaluation = this.#context.evalCode(wrappedCode, "agent-script.js");

      if (evaluation.error) {
        evaluation.error.dispose();

        return this.#scriptFailure();
      }

      this.#promiseHandle = evaluation.value;

      const result = this.#pump();

      retainRuntime = result.ok === null;

      if (retainRuntime) {
        this.#preserveRemainingBudget();
      }

      return result;
    } catch {
      return (
        this.#resourceFailure() ??
        this.#failure(
          ExecutionErrorCode.RUNTIME_ERROR,
          "Sandbox execution failed.",
        )
      );
    } finally {
      if (!retainRuntime) {
        this.#releaseExecution();
      }
    }
  }

  approve(approvalId: string): SandboxEvaluationResult {
    this.#assertAlive();

    const approval = this.#toolQueue.pendingApproval;

    if (!this.#promiseHandle || !approval || approval.id !== approvalId) {
      throw new Error("Invalid or consumed approval");
    }

    let retainRuntime = false;

    this.#deadline = performance.now() + this.#remainingExecutionMs;

    try {
      const failure = this.#resourceFailure();

      if (failure) {
        return failure;
      }

      if (this.#remainingExecutionMs <= 0) {
        return this.#timeoutFailure();
      }

      const approved = this.#toolQueue.approve(approvalId);

      if (!approved) {
        return this.#failure(
          ExecutionErrorCode.RUNTIME_ERROR,
          "Pending approval could not be consumed.",
        );
      }

      const result = this.#pump();

      retainRuntime = result.ok === null;

      if (retainRuntime) {
        this.#preserveRemainingBudget();
      }

      return result;
    } catch {
      return (
        this.#resourceFailure() ??
        this.#failure(
          ExecutionErrorCode.RUNTIME_ERROR,
          "Sandbox continuation failed.",
        )
      );
    } finally {
      if (!retainRuntime) {
        this.#releaseExecution();
      }
    }
  }

  dispose(): void {
    if (this.#disposed) {
      return;
    }

    this.#disposed = true;

    try {
      this.#releaseExecution();
    } finally {
      try {
        this.#toolQueue.dispose();
      } finally {
        try {
          this.#context.dispose();
        } finally {
          this.#runtime.dispose();
        }
      }
    }
  }

  #pump(): SandboxEvaluationResult {
    const promiseHandle = this.#promiseHandle;

    if (!promiseHandle) {
      return this.#failure(
        ExecutionErrorCode.RUNTIME_ERROR,
        "Execution promise is unavailable.",
      );
    }

    while (true) {
      const failure = this.#resourceFailure();

      if (failure) {
        return failure;
      }

      const approval = this.#toolQueue.pendingApproval;

      if (approval) {
        return {
          ok: null,
          approval,
        };
      }

      const state = this.#context.getPromiseState(promiseHandle);

      if (state.type === "fulfilled") {
        try {
          return this.#extractResult(state.value);
        } finally {
          if (state.value !== promiseHandle) {
            state.value.dispose();
          }
        }
      }

      if (state.type === "rejected") {
        state.error.dispose();

        return this.#scriptFailure();
      }

      const jobs = this.#runtime.executePendingJobs(
        EXECUTION_LIMITS.pendingJobsPerBatch,
      );

      if (jobs.error) {
        jobs.error.dispose();

        return this.#scriptFailure();
      }

      const postJobFailure = this.#resourceFailure();

      if (postJobFailure) {
        return postJobFailure;
      }

      if (jobs.value > 0) {
        continue;
      }

      if (this.#toolQueue.pendingCount > 0) {
        this.#toolQueue.processNext();

        continue;
      }

      return this.#failure(
        ExecutionErrorCode.RUNTIME_ERROR,
        "Script is waiting for an unsupported asynchronous operation.",
      );
    }
  }

  #preserveRemainingBudget(): void {
    this.#remainingExecutionMs = Math.max(
      0,
      this.#deadline - performance.now(),
    );
  }

  #resourceFailure(): SandboxEvaluationResult | null {
    this.#toolQueue.checkExpiry();

    const terminalError = this.#toolQueue.terminalError;

    if (terminalError) {
      return {
        ok: false,

        error: terminalError,
      };
    }
    if (this.#toolQueue.resourceLimitExceeded) {
      return this.#failure(
        ExecutionErrorCode.RESOURCE_LIMIT_EXCEEDED,
        "Execution exceeded its tool call limit.",
      );
    }

    const now = performance.now();

    if (
      this.#interrupted ||
      now >= this.#deadline ||
      now >= this.#wallDeadline
    ) {
      return this.#timeoutFailure();
    }

    return null;
  }

  #releaseExecution(): void {
    try {
      this.#toolQueue.deactivate();
    } finally {
      const handle = this.#promiseHandle;

      this.#promiseHandle = null;

      handle?.dispose();
    }
  }

  #extractResult(handle: QuickJSHandle): SandboxEvaluationResult {
    if (this.#context.typeof(handle) !== "string") {
      return this.#failure(
        ExecutionErrorCode.INVALID_RESULT,
        "Script result is not JSON serializable.",
      );
    }

    const serialized = this.#context.getString(handle);

    if (
      Buffer.byteLength(serialized, "utf8") > EXECUTION_LIMITS.maxResultBytes
    ) {
      return this.#failure(
        ExecutionErrorCode.RESOURCE_LIMIT_EXCEEDED,
        "Script result exceeds the size limit.",
      );
    }

    try {
      const value = JSON.parse(serialized) as JsonValue;

      if (!this.#toolQueue.complete()) {
        return (
          this.#resourceFailure() ??
          this.#failure(
            ExecutionErrorCode.RUNTIME_ERROR,

            "Governed execution could not be completed.",
          )
        );
      }

      return {
        ok: true,

        value,
      };
    } catch {
      return this.#failure(
        ExecutionErrorCode.INVALID_RESULT,
        "Script returned invalid JSON.",
      );
    }
  }

  #scriptFailure(): SandboxEvaluationResult {
    return (
      this.#resourceFailure() ??
      this.#failure(
        ExecutionErrorCode.SCRIPT_ERROR,
        "The agent script could not be executed.",
      )
    );
  }

  #timeoutFailure(): SandboxEvaluationResult {
    return this.#failure(
      ExecutionErrorCode.EXECUTION_TIMEOUT,
      "Script execution exceeded its time limit.",
    );
  }

  #failure(
    code: ExecutionError["code"],
    message: string,
  ): SandboxEvaluationResult {
    return {
      ok: false,
      error: {
        code,
        message,
      },
    };
  }

  #assertAlive(): void {
    if (this.#disposed) {
      throw new Error("Sandbox has already been disposed");
    }
  }
}
