import { randomUUID } from "node:crypto";

import {
  ExecutionStatus,
  type ExecutionInput,
  type ExecutionSnapshot,
  type ExecutionOutcome,
} from "./execution.types.js";

import { assertTransition, isTerminalStatus } from "./execution-state.js";

export interface OwnedRuntime {
  dispose(): void;
}

export class ExecutionRun {
  readonly id = randomUUID();

  readonly #sessionId: string;
  readonly #code: string;
  readonly #connectionId: string | undefined;

  readonly #createdAt = new Date().toISOString();

  #status: ExecutionStatus = ExecutionStatus.CREATED;

  #startedAt: string | null = null;
  #completedAt: string | null = null;

  #result: ExecutionSnapshot["result"] = null;
  #error: ExecutionSnapshot["error"] = null;

  #runtime: OwnedRuntime | null = null;
  #runtimeAttached = false;

  constructor(input: ExecutionInput) {
    if (input.sessionId.trim().length === 0) {
      throw new Error("Execution session ID is required");
    }

    if (input.code.trim().length === 0) {
      throw new Error("Execution code is required");
    }

    this.#sessionId = input.sessionId;
    this.#code = input.code;
    this.#connectionId = input.connectionId;
  }

  get sessionId(): string {
    return this.#sessionId;
  }

  get code(): string {
    return this.#code;
  }

  get status(): ExecutionStatus {
    return this.#status;
  }

  get terminal(): boolean {
    return isTerminalStatus(this.#status);
  }

  attachRuntime(runtime: OwnedRuntime): void {
    if (this.terminal) {
      throw new Error("Cannot attach runtime to a terminal execution");
    }

    if (this.#runtimeAttached) {
      throw new Error("Execution already owns a runtime");
    }

    this.#runtime = runtime;
    this.#runtimeAttached = true;
  }

  start(): void {
    assertTransition(this.#status, ExecutionStatus.RUNNING);

    if (this.#status !== ExecutionStatus.CREATED) {
      throw new Error("Execution has already started");
    }

    this.#status = ExecutionStatus.RUNNING;
    this.#startedAt = new Date().toISOString();
  }

  suspend(): void {
    this.#transition(ExecutionStatus.AWAITING_APPROVAL);
  }

  resume(): void {
    this.#transition(ExecutionStatus.RUNNING);
  }

  finish(outcome: ExecutionOutcome): void {
    assertTransition(this.#status, outcome.status);

    if (outcome.status === ExecutionStatus.COMPLETED) {
      this.#result = structuredClone(outcome.result);
    } else {
      this.#error = { ...outcome.error };
    }

    this.#status = outcome.status;
    this.#completedAt = new Date().toISOString();
  }

  disposeRuntime(): void {
    if (!this.terminal) {
      throw new Error("Cannot dispose runtime of an active execution");
    }

    const runtime = this.#runtime;

    this.#runtime = null;

    runtime?.dispose();
  }

  snapshot(): ExecutionSnapshot {
    return {
      id: this.id,
      sessionId: this.#sessionId,
      ...(this.#connectionId !== undefined
        ? { connectionId: this.#connectionId }
        : {}),
      status: this.#status,
      createdAt: this.#createdAt,
      startedAt: this.#startedAt,
      completedAt: this.#completedAt,
      result: structuredClone(this.#result),
      error: this.#error ? { ...this.#error } : null,
    };
  }

  #transition(next: ExecutionStatus): void {
    assertTransition(this.#status, next);

    this.#status = next;
  }
}
