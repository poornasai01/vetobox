import { performance } from "node:perf_hooks";

import { ExecutionRun } from "./execution-run.js";

import { EXECUTION_LIMITS } from "./execution-limits.js";

import {
  ExecutionErrorCode,
  ExecutionStatus,
  type ExecutionInput,
  type ExecutionSnapshot,
  type ExecutionOutcome,
  type PendingApproval,
} from "./execution.types.js";

import {
  QuickJsSandbox,
  type SandboxEvaluationResult,
} from "../sandbox/quickjs-runtime.js";

import { MockToolRegistry } from "../tools/mock-tool-registry.js";

interface SuspendedExecution {
  readonly run: ExecutionRun;
  readonly sandbox: QuickJsSandbox;
  readonly expiresAt: number;
  readonly timer: ReturnType<typeof setTimeout>;
}

type FailedOutcome = Exclude<ExecutionOutcome, { status: "COMPLETED" }>;

export class ExecutionEngine {
  readonly #suspended = new Map<string, SuspendedExecution>();

  readonly #registryFactory: () => MockToolRegistry;

  #activeCount = 0;
  #disposed = false;

  constructor(
    registryFactory: () => MockToolRegistry = () => new MockToolRegistry(),
  ) {
    this.#registryFactory = registryFactory;
  }

  get suspendedCount(): number {
    return this.#suspended.size;
  }

  get activeCount(): number {
    return this.#activeCount;
  }

  async execute(input: ExecutionInput): Promise<ExecutionSnapshot> {
    const run = new ExecutionRun(input);

    if (this.#disposed) {
      run.finish({
        status: ExecutionStatus.CANCELLED,
        error: {
          code: ExecutionErrorCode.EXECUTION_CANCELLED,
          message: "Execution engine is disposed.",
        },
      });

      return run.snapshot();
    }

    if (this.#activeCount >= EXECUTION_LIMITS.maxConcurrentExecutions) {
      run.finish({
        status: ExecutionStatus.FAILED,
        error: {
          code: ExecutionErrorCode.RESOURCE_LIMIT_EXCEEDED,
          message: "Concurrent execution capacity exceeded.",
        },
      });

      return run.snapshot();
    }

    // Reserve capacity before asynchronous VM creation.
    this.#activeCount += 1;

    try {
      const registry = this.#registryFactory();

      const sandbox = await QuickJsSandbox.create(
        registry,

        {
          identity: {
            sessionId: run.sessionId,

            runId: run.id,
          },

          allowedToolIds: new Set(registry.list().map((tool) => tool.id)),
        },
      );

      run.attachRuntime(sandbox);

      if (this.#disposed) {
        run.finish({
          status: ExecutionStatus.CANCELLED,
          error: {
            code: ExecutionErrorCode.EXECUTION_CANCELLED,
            message: "Execution engine is disposed.",
          },
        });

        return run.snapshot();
      }

      run.start();

      const evaluation = sandbox.evaluate(run.code);

      return this.#applyEvaluation(run, sandbox, evaluation);
    } catch {
      if (!run.terminal) {
        run.finish({
          status: ExecutionStatus.FAILED,
          error: {
            code: ExecutionErrorCode.RUNTIME_ERROR,
            message: "Execution runtime could not complete the script.",
          },
        });
      }

      return run.snapshot();
    } finally {
      if (run.terminal) {
        this.#releaseRun(run);
      }
    }
  }

  getSuspended(runId: string, sessionId: string): ExecutionSnapshot | null {
    const entry = this.#getOwnedEntry(runId, sessionId);

    if (!entry) {
      return null;
    }

    if (this.#hasExpired(entry)) {
      this.#expire(entry);

      return null;
    }

    const approval = entry.sandbox.pendingApproval;

    if (!approval) {
      return null;
    }

    return this.#approvalSnapshot(entry.run, approval);
  }

  approve(
    runId: string,
    sessionId: string,
    approvalId: string,
  ): ExecutionSnapshot | null {
    const entry = this.#getOwnedEntry(runId, sessionId);

    if (!entry) {
      return null;
    }

    const approval = entry.sandbox.pendingApproval;

    if (!approval || approval.id !== approvalId) {
      return null;
    }

    if (this.#hasExpired(entry)) {
      return this.#expire(entry);
    }

    this.#detach(entry);

    const { run, sandbox } = entry;

    try {
      run.resume();

      const evaluation = sandbox.approve(approvalId);

      return this.#applyEvaluation(run, sandbox, evaluation);
    } catch {
      if (!run.terminal) {
        run.finish({
          status: ExecutionStatus.FAILED,
          error: {
            code: ExecutionErrorCode.RUNTIME_ERROR,
            message: "Execution could not resume after approval.",
          },
        });
      }

      return run.snapshot();
    } finally {
      if (run.terminal) {
        this.#releaseRun(run);
      }
    }
  }

