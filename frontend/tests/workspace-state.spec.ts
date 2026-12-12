import { describe, expect, it } from "vitest";

import { ApiError } from "../src/api/client";

import type { AuditEvent, ExecutionRun } from "../src/api/contracts";

import {
  getWorkspaceScope,
  initialWorkspaceState,
  workspaceReducer,
} from "../src/state/workspace-state";

const timestamp = "2026-12-12T10:00:00.000Z";

const completedRun: ExecutionRun = {
  runId: "run-1",

  status: "COMPLETED",

  terminal: true,

  createdAt: timestamp,

  startedAt: timestamp,

  completedAt: timestamp,

  result: 42,

  resultAvailable: true,

  error: null,

  pendingApproval: null,
};

function readyState(sessionId = "owner-1") {
  return workspaceReducer(
    initialWorkspaceState,

    {
      type: "SESSION_READY",

      session: { sessionId },
    },
  );
}

function stateWithRun() {
  const state = readyState();

  return workspaceReducer(state, {
    type: "RUN_RECEIVED",

    scope: getWorkspaceScope(state)!,

    run: completedRun,

    code: "return 42;",
  });
}

function event(
  eventId: number,

  runId = "run-1",
): AuditEvent {
  return {
    eventId,

    runId,

    eventType: "execution.state_changed",

    payload: {},

    occurredAt: timestamp,
  };
}

