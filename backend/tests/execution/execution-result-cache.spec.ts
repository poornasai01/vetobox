import { describe, expect, it } from "vitest";
import {
  ExecutionResultCache,
  RESULT_CACHE_TTL_MS,
  RESULT_CACHE_MAX_ENTRIES,
} from "../../src/execution/execution-result-cache.js";
import {
  ExecutionStatus,
  type ExecutionSnapshot,
} from "../../src/execution/execution.types.js";
const snapshot: ExecutionSnapshot = {
  id: "run",
  sessionId: "guest",
  connectionId: "grant",
  status: ExecutionStatus.COMPLETED,
  createdAt: "",
  startedAt: "",
  completedAt: "",
  result: null,
  error: null,
};
describe("Bounded execution result cache", () => {
  it("distinguishes a cached null result from an unavailable result and enforces scope", () => {
    const cache = new ExecutionResultCache();
    try {
      cache.save(snapshot);
      expect(cache.get("guest", "grant", "run")).toEqual({ result: null });
      expect(cache.get("other", "grant", "run")).toBeNull();
      expect(cache.get("guest", "other", "run")).toBeNull();
    } finally {
      cache.dispose();
    }
  });
  it("expires results and releases memory on disposal", () => {
    let now = 0;
    const cache = new ExecutionResultCache(() => now);
    try {
      cache.save(snapshot);
      now += RESULT_CACHE_TTL_MS;
      expect(cache.get("guest", "grant", "run")).toBeNull();
      cache.save(snapshot);
      cache.dispose();
      expect(cache.get("guest", "grant", "run")).toBeNull();
    } finally {
      cache.dispose();
    }
  });
  it("evicts oldest entries and rejects oversized results", () => {
    const cache = new ExecutionResultCache();
    try {
      for (let i = 0; i <= RESULT_CACHE_MAX_ENTRIES; i++)
        cache.save({ ...snapshot, id: String(i) });
      expect(cache.get("guest", "grant", "0")).toBeNull();
      expect(
        cache.get("guest", "grant", String(RESULT_CACHE_MAX_ENTRIES)),
      ).toEqual({ result: null });
      cache.save({ ...snapshot, result: "x".repeat(256 * 1024 + 1) });
      expect(cache.get("guest", "grant", "run")).toBeNull();
    } finally {
      cache.dispose();
    }
  });
});
