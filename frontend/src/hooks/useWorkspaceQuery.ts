import { useEffect, useState } from "react";

import { ApiError } from "../api/client";

interface QueryResult<T> {
  key: string;
  data: T | null;
  error: ApiError | null;
}

export function useWorkspaceQuery<T>(
  queryKey: string,
  load: (signal: AbortSignal) => Promise<T>,
) {
  const [attempt, setAttempt] = useState(0);

  const [result, setResult] = useState<QueryResult<T> | null>(null);

  const key = `${queryKey}:${attempt}`;

  useEffect(() => {
    const controller = new AbortController();

    let disposed = false;

    void load(controller.signal)
      .then((data) => {
        if (!disposed) {
          setResult({
            key,
            data,
            error: null,
          });
        }
      })
      .catch((error: unknown) => {
        if (!disposed) {
          setResult({
            key,
            data: null,
            error:
              error instanceof ApiError
                ? error
                : new ApiError(
                    0,
                    "NETWORK_ERROR",
                    "Unable to retrieve workspace data.",
                  ),
          });
        }
      });

    return () => {
      disposed = true;
      controller.abort();
    };
  }, [key, load]);

  const current = result?.key === key ? result : null;

  return {
    data: current?.data ?? null,
    error: current?.error ?? null,
    loading: current === null,

    reload() {
      setAttempt((value) => value + 1);
    },
  };
}