describe("Scoped workspace state", () => {
  it("starts without an authenticated scope", () => {
    expect(initialWorkspaceState.sessionStatus).toBe("loading");

    expect(getWorkspaceScope(initialWorkspaceState)).toBeNull();
  });

  it("establishes an owner-scoped session", () => {
    const state = readyState();

    expect(state.sessionStatus).toBe("ready");

    expect(getWorkspaceScope(state)).toEqual({
      sessionId: "owner-1",

      generation: 1,
    });
  });

  it("stores an authenticated execution response", () => {
    const state = stateWithRun();

    expect(state.run).toEqual(completedRun);

    expect(state.submittedCode).toBe("return 42;");
  });

  it("clears execution state on session expiration", () => {
    const previous = stateWithRun();

    const state = workspaceReducer(previous, {
      type: "SESSION_EXPIRED",
      scope: getWorkspaceScope(previous)!,
    });

    expect(state).toMatchObject({
      sessionStatus: "expired",
      session: null,
      run: null,
      submittedCode: null,
      events: [],
    });

    expect(getWorkspaceScope(state)).toBeNull();
  });

  it("ignores unauthorized responses from an earlier session generation", () => {
    const previous = readyState();

    const current = workspaceReducer(previous, {
      type: "SESSION_READY",
      session: {
        sessionId: "owner-1",
      },
    });

    const updated = workspaceReducer(current, {
      type: "SESSION_EXPIRED",
      scope: getWorkspaceScope(previous)!,
    });

    expect(updated).toBe(current);
    expect(updated.sessionStatus).toBe("ready");
  });

  it("ignores unauthorized responses while reconnecting", () => {
    const previous = readyState();

    const current = workspaceReducer(previous, {
      type: "SESSION_LOADING",
    });

    const updated = workspaceReducer(current, {
      type: "SESSION_EXPIRED",
      scope: getWorkspaceScope(previous)!,
    });

    expect(updated).toBe(current);
    expect(updated.sessionStatus).toBe("loading");
  });

  it("clears execution state when the owner changes", () => {
    const state = workspaceReducer(
      stateWithRun(),

      {
        type: "SESSION_READY",

        session: {
          sessionId: "owner-2",
        },
      },
    );

    expect(state.session?.sessionId).toBe("owner-2");

    expect(state.run).toBeNull();

    expect(state.submittedCode).toBeNull();
  });

  it("ignores late responses belonging to another owner", () => {
    const previous = stateWithRun();

    const current = workspaceReducer(
      previous,

      {
        type: "SESSION_READY",

        session: {
          sessionId: "owner-2",
        },
      },
    );

    const updated = workspaceReducer(
      current,

      {
        type: "RUN_RECEIVED",

        scope: getWorkspaceScope(previous)!,

        run: completedRun,
      },
    );

    expect(updated).toBe(current);
  });

  it("ignores responses from an earlier session generation", () => {
    const previous = readyState();

    const current = workspaceReducer(
      previous,

      {
        type: "SESSION_READY",

        session: {
          sessionId: "owner-1",
        },
      },
    );

    const updated = workspaceReducer(
      current,

      {
        type: "RUN_RECEIVED",

        scope: getWorkspaceScope(previous)!,

        run: completedRun,
      },
    );

    expect(updated).toBe(current);
  });

  it("rejects nonterminal regression after completion", () => {
    const state = stateWithRun();

    const updated = workspaceReducer(
      state,

      {
        type: "RUN_RECEIVED",

        scope: getWorkspaceScope(state)!,

        run: {
          ...completedRun,

          status: "RUNNING",

          terminal: false,

          result: null,

          resultAvailable: false,

          completedAt: null,
        },
      },
    );

    expect(updated).toBe(state);
  });

  it("deduplicates replayed audit events", () => {
    let state = stateWithRun();

    const scope = getWorkspaceScope(state)!;

    for (let index = 0; index < 2; index++) {
      state = workspaceReducer(state, {
        type: "EVENT_RECEIVED",

        scope,

        event: event(1),
      });
    }

    expect(state.events).toHaveLength(1);
  });

  it("orders audit events by server sequence", () => {
    let state = stateWithRun();

    const scope = getWorkspaceScope(state)!;

    for (const id of [3, 1, 2]) {
      state = workspaceReducer(state, {
        type: "EVENT_RECEIVED",

        scope,

        event: event(id),
      });
    }

    expect(state.events.map((item) => item.eventId)).toEqual([1, 2, 3]);
  });

  it("rejects events belonging to another run", () => {
    const state = stateWithRun();

    const updated = workspaceReducer(
      state,

      {
        type: "EVENT_RECEIVED",

        scope: getWorkspaceScope(state)!,

        event: event(1, "run-2"),
      },
    );

    expect(updated).toBe(state);
  });

  it("clears events and code when selecting another run", () => {
    const previous = stateWithRun();

    const scope = getWorkspaceScope(previous)!;

    const withEvents = workspaceReducer(
      previous,

      {
        type: "EVENT_RECEIVED",

        scope,

        event: event(1),
      },
    );

    const updated = workspaceReducer(
      withEvents,

      {
        type: "RUN_RECEIVED",

        scope,

        run: {
          ...completedRun,

          runId: "run-2",
        },
      },
    );

    expect(updated.events).toEqual([]);

    expect(updated.submittedCode).toBeNull();
  });

  it("represents network bootstrap failure as offline", () => {
    const updated = workspaceReducer(
      initialWorkspaceState,

      {
        type: "SESSION_FAILED",

        error: new ApiError(
          0,

          "NETWORK_ERROR",

          "Server unavailable.",
        ),
      },
    );

    expect(updated.sessionStatus).toBe("offline");
  });

  it("distinguishes server errors from offline state", () => {
    const updated = workspaceReducer(
      initialWorkspaceState,

      {
        type: "SESSION_FAILED",

        error: new ApiError(
          503,

          "SERVICE_UNAVAILABLE",

          "Service unavailable.",
        ),
      },
    );

    expect(updated.sessionStatus).toBe("error");
  });

  it("stores scoped run errors", () => {
    const state = readyState();

    const error = new ApiError(
      400,

      "INVALID_INPUT",

      "Invalid script.",
    );

    const updated = workspaceReducer(
      state,

      {
        type: "RUN_ERROR",

        scope: getWorkspaceScope(state)!,

        error,
      },
    );

    expect(updated.runError).toBe(error);
  });

  it("clears the selected run without losing authentication", () => {
    const state = stateWithRun();

    const updated = workspaceReducer(
      state,

      {
        type: "RUN_CLEARED",

        scope: getWorkspaceScope(state)!,
      },
    );

    expect(updated.run).toBeNull();

    expect(updated.submittedCode).toBeNull();

    expect(updated.sessionStatus).toBe("ready");

    expect(updated.session).toEqual(state.session);
  });

  it("rejects stream refreshes for a different run", () => {
    const state = stateWithRun();

    const updated = workspaceReducer(state, {
      type: "RUN_REFRESHED",

      scope: getWorkspaceScope(state)!,

      run: {
        ...completedRun,
        runId: "run-2",
      },
    });

    expect(updated).toBe(state);
  });

  it("preserves available raw results during historical refresh", () => {
    const state = stateWithRun();

    const updated = workspaceReducer(state, {
      type: "RUN_REFRESHED",

      scope: getWorkspaceScope(state)!,

      run: {
        ...completedRun,

        result: null,

        resultAvailable: false,

        resultMetadata: {
          type: "number",
        },
      },
    });

    expect(updated).toBe(state);

    expect(updated.run?.result).toBe(42);

    expect(updated.run?.resultAvailable).toBe(true);
  });

  it("ignores stream refreshes from an expired session generation", () => {
    const previous = stateWithRun();

    const scope = getWorkspaceScope(previous)!;

    const current = workspaceReducer(previous, {
      type: "SESSION_EXPIRED",
      scope,
    });

    const updated = workspaceReducer(current, {
      type: "RUN_REFRESHED",
      scope,
      run: completedRun,
    });

    expect(updated).toBe(current);

    expect(updated.run).toBeNull();
  });

  it("restores an authenticated execution during session bootstrap", () => {
    const recovered = {
      ...completedRun,
      latestEventId: 12,
      status: "AWAITING_APPROVAL" as const,
      terminal: false,
      result: null,
      resultAvailable: false,
      completedAt: null,
    };

    const state = workspaceReducer(initialWorkspaceState, {
      type: "SESSION_READY",
      session: {
        sessionId: "owner-1",
      },
      recoveredRun: recovered,
    });

    expect(state.run).toEqual(recovered);
    expect(state.submittedCode).toBeNull();
    expect(state.events).toEqual([]);
    expect(state.sessionStatus).toBe("ready");
  });

  it("rejects an older nonterminal execution snapshot", () => {
    const state = readyState();
    const scope = getWorkspaceScope(state)!;

    const pending = {
      ...completedRun,
      latestEventId: 12,
      status: "AWAITING_APPROVAL" as const,
      terminal: false,
      result: null,
      resultAvailable: false,
      completedAt: null,
    };

    const current = workspaceReducer(state, {
      type: "RUN_RECEIVED",
      scope,
      run: pending,
    });

    const updated = workspaceReducer(current, {
      type: "RUN_REFRESHED",
      scope,
      run: {
        ...pending,
        status: "RUNNING",
        latestEventId: 10,
      },
    });

    expect(updated).toBe(current);
  });

  it("rejects a snapshot older than received audit events", () => {
    const state = readyState();
    const scope = getWorkspaceScope(state)!;

    const pending = {
      ...completedRun,
      latestEventId: 12,
      status: "AWAITING_APPROVAL" as const,
      terminal: false,
      result: null,
      resultAvailable: false,
      completedAt: null,
    };

    const selected = workspaceReducer(state, {
      type: "RUN_RECEIVED",
      scope,
      run: pending,
    });

    const withEvent = workspaceReducer(selected, {
      type: "EVENT_RECEIVED",
      scope,
      event: event(13),
    });

    const updated = workspaceReducer(withEvent, {
      type: "RUN_REFRESHED",
      scope,
      run: pending,
    });

    expect(updated).toBe(withEvent);
  });

  it("accepts a newer execution revision", () => {
    const state = readyState();
    const scope = getWorkspaceScope(state)!;

    const current = workspaceReducer(state, {
      type: "RUN_RECEIVED",
      scope,
      run: {
        ...completedRun,
        latestEventId: 12,
        status: "AWAITING_APPROVAL",
        terminal: false,
        result: null,
        resultAvailable: false,
        completedAt: null,
      },
    });

    const updated = workspaceReducer(current, {
      type: "RUN_REFRESHED",
      scope,
      run: {
        ...completedRun,
        latestEventId: 18,
      },
    });

    expect(updated.run?.status).toBe("COMPLETED");
    expect(updated.run?.latestEventId).toBe(18);
  });

  it("rejects conflicting terminal execution states", () => {
    const state = stateWithRun();

    const updated = workspaceReducer(state, {
      type: "RUN_REFRESHED",
      scope: getWorkspaceScope(state)!,
      run: {
        ...completedRun,
        status: "VETOED",
        result: null,
        resultAvailable: false,
        error: {
          code: "HUMAN_VETO",
        },
      },
    });

    expect(updated).toBe(state);
  });

  it("rejects unversioned snapshots after observing a revision", () => {
    const state = readyState();
    const scope = getWorkspaceScope(state)!;

    const current = workspaceReducer(state, {
      type: "RUN_RECEIVED",
      scope,
      run: {
        ...completedRun,
        latestEventId: 18,
      },
    });

    const updated = workspaceReducer(current, {
      type: "RUN_REFRESHED",
      scope,
      run: completedRun,
    });

    expect(updated).toBe(current);
  });

  it("clears an operation error within the current session scope", () => {
    const state = readyState();
    const scope = getWorkspaceScope(state)!;

    const failed = workspaceReducer(state, {
      type: "RUN_ERROR",
      scope,
      error: new ApiError(0, "NETWORK_ERROR", "Connection interrupted."),
    });

    const updated = workspaceReducer(failed, {
      type: "RUN_ERROR_CLEARED",
      scope,
    });

    expect(updated.runError).toBeNull();
    expect(updated.sessionStatus).toBe("ready");
  });
});
