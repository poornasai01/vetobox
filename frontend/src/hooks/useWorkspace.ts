import { useCallback, useEffect, useMemo, useReducer, useRef } from "react";

import { ApiError, bootstrapSession, createApiClient } from "../api/client";

import { useWorkspaceQuery } from "./useWorkspaceQuery";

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

      const activity = await recoveryClient.listActiveRuns();

      const active = activity.runs[0];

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

  // Scope keys hide previous guest snapshots immediately, even before
  // the effect cleanup aborts the previous request.
  const queryKey = scope ? JSON.stringify([scope.sessionId, scope.generation]) : "unavailable";
  const loadConnections = useCallback((signal: AbortSignal) => api.listConnections(signal), [api]);
  const loadActivity = useCallback((signal: AbortSignal) => api.listActiveRuns(signal), [api]);
  const connections = useWorkspaceQuery(`connections:${queryKey}`, loadConnections, scope !== null, 4000);
  const activity = useWorkspaceQuery(`activity:${queryKey}`, loadActivity, scope !== null, 4000);

  return {
    connections,
    activity,
    state,
    dispatch,
    scope,
    api,

    reconnect: initialize,
  };
}
