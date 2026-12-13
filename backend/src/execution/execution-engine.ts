import { performance } from "node:perf_hooks";

import { ExecutionResultCache } from "./execution-result-cache.js";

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

import type { ApprovalIdentity } from "../governance/approval.types.js";

interface SuspendedExecution {
  readonly run: ExecutionRun;
  readonly sandbox: QuickJsSandbox;
  readonly expiresAt: number;
  readonly timer: ReturnType<typeof setTimeout>;
}

type FailedOutcome = Exclude<ExecutionOutcome, { status: "COMPLETED" }>;

export interface ExecutionJournal {
  save(snapshot: ExecutionSnapshot): void;
}

// Grant lifetime is independent of the HTTP request lifetime.
export interface ExecutionAuthorization {
  readonly signal: AbortSignal;
  isValid(): boolean;
}

function authorizationValid(authorization?: ExecutionAuthorization): boolean {
  return (
    authorization === undefined ||
    (!authorization.signal.aborted && authorization.isValid())
  );
}

export interface ExecutionOptions {
  readonly authorization?: ExecutionAuthorization;
  readonly allowedToolIds?: ReadonlySet<string>;

  readonly signal?: AbortSignal;

  readonly enforceSessionLimit?: boolean;
}

export class ExecutionEngine {
  readonly #results = new ExecutionResultCache();

  getResult(sessionId: string, connectionId: string, runId: string) {
    return this.#results.get(sessionId, connectionId, runId);
  }

  readonly #suspended = new Map<string, SuspendedExecution>();
  readonly #authorizations = new Map<
    string,
    {
      authorization: ExecutionAuthorization;
      onAbort: () => void;
    }
  >();

  readonly #registryFactory: (identity: ApprovalIdentity) => MockToolRegistry;

  readonly #journal: ExecutionJournal | undefined;

  #activeCount = 0;

  readonly #activeBySession = new Map<string, number>();

  #disposed = false;

  constructor(
    registryFactory: (identity: ApprovalIdentity) => MockToolRegistry = () =>
      new MockToolRegistry(),

    journal?: ExecutionJournal,
  ) {
    this.#registryFactory = registryFactory;

    this.#journal = journal;
  }

  get suspendedCount(): number {
    return this.#suspended.size;
  }

  get activeCount(): number {
    return this.#activeCount;
  }

  async execute(
    input: ExecutionInput,
    options: ExecutionOptions = {},
  ): Promise<ExecutionSnapshot> {
    const run = new ExecutionRun(input);

    this.#persist(run.snapshot());

    if (options.signal?.aborted || !authorizationValid(options.authorization)) {
      run.finish({
        status: ExecutionStatus.CANCELLED,
        error: {
          code: ExecutionErrorCode.EXECUTION_CANCELLED,
          message: "Execution was cancelled.",
        },
      });

      return this.#persist(run.snapshot());
    }

    if (this.#disposed) {
      run.finish({
        status: ExecutionStatus.CANCELLED,
        error: {
          code: ExecutionErrorCode.EXECUTION_CANCELLED,
          message: "Execution engine is disposed.",
        },
      });

      return this.#persist(run.snapshot());
    }

    if (this.#activeCount >= EXECUTION_LIMITS.maxConcurrentExecutions) {
      run.finish({
        status: ExecutionStatus.FAILED,
        error: {
          code: ExecutionErrorCode.RESOURCE_LIMIT_EXCEEDED,
          message: "Concurrent execution capacity exceeded.",
        },
      });

      return this.#persist(run.snapshot());
    }

    const sessionActiveCount = this.#activeBySession.get(run.sessionId) ?? 0;

    if (
      options.enforceSessionLimit &&
      sessionActiveCount >= EXECUTION_LIMITS.maxConcurrentExecutionsPerSession
    ) {
      run.finish({
        status: ExecutionStatus.FAILED,

        error: {
          code: ExecutionErrorCode.RESOURCE_LIMIT_EXCEEDED,

          message: "Session execution capacity exceeded.",
        },
      });

      return this.#persist(run.snapshot());
    }

    this.#activeCount += 1;

    this.#activeBySession.set(run.sessionId, sessionActiveCount + 1);

    try {
      if (options.authorization)
        this.#registerAuthorization(run, options.authorization);
      const identity: ApprovalIdentity = {
        sessionId: run.sessionId,
        runId: run.id,
      };

      const registry = this.#registryFactory(identity);

      const allowedToolIds = new Set<string>(
        registry
          .list()
          .filter(
            (tool) =>
              tool.enabled &&
              (options.allowedToolIds === undefined ||
                options.allowedToolIds.has(tool.id)),
          )
          .map((tool) => tool.id),
      );

      const sandbox = await QuickJsSandbox.create(registry, {
        identity,

        allowedToolIds,
      });

      run.attachRuntime(sandbox);

      if (
        options.signal?.aborted ||
        !authorizationValid(options.authorization)
      ) {
        run.finish({
          status: ExecutionStatus.CANCELLED,
          error: {
            code: ExecutionErrorCode.EXECUTION_CANCELLED,
            message: "Execution was cancelled.",
          },
        });

        return this.#persist(run.snapshot());
      }

      if (this.#disposed) {
        run.finish({
          status: ExecutionStatus.CANCELLED,
          error: {
            code: ExecutionErrorCode.EXECUTION_CANCELLED,
            message: "Execution engine is disposed.",
          },
        });

        return this.#persist(run.snapshot());
      }

      run.start();

      this.#persist(run.snapshot());

      const evaluation = sandbox.evaluate(run.code);

      return this.#applyEvaluation(run, sandbox, evaluation);
    } catch (error) {
      // Do not report successful completion if
      // the terminal persistence operation failed.
      if (run.terminal) {
        throw error;
      }

      run.finish({
        status: ExecutionStatus.FAILED,
        error: {
          code: ExecutionErrorCode.RUNTIME_ERROR,
          message: "Execution runtime could not complete the script.",
        },
      });

      return this.#persist(run.snapshot());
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

      // Durable approval consumption and the
      // RUNNING transition occur inside the
      // governed dispatcher's acceptance hook.
      const evaluation = sandbox.approve(approvalId);

      return this.#applyEvaluation(run, sandbox, evaluation);
    } catch (error) {
      if (run.terminal) {
        throw error;
      }

      run.finish({
        status: ExecutionStatus.FAILED,
        error: {
          code: ExecutionErrorCode.RUNTIME_ERROR,
          message: "Execution could not resume after approval.",
        },
      });

      return this.#persist(run.snapshot());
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

    if (this.#hasExpired(entry)) {
      return this.#expire(entry);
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
    this.#results.dispose();

    let cleanupFailed = false;

    for (const entry of this.#suspended.values()) {
      try {
        this.#terminate(entry, {
          status: ExecutionStatus.CANCELLED,
          error: {
            code: ExecutionErrorCode.EXECUTION_CANCELLED,
            message: "Execution engine is disposed.",
          },
        });
      } catch {
        // Continue releasing other retained VMs
        // even if persistence is unavailable.
        cleanupFailed = true;
      }
    }

    if (cleanupFailed) {
      throw new Error("Execution shutdown persistence failed");
    }
  }

