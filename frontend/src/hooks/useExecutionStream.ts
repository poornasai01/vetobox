import { useEffect, useState } from "react";

import { ApiError } from "../api/client";

import {
  decodeExecutionEvent,
  decodeStreamSnapshot,
  executionEventTypes,
} from "../api/execution-events";

import {
  hasCompleteReplay,
  MAX_STREAM_RETRIES,
  streamRetryDelay,
} from "../playground/reliability";

import type { useWorkspace } from "./useWorkspace";

type Workspace = ReturnType<typeof useWorkspace>;

type StreamStatus = "idle" | "connecting" | "live" | "closed" | "disconnected";

interface StreamState {
  key: string;
  status: StreamStatus;
}

export function useExecutionStream(workspace: Workspace) {
  const { api, dispatch, state } = workspace;

  const sessionId = workspace.scope?.sessionId;
  const generation = workspace.scope?.generation;
  const runId = state.run?.runId;

  const expiresAt =
    state.run?.status === "AWAITING_APPROVAL"
      ? state.run.pendingApproval?.expiresAt
      : null;

  const [attempt, setAttempt] = useState(0);

  const [connection, setConnection] = useState<StreamState | null>(null);

  const key = `${generation}:${runId}:${attempt}`;

  useEffect(() => {
    if (!sessionId || generation === undefined || !runId) {
      return;
    }

    const scope = { sessionId, generation };
    const selectedRunId = runId;

    let disposed = false;
    let source: EventSource | null = null;
    let retryTimer: number | undefined;
    let refreshController: AbortController | undefined;

    let retries = 0;
    let epoch = 0;

    let contiguousId = 0;
    let snapshotRevision: number | null = null;
    let reconciledRevision: number | null = null;

    function report(status: StreamStatus): void {
      if (!disposed) {
        setConnection({ key, status });
      }
    }

    function current(connectionEpoch: number): boolean {
      return !disposed && epoch === connectionEpoch;
    }

    function closeSource(): void {
      source?.close();
      source = null;
    }

    function maybeReportLive(): void {
      if (
        source &&
        snapshotRevision !== null &&
        reconciledRevision !== null &&
        hasCompleteReplay(
          contiguousId,
          Math.max(snapshotRevision, reconciledRevision),
        )
      ) {
        report("live");
      }
    }

    function scheduleReconnect(): void {
      if (disposed) {
        return;
      }

      if (retries >= MAX_STREAM_RETRIES) {
        report("disconnected");
        return;
      }

      const delay = streamRetryDelay(retries);
      retries += 1;

      report("connecting");

      retryTimer = window.setTimeout(connect, delay);
    }

    async function reconcile(
      connectionEpoch: number,
      disconnected: boolean,
    ): Promise<void> {
      refreshController?.abort();

      const controller = new AbortController();
      refreshController = controller;

      try {
        const latest = await api.getRun(selectedRunId, controller.signal);

        if (!current(connectionEpoch) || controller.signal.aborted) {
          return;
        }

        dispatch({
          type: "RUN_REFRESHED",
          scope,
          run: latest,
        });

        const revision = latest.latestEventId;

        if (revision === undefined) {
          closeSource();
          report("disconnected");
          return;
        }

        reconciledRevision = revision;

        if (disconnected) {
          if (latest.terminal && hasCompleteReplay(contiguousId, revision)) {
            report("closed");
          } else {
            scheduleReconnect();
          }

          return;
        }

        maybeReportLive();
      } catch (error) {
        if (!current(connectionEpoch) || controller.signal.aborted) {
          return;
        }

        if (
          error instanceof ApiError &&
          (error.status === 401 || error.status === 404)
        ) {
          closeSource();
          report("disconnected");
          return;
        }

        if (disconnected) {
          scheduleReconnect();
        } else {
          disconnect(connectionEpoch);
        }
      }
    }

    function disconnect(connectionEpoch: number): void {
      if (!current(connectionEpoch)) {
        return;
      }

      closeSource();

      // Invalidate callbacks from the closed connection.
      epoch += 1;

      report("connecting");

      // Distinguish normal terminal EOF from a network failure
      // using the authoritative REST snapshot.
      void reconcile(epoch, true);
    }

    function connect(): void {
      if (disposed) {
        return;
      }

      closeSource();
      refreshController?.abort();

      const connectionEpoch = ++epoch;

      contiguousId = 0;
      snapshotRevision = null;
      reconciledRevision = null;

      report("connecting");

      // Each reconnect replays from the beginning.
      // The reducer deduplicates already received events.
      const next = new EventSource(api.eventsUrl(selectedRunId));

      source = next;

      next.addEventListener(
        "execution.snapshot",
        (message: MessageEvent<string>) => {
          if (!current(connectionEpoch)) {
            return;
          }

          const snapshot = decodeStreamSnapshot(message.data, selectedRunId);

          if (!snapshot) {
            disconnect(connectionEpoch);
            return;
          }

          snapshotRevision = snapshot.latestEventId;

          void reconcile(connectionEpoch, false);
        },
      );

      for (const eventType of executionEventTypes) {
        next.addEventListener(eventType, (message: MessageEvent<string>) => {
          if (!current(connectionEpoch)) {
            return;
          }

          const event = decodeExecutionEvent(
            message.data,
            eventType,
            selectedRunId,
            message.lastEventId,
          );

          if (
            !event ||
            snapshotRevision === null ||
            event.eventId > contiguousId + 1
          ) {
            disconnect(connectionEpoch);
            return;
          }

          if (event.eventId <= contiguousId) {
            return;
          }

          contiguousId = event.eventId;

          dispatch({
            type: "EVENT_RECEIVED",
            scope,
            event,
          });

          const requiresRefresh =
            event.eventId > snapshotRevision &&
            (eventType === "execution.state_changed" ||
              eventType === "approval.requested" ||
              eventType === "approval.resolved");

          if (requiresRefresh) {
            reconciledRevision = null;

            report("connecting");

            void reconcile(connectionEpoch, false);
          } else {
            maybeReportLive();
          }
        });
      }

      next.onerror = () => {
        disconnect(connectionEpoch);
      };
    }

    connect();

    return () => {
      disposed = true;

      if (retryTimer !== undefined) {
        window.clearTimeout(retryTimer);
      }

      refreshController?.abort();
      closeSource();
    };
  }, [api, dispatch, sessionId, generation, runId, key]);

  // Ask the backend to reconcile expiry once the displayed
  // approval deadline is reached.
  useEffect(() => {
    if (!sessionId || generation === undefined || !runId || !expiresAt) {
      return;
    }

    const deadline = Date.parse(expiresAt);

    if (!Number.isFinite(deadline)) {
      return;
    }

    const scope = { sessionId, generation };
    const controller = new AbortController();

    const timer = window.setTimeout(
      () => {
        void api
          .getRun(runId, controller.signal)
          .then((run) => {
            if (!controller.signal.aborted) {
              dispatch({
                type: "RUN_REFRESHED",
                scope,
                run,
              });
            }
          })
          .catch(() => {
            // Do not fabricate a timed-out execution.
            // Manual refresh remains available.
          });
      },
      Math.max(0, deadline - Date.now()) + 250,
    );

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [api, dispatch, sessionId, generation, runId, expiresAt]);

  const status: StreamStatus =
    !sessionId || !runId
      ? "idle"
      : connection?.key === key
        ? connection.status
        : "connecting";

  function reconnectStream(): void {
    setAttempt((previous) => previous + 1);
  }

  return {
    status,
    reconnectStream,
  };
}