  veto(
    runId: string,
    sessionId: string,
    approvalId: string,
  ): ExecutionSnapshot | null {
    const entry = this.#getOwnedEntry(runId, sessionId);

    if (!entry) {
      return null;
    }

    const approval = entry.sandbox.pendingApproval;

    if (!approval || approval.id !== approvalId) {
      return null;
    }

    if (this.#hasExpired(entry)) {
      return this.#expire(entry);
    }

    if (!entry.sandbox.veto(approvalId)) {
      return this.#terminate(entry, {
        status: ExecutionStatus.FAILED,

        error: {
          code: ExecutionErrorCode.INTERNAL_ERROR,

          message: "Governance could not resolve the veto safely.",
        },
      });
    }

    return this.#terminate(entry, {
      status: ExecutionStatus.VETOED,
      error: {
        code: ExecutionErrorCode.HUMAN_VETO,
        message: "Human operator vetoed the action.",
      },
    });
  }

  cancelSuspended(runId: string, sessionId: string): ExecutionSnapshot | null {
    const entry = this.#getOwnedEntry(runId, sessionId);

    if (!entry) {
      return null;
    }

    return this.#terminate(entry, {
      status: ExecutionStatus.CANCELLED,
      error: {
        code: ExecutionErrorCode.EXECUTION_CANCELLED,
        message: "Execution was cancelled.",
      },
    });
  }

  dispose(): void {
    if (this.#disposed) {
      return;
    }

    this.#disposed = true;

    for (const entry of this.#suspended.values()) {
      this.#terminate(entry, {
        status: ExecutionStatus.CANCELLED,
        error: {
          code: ExecutionErrorCode.EXECUTION_CANCELLED,
          message: "Execution engine is disposed.",
        },
      });
    }
  }

  #applyEvaluation(
    run: ExecutionRun,
    sandbox: QuickJsSandbox,
    evaluation: SandboxEvaluationResult,
  ): ExecutionSnapshot {
    if (evaluation.ok === null) {
      if (this.#disposed) {
        run.finish({
          status: ExecutionStatus.CANCELLED,
          error: {
            code: ExecutionErrorCode.EXECUTION_CANCELLED,
            message: "Execution engine is disposed.",
          },
        });

        return run.snapshot();
      }

      run.suspend();

      return this.#retain(run, sandbox, evaluation.approval);
    }

    if (evaluation.ok) {
      run.finish({
        status: ExecutionStatus.COMPLETED,
        result: evaluation.value,
      });
    } else {
      run.finish({
        status:
          evaluation.error.code === ExecutionErrorCode.POLICY_DENIED
            ? ExecutionStatus.DENIED
            : evaluation.error.code === ExecutionErrorCode.EXECUTION_TIMEOUT ||
                evaluation.error.code === ExecutionErrorCode.APPROVAL_EXPIRED
              ? ExecutionStatus.TIMED_OUT
              : evaluation.error.code === ExecutionErrorCode.HUMAN_VETO
                ? ExecutionStatus.VETOED
                : evaluation.error.code ===
                    ExecutionErrorCode.EXECUTION_CANCELLED
                  ? ExecutionStatus.CANCELLED
                  : ExecutionStatus.FAILED,

        error: evaluation.error,
      });
    }

    return run.snapshot();
  }

  #retain(
    run: ExecutionRun,
    sandbox: QuickJsSandbox,
    approval: PendingApproval,
  ): ExecutionSnapshot {
    const approvalDuration =
      approval.expiresAt === undefined
        ? EXECUTION_LIMITS.approvalTimeoutMs
        : Math.max(
            0,

            Date.parse(approval.expiresAt) - Date.parse(approval.requestedAt),
          );

    const timeout = Math.min(
      EXECUTION_LIMITS.approvalTimeoutMs,

      approvalDuration,

      sandbox.remainingWallTimeMs,
    );

    const expiresAt = performance.now() + timeout;

    const timer = setTimeout(
      () => {
        const entry = this.#suspended.get(run.id);

        if (!entry || entry.timer !== timer) {
          return;
        }

        this.#expire(entry);
      },
      Math.max(1, Math.ceil(timeout)),
    );

    timer.unref();

    this.#suspended.set(run.id, {
      run,
      sandbox,
      expiresAt,
      timer,
    });

    return this.#approvalSnapshot(run, approval);
  }

  #approvalSnapshot(
    run: ExecutionRun,
    approval: PendingApproval,
  ): ExecutionSnapshot {
    return {
      ...run.snapshot(),
      pendingApproval: structuredClone(approval),
    };
  }

  #getOwnedEntry(runId: string, sessionId: string): SuspendedExecution | null {
    const entry = this.#suspended.get(runId);

    if (
      !entry ||
      entry.run.sessionId !== sessionId ||
      entry.run.status !== ExecutionStatus.AWAITING_APPROVAL
    ) {
      return null;
    }

    return entry;
  }

  #hasExpired(entry: SuspendedExecution): boolean {
    return (
      performance.now() >= entry.expiresAt ||
      entry.sandbox.remainingWallTimeMs <= 0
    );
  }

  #expire(entry: SuspendedExecution): ExecutionSnapshot {
    const wallTimeExceeded = entry.sandbox.remainingWallTimeMs <= 0;

    return this.#terminate(entry, {
      status: ExecutionStatus.TIMED_OUT,
      error: {
        code: wallTimeExceeded
          ? ExecutionErrorCode.EXECUTION_TIMEOUT
          : ExecutionErrorCode.APPROVAL_EXPIRED,

        message: wallTimeExceeded
          ? "Execution exceeded its overall time limit."
          : "Human approval window expired.",
      },
    });
  }

  #detach(entry: SuspendedExecution): void {
    clearTimeout(entry.timer);

    this.#suspended.delete(entry.run.id);
  }

  #terminate(
    entry: SuspendedExecution,
    outcome: FailedOutcome,
  ): ExecutionSnapshot {
    this.#detach(entry);

    try {
      entry.run.finish(outcome);

      return entry.run.snapshot();
    } finally {
      this.#releaseRun(entry.run);
    }
  }

  #releaseRun(run: ExecutionRun): void {
    try {
      run.disposeRuntime();
    } finally {
      this.#activeCount -= 1;
    }
  }
}