  #applyEvaluation(
    run: ExecutionRun,
    sandbox: QuickJsSandbox,
    evaluation: SandboxEvaluationResult,
  ): ExecutionSnapshot {
    if (evaluation.ok === null) {
      if (
        this.#disposed ||
        !authorizationValid(this.#authorizations.get(run.id)?.authorization)
      ) {
        run.finish({
          status: ExecutionStatus.CANCELLED,
          error: {
            code: ExecutionErrorCode.EXECUTION_CANCELLED,
            message: "Execution is no longer authorized.",
          },
        });
        return this.#persist(run.snapshot());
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

    return this.#persist(run.snapshot());
  }

  #retain(
    run: ExecutionRun,
    sandbox: QuickJsSandbox,
    approval: PendingApproval,
  ): ExecutionSnapshot {
    const snapshot = this.#approvalSnapshot(run, approval);

    // Never expose an approval until its
    // persistent binding has been committed.
    this.#persist(snapshot);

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

        try {
          this.#expire(entry);
        } catch {
          // The runtime is released by #terminate
          // even if its durable status update fails.
          console.error("Execution expiry persistence failed");
        }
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

    return snapshot;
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

    if (!authorizationValid(this.#authorizations.get(runId)?.authorization)) {
      this.#cancelUnauthorized(entry);
      return null;
    }
    return entry;
  }

  #registerAuthorization(
    run: ExecutionRun,
    authorization: ExecutionAuthorization,
  ): void {
    const onAbort = () => {
      const entry = this.#suspended.get(run.id);
      if (!entry) return;
      try {
        this.#cancelUnauthorized(entry);
      } catch {
        // #terminate releases the VM even if durable persistence fails.
        console.error("Revoked execution cancellation persistence failed");
      }
    };
    this.#authorizations.set(run.id, { authorization, onAbort });
    authorization.signal.addEventListener("abort", onAbort, { once: true });
  }

  #cancelUnauthorized(entry: SuspendedExecution): ExecutionSnapshot {
    return this.#terminate(entry, {
      status: ExecutionStatus.CANCELLED,
      error: {
        code: ExecutionErrorCode.EXECUTION_CANCELLED,
        message: "Agent connection expired or was revoked.",
      },
    });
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

      return this.#persist(entry.run.snapshot());
    } finally {
      this.#releaseRun(entry.run);
    }
  }

  #persist(snapshot: ExecutionSnapshot): ExecutionSnapshot {
    this.#journal?.save(snapshot);
    if (!this.#disposed) this.#results.save(snapshot);

    return snapshot;
  }

  #releaseRun(run: ExecutionRun): void {
    const registered = this.#authorizations.get(run.id);
    if (registered) {
      registered.authorization.signal.removeEventListener(
        "abort",
        registered.onAbort,
      );
      this.#authorizations.delete(run.id);
    }
    try {
      run.disposeRuntime();
    } finally {
      this.#activeCount -= 1;

      const remaining = (this.#activeBySession.get(run.sessionId) ?? 1) - 1;

      if (remaining <= 0) {
        this.#activeBySession.delete(run.sessionId);
      } else {
        this.#activeBySession.set(run.sessionId, remaining);
      }
    }
  }
}
