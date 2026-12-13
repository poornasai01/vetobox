import { useCallback, useEffect, useState } from "react";

import { ApiError } from "../api/client";
import { startWorkspacePolling } from "./workspace-polling";

interface QueryResult<T> {
  key: string;
  data: T | null;
  error: ApiError | null;
}

export function useWorkspaceQuery<T>(
  queryKey: string,
  load: (signal: AbortSignal) => Promise<T>,
  enabled = true,
  pollIntervalMs = 0,
) {
  const [attempt, setAttempt] = useState(0);

  const [result, setResult] = useState<QueryResult<T> | null>(null);

  const key = `${queryKey}:${attempt}`;

  useEffect(() => {
    if (!enabled) return;

    const controller = new AbortController();

    let disposed = false;

    async function retrieve(): Promise<boolean> {
      try {
        const data = await load(controller.signal);
        if (!disposed) setResult({ key, data, error: null });
        return true;
      } catch (error: unknown) {
        if (!disposed) {
          setResult({ key, data: null, error: error instanceof ApiError
            ? error : new ApiError(0, "NETWORK_ERROR", "Unable to retrieve workspace data.") });
        }
        return false;
      }
    }

    const polling = pollIntervalMs > 0 ? startWorkspacePolling({
      load: retrieve,
      visible: () => document.visibilityState !== "hidden" && navigator.onLine,
      intervalMs: pollIntervalMs,
    }) : null;
    if (!polling) void retrieve();
    const wake = () => polling?.wake();
    if (polling) {
      document.addEventListener("visibilitychange", wake);
      window.addEventListener("focus", wake);
      window.addEventListener("online", wake);
    }
    return () => {
      disposed = true;
      polling?.stop();
      controller.abort();
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("focus", wake);
      window.removeEventListener("online", wake);
    };
  }, [key, load, enabled, pollIntervalMs]);

  const current = enabled && result?.key === key ? result : null;
  const reload = useCallback(() => setAttempt((value) => value + 1), []);

  return {
    data: current?.data ?? null,
    error: current?.error ?? null,
    loading: enabled && current === null,

    reload,
  };
}
