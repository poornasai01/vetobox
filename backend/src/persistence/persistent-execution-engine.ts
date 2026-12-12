import { ExecutionEngine } from "../execution/execution-engine.js";

import { ExecutionRepository } from "./execution-repository.js";

import { PersistentToolRegistry } from "./persistent-tool-registry.js";

import { recoverInterruptedExecutions } from "./startup-recovery.js";

import {
  ExecutionRetention,
  RETENTION_CLEANUP_INTERVAL_MS,
  type ExecutionRetentionOptions,
} from "./execution-retention.js";

import type { SqliteDatabase } from "./sqlite-database.js";

export function createPersistentExecutionEngine(
  database: SqliteDatabase,
  retentionOptions: ExecutionRetentionOptions = {},
) {
  const repository = new ExecutionRepository(database);

  const recovery = recoverInterruptedExecutions(repository);

  const retention = new ExecutionRetention(repository, retentionOptions);

  const startupCleanup = retention.cleanup();

  const engine = new ExecutionEngine(
    (identity) => new PersistentToolRegistry(repository, identity),

    repository,
  );

  let cleanupTimer: ReturnType<typeof setInterval> | undefined;

  let disposed = false;

  return {
    engine,

    repository,

    recovery,

    retention,

    startupCleanup,

    startRetentionCleanup(): void {
      if (disposed) {
        throw new Error("Persistent execution services are disposed");
      }

      if (cleanupTimer !== undefined) {
        return;
      }

      cleanupTimer = setInterval(() => {
        try {
          retention.cleanup();
        } catch {
          console.error("Execution retention cleanup failed");
        }
      }, RETENTION_CLEANUP_INTERVAL_MS);

      cleanupTimer.unref();
    },

    stopRetentionCleanup(): void {
      if (cleanupTimer !== undefined) {
        clearInterval(cleanupTimer);

        cleanupTimer = undefined;
      }
    },

    dispose(): void {
      if (disposed) {
        return;
      }

      disposed = true;

      if (cleanupTimer !== undefined) {
        clearInterval(cleanupTimer);

        cleanupTimer = undefined;
      }

      engine.dispose();
    },
  };
}
