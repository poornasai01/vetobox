import { useCallback, useEffect, useMemo, useReducer, useRef } from "react";

import { ApiError, bootstrapSession, createApiClient } from "../api/client";

import { pendingRuns } from "../playground/reliability";

import {
  getWorkspaceScope,
  initialWorkspaceState,
  workspaceReducer,
} from "../state/workspace-state";

export function useWorkspace() {
  const [state, dispatch] = useReducer(workspaceReducer, initialWorkspaceState);

  const mountedRef = useRef(false);

  const bootstrapAttemptRef = useRef(0);

  const initialize = useCallback(async () => {
    const attempt = ++bootstrapAttemptRef.current;

    dispatch({
      type: "SESSION_LOADING",
    });

    try {
      const session = await bootstrapSession();

      const recoveryClient = createApiClient();

      const history = await recoveryClient.listRuns(100);

      const active = pendingRuns(history.runs)[0];

      const recoveredRun = active
        ? await recoveryClient.getRun(active.runId)
        : undefined;

      if (!mountedRef.current || attempt !== bootstrapAttemptRef.current) {
        return;
      }

      dispatch({
        type: "SESSION_READY",
        session,
        recoveredRun,
      });
    } catch (error) {
      if (!mountedRef.current || attempt !== bootstrapAttemptRef.current) {
        return;
      }

      dispatch({
        type: "SESSION_FAILED",

        error:
          error instanceof ApiError
            ? error
            : new ApiError(
                0,
                "NETWORK_ERROR",
                "Unable to initialize the workspace.",
              ),
      });
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;

    void initialize();

    return () => {
      mountedRef.current = false;

      bootstrapAttemptRef.current += 1;
    };
  }, [initialize]);

  const api = useMemo(() => {
    const generation = state.generation;
    const sessionId = state.session?.sessionId;

    return createApiClient({
      onUnauthorized() {
        if (!sessionId) {
          return;
        }

        dispatch({
          type: "SESSION_EXPIRED",
          scope: {
            sessionId,
            generation,
          },
        });
      },
    });
  }, [state.generation, state.session?.sessionId]);

  const scope = useMemo(() => getWorkspaceScope(state), [state]);

  return {
    state,
    dispatch,
    scope,
    api,

    reconnect: initialize,
  };
}
