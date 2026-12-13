import type { JsonValue, ExecutionSnapshot } from "./execution.types.js";
import { EXECUTION_LIMITS } from "./execution-limits.js";

export const RESULT_CACHE_TTL_MS = 5 * 60_000;
export const RESULT_CACHE_MAX_ENTRIES = 32;
// At most 32 * 256 KiB serialized results. Store strings rather than object graphs.
export class ExecutionResultCache {
  readonly #entries = new Map<
    string,
    {
      sessionId: string;
      connectionId: string;
      json: string;
      expiresAt: number;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  constructor(readonly now: () => number = Date.now) {}
  save(snapshot: ExecutionSnapshot): void {
    if (snapshot.status !== "COMPLETED" || !snapshot.connectionId) return;
    const json = JSON.stringify(snapshot.result);
    if (Buffer.byteLength(json, "utf8") > EXECUTION_LIMITS.maxResultBytes)
      return;
    this.remove(snapshot.id);
    while (this.#entries.size >= RESULT_CACHE_MAX_ENTRIES) {
      const first = this.#entries.keys().next().value;
      if (first === undefined) break;
      this.remove(first);
    }
    const id = snapshot.id;
    const timer = setTimeout(() => this.remove(id), RESULT_CACHE_TTL_MS);
    timer.unref();
    this.#entries.set(snapshot.id, {
      sessionId: snapshot.sessionId,
      connectionId: snapshot.connectionId,
      json,
      expiresAt: this.now() + RESULT_CACHE_TTL_MS,
      timer,
    });
  }
  get(
    sessionId: string,
    connectionId: string,
    runId: string,
  ): { result: JsonValue } | null {
    const entry = this.#entries.get(runId);
    if (!entry) return null;
    if (entry.expiresAt <= this.now()) {
      this.remove(runId);
      return null;
    }
    if (entry.sessionId !== sessionId || entry.connectionId !== connectionId)
      return null;
    return { result: JSON.parse(entry.json) as JsonValue };
  }
  private remove(id: string): void {
    const entry = this.#entries.get(id);
    if (entry) clearTimeout(entry.timer);
    this.#entries.delete(id);
  }
  dispose(): void {
    for (const id of this.#entries.keys()) this.remove(id);
  }
}
