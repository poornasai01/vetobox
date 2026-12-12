import type { ExecutionRepository } from "./execution-repository.js";

export const DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export const DEFAULT_SESSION_EXECUTION_LIMIT = 100;

export const DEFAULT_GLOBAL_EXECUTION_LIMIT = 2000;

export const RETENTION_CLEANUP_INTERVAL_MS = 15 * 60 * 1000;

export interface ExecutionRetentionOptions {
  readonly retentionMs?: number;

  readonly maxExecutionsPerSession?: number;

  readonly maxExecutionsGlobal?: number;

  readonly now?: () => number;
}

export interface ExecutionRetentionResult {
  readonly expiredExecutions: number;

  readonly sessionOverflowExecutions: number;

  readonly globalOverflowExecutions: number;

  readonly deletedExecutions: number;
}

// Only terminal runs without pending approvals
// are eligible for history cleanup.
const ELIGIBLE_EXECUTION = `
  executions.status IN (
    'COMPLETED',
    'VETOED',
    'DENIED',
    'FAILED',
    'CANCELLED',
    'TIMED_OUT'
  )
  AND executions.completed_at IS NOT NULL
  AND NOT EXISTS (
    SELECT 1
    FROM approvals
    WHERE
      approvals.session_id = executions.session_id
      AND approvals.run_id = executions.id
      AND approvals.status = 'PENDING'
  )
`;

function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error("Invalid retention configuration: " + name);
  }

  return value;
}

export class ExecutionRetention {
  readonly #repository: ExecutionRepository;

  readonly #retentionMs: number;

  readonly #maxExecutionsPerSession: number;

  readonly #maxExecutionsGlobal: number;

  readonly #now: () => number;

  constructor(
    repository: ExecutionRepository,
    options: ExecutionRetentionOptions = {},
  ) {
    this.#repository = repository;

    this.#retentionMs = positiveInteger(
      options.retentionMs ?? DEFAULT_RETENTION_MS,
      "retentionMs",
    );

    this.#maxExecutionsPerSession = positiveInteger(
      options.maxExecutionsPerSession ?? DEFAULT_SESSION_EXECUTION_LIMIT,
      "maxExecutionsPerSession",
    );

    this.#maxExecutionsGlobal = positiveInteger(
      options.maxExecutionsGlobal ?? DEFAULT_GLOBAL_EXECUTION_LIMIT,
      "maxExecutionsGlobal",
    );

    this.#now = options.now ?? Date.now;
  }

  cleanup(): ExecutionRetentionResult {
    const now = this.#now();

    if (!Number.isFinite(now)) {
      throw new Error("Invalid retention clock");
    }

    const cutoff = new Date(now - this.#retentionMs).toISOString();

    return this.#repository.transaction(() => {
      const db = this.#repository.database.connection;

      const expired = db
        .prepare(
          `
        DELETE FROM executions
        WHERE
          ${ELIGIBLE_EXECUTION}
          AND completed_at <= ?
      `,
        )
        .run(cutoff);

      const sessionOverflow = db
        .prepare(
          `
        DELETE FROM executions
        WHERE id IN (
          SELECT id
          FROM (
            SELECT
              executions.id,
              ROW_NUMBER() OVER (
                PARTITION BY session_id
                ORDER BY
                  completed_at DESC,
                  id DESC
              ) AS retention_rank
            FROM executions
            WHERE ${ELIGIBLE_EXECUTION}
          )
          WHERE retention_rank > ?
        )
      `,
        )
        .run(this.#maxExecutionsPerSession);

      const globalOverflow = db
        .prepare(
          `
        DELETE FROM executions
        WHERE id IN (
          SELECT id
          FROM executions
          WHERE ${ELIGIBLE_EXECUTION}
          ORDER BY
            completed_at DESC,
            id DESC
          LIMIT -1 OFFSET ?
        )
      `,
        )
        .run(this.#maxExecutionsGlobal);

      const expiredExecutions = Number(expired.changes);

      const sessionOverflowExecutions = Number(sessionOverflow.changes);

      const globalOverflowExecutions = Number(globalOverflow.changes);

      return Object.freeze({
        expiredExecutions,

        sessionOverflowExecutions,

        globalOverflowExecutions,

        deletedExecutions:
          expiredExecutions +
          sessionOverflowExecutions +
          globalOverflowExecutions,
      });
    });
  }
}
