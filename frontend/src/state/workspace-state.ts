import type { ApiError } from "../api/client";

import type {
  AuditEvent,
  ExecutionRun,
  OperatorSession,
} from "../api/contracts";

export type SessionStatus =
  "loading" | "ready" | "offline" | "expired" | "error";

export interface WorkspaceState {
  sessionStatus: SessionStatus;

  session: OperatorSession | null;

  sessionError: ApiError | null;

  generation: number;

  run: ExecutionRun | null;

  submittedCode: string | null;

  events: AuditEvent[];

  runError: ApiError | null;
}

export const initialWorkspaceState: WorkspaceState = {
  sessionStatus: "loading",

  session: null,

  sessionError: null,

  generation: 0,

  run: null,

  submittedCode: null,

  events: [],

  runError: null,
};

export interface WorkspaceScope {
  sessionId: string;
  generation: number;
}

export type WorkspaceAction =
  | {
      type: "SESSION_LOADING";
    }
  | {
      type: "SESSION_READY";
      session: OperatorSession;
      recoveredRun?: ExecutionRun;
    }
  | {
      type: "SESSION_FAILED";
      error: ApiError;
    }
  | {
      type: "SESSION_EXPIRED";
      scope: WorkspaceScope;
    }
  | {
      type: "RUN_RECEIVED";
      scope: WorkspaceScope;
      run: ExecutionRun;
      code?: string;
    }
  | {
      type: "RUN_REFRESHED";
      scope: WorkspaceScope;
      run: ExecutionRun;
    }
  | {
      type: "RUN_ERROR";
      scope: WorkspaceScope;
      error: ApiError;
    }
  | {
      type: "EVENT_RECEIVED";
      scope: WorkspaceScope;
      event: AuditEvent;
    }
  | {
      type: "RUN_ERROR_CLEARED";
      scope: WorkspaceScope;
    }
  | {
      type: "RUN_CLEARED";
      scope: WorkspaceScope;
    };

export function getWorkspaceScope(
  state: WorkspaceState,
): WorkspaceScope | null {
  if (state.sessionStatus !== "ready" || !state.session) {
    return null;
  }

  return {
    sessionId: state.session.sessionId,
    generation: state.generation,
  };
}

function matchesScope(state: WorkspaceState, scope: WorkspaceScope): boolean {
  return (
    state.sessionStatus === "ready" &&
    state.session?.sessionId === scope.sessionId &&
    state.generation === scope.generation
  );
}

function clearRun(state: WorkspaceState): WorkspaceState {
  return {
    ...state,

    run: null,

    submittedCode: null,

    events: [],

    runError: null,
  };
}

export function workspaceReducer(
  state: WorkspaceState,
  action: WorkspaceAction,
): WorkspaceState {
  switch (action.type) {
    case "SESSION_LOADING":
      return {
        ...clearRun(state),

        sessionStatus: "loading",

        session: null,

        sessionError: null,

        generation: state.generation + 1,
      };

    case "SESSION_READY":
      return {
        ...clearRun(state),

        sessionStatus: "ready",

        session: action.session,

        sessionError: null,

        generation: state.generation + 1,

        run: action.recoveredRun ?? null,
      };

    case "SESSION_FAILED":
      return {
        ...clearRun(state),

        sessionStatus:
          action.error.status === 401
            ? "expired"
            : action.error.status === 0
              ? "offline"
              : "error",

        session: null,

        sessionError: action.error,

        generation: state.generation + 1,
      };

    case "SESSION_EXPIRED":
      if (!matchesScope(state, action.scope)) {
        return state;
      }

      return {
        ...clearRun(state),

        sessionStatus: "expired",

        session: null,

        sessionError: null,

        generation: state.generation + 1,
      };

    case "RUN_RECEIVED": {
      if (!matchesScope(state, action.scope)) {
        return state;
      }

      const sameRun = state.run?.runId === action.run.runId;

      if (sameRun && state.run) {
        const currentRevision = state.run.latestEventId;
        const incomingRevision = action.run.latestEventId;

        const observedRevision =
          state.events[state.events.length - 1]?.eventId ?? 0;

        if (
          incomingRevision !== undefined &&
          incomingRevision < observedRevision
        ) {
          return state;
        }

        if (
          currentRevision !== undefined &&
          (incomingRevision === undefined || incomingRevision < currentRevision)
        ) {
          return state;
        }

        // Terminal states are immutable.
        if (state.run.terminal && action.run.status !== state.run.status) {
          return state;
        }
      }

      // A delayed nonterminal response must
      // not overwrite an observed terminal run.
      if (sameRun && state.run?.terminal && !action.run.terminal) {
        return state;
      }

      if (
        sameRun &&
        state.run?.status === "COMPLETED" &&
        state.run.resultAvailable &&
        action.run.status === "COMPLETED" &&
        !action.run.resultAvailable
      ) {
        return state;
      }

      return {
        ...state,

        run: action.run,

        submittedCode: action.code ?? (sameRun ? state.submittedCode : null),

        events: sameRun ? state.events : [],

        runError: null,
      };
    }

    case "RUN_REFRESHED": {
      if (
        !matchesScope(state, action.scope) ||
        !state.run ||
        state.run.runId !== action.run.runId
      ) {
        return state;
      }

      return workspaceReducer(state, {
        type: "RUN_RECEIVED",
        scope: action.scope,
        run: action.run,
      });
    }

    case "RUN_ERROR":
      if (!matchesScope(state, action.scope)) {
        return state;
      }

      return {
        ...state,

        runError: action.error,
      };

    case "EVENT_RECEIVED": {
      if (
        !matchesScope(state, action.scope) ||
        state.run?.runId !== action.event.runId
      ) {
        return state;
      }

      if (
        state.events.some((event) => event.eventId === action.event.eventId)
      ) {
        return state;
      }

      return {
        ...state,

        events: [...state.events, action.event].sort(
          (left, right) => left.eventId - right.eventId,
        ),
      };
    }

    case "RUN_ERROR_CLEARED":
      if (!matchesScope(state, action.scope)) {
        return state;
      }

      return {
        ...state,
        runError: null,
      };

    case "RUN_CLEARED":
      if (!matchesScope(state, action.scope)) {
        return state;
      }

      return clearRun(state);

    default:
      return state;
  }
}
