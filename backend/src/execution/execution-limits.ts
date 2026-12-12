export const EXECUTION_LIMITS = Object.freeze({
  memoryBytes: 32 * 1024 * 1024,
  stackBytes: 128 * 1024,
  maxScriptBytes: 64 * 1024,
  maxResultBytes: 256 * 1024,
  maxArgumentBytes: 16 * 1024,
  maxToolCalls: 32,
  activeExecutionMs: 1000,
  approvalTimeoutMs: 120_000,
  wallTimeMs: 300_000,
  maxConcurrentExecutions: 8,
  maxConcurrentExecutionsPerSession: 2,
  pendingJobsPerBatch: 100,
});
