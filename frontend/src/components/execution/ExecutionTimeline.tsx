import {
  Activity,
  CheckCircle2,
  Circle,
  CirclePause,
  Database,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  XCircle,
} from "lucide-react";

import { motion } from "motion/react";

import type { AuditEvent, ExecutionRun } from "../../api/contracts";

import {
  isPendingInvocation,
  readEventPayload,
} from "../../api/execution-events";

import { Button } from "../ui/Button";

import { useEffect, useRef } from "react";

interface ExecutionTimelineProps {
  run: ExecutionRun;

  events: AuditEvent[];

  connection: "idle" | "connecting" | "live" | "closed" | "disconnected";

  onReconnect: () => void;
}

function eventPresentation(event: AuditEvent) {
  const payload = readEventPayload(event);

  const tool = typeof payload.toolId === "string" ? payload.toolId : "";

  switch (event.eventType) {
    case "execution.state_changed":
      return {
        icon: Activity,
        tone: "neutral",
        title: "Execution state changed",
        detail: String(payload.status ?? "").replaceAll("_", " "),
      };

    case "tool.called":
      return {
        icon: Circle,
        tone: "neutral",
        title: "Tool invoked",
        detail: tool,
      };

    case "tool.completed":
      return {
        icon: CheckCircle2,
        tone: "success",
        title: "Tool completed",
        detail: tool,
      };

    case "policy.evaluated":
      return {
        icon: payload.decision === "ALLOW" ? ShieldCheck : ShieldAlert,

        tone:
          payload.decision === "ALLOW"
            ? "success"
            : payload.decision === "DENY"
              ? "danger"
              : "warning",

        title: "Policy evaluated",

        detail: `${tool} · ${String(payload.decision ?? "").replaceAll(
          "_",
          " ",
        )}`,
      };

    case "approval.requested":
      return {
        icon: CirclePause,
        tone: "warning",
        title: "Approval requested",
        detail: tool,
      };

    case "approval.resolved":
      return {
        icon: payload.status === "APPROVED" ? CheckCircle2 : XCircle,

        tone: payload.status === "APPROVED" ? "success" : "neutral",

        title: "Approval resolved",

        detail: String(payload.status ?? ""),
      };

    case "mutation.committed":
      return {
        icon: Database,
        tone: "success",
        title: "Mutation committed",
        detail: tool,
      };

    case "tool.blocked":
      return {
        icon: XCircle,
        tone: "danger",
        title: "Tool blocked",
        detail: tool,
      };

    default:
      return {
        icon: Activity,
        tone: "neutral",
        title: event.eventType,
        detail: "",
      };
  }
}

const connectionLabels = {
  idle: "Idle",
  connecting: "Synchronizing",
  live: "Live events",
  closed: "Stream ended",
  disconnected: "Disconnected",
} as const;

export function ExecutionTimeline({
  run,
  events,
  connection,
  onReconnect,
}: ExecutionTimelineProps) {
  const listRef = useRef<HTMLOListElement>(null);

  const pendingEventId = events.find((event) =>
    isPendingInvocation(event, run),
  )?.eventId;

  useEffect(() => {
    if (pendingEventId === undefined) {
      return;
    }

    const list = listRef.current;

    const pending = list?.querySelector(".event-pending");

    if (!list || !pending) {
      return;
    }

    const containerBounds = list.getBoundingClientRect();

    const pendingBounds = pending.getBoundingClientRect();

    const offset = pendingBounds.top - containerBounds.top;

    const target =
      list.scrollTop +
      offset -
      list.clientHeight / 2 +
      pendingBounds.height / 2;

    const reducedMotion = window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    ).matches;

    list.scrollTo({
      top: Math.max(0, target),

      behavior: reducedMotion ? "auto" : "smooth",
    });
  }, [run.runId, pendingEventId]);
  return (
    <div className="execution-events">
      <div className="event-stream-header">
        <span className={`stream-state stream-${connection}`} role="status">
          <span className="stream-dot" />

          {connectionLabels[connection]}
        </span>

        <span className="muted-label">{events.length} events</span>
      </div>

      {connection === "connecting" && (
        <p className="timeline-empty" role="status">
          Retrieving the current execution and replaying server events…
        </p>
      )}

      {connection === "disconnected" && (
        <div className="stream-notice">
          <p>
            Live updates are unavailable. Previously received events are
            retained. Reconnect to retrieve the current server state before
            making a decision.
          </p>

          <Button onClick={onReconnect}>
            <RefreshCw size={14} />
            Reconnect stream
          </Button>
        </div>
      )}

      {events.length === 0 ? (
        <p className="timeline-empty">Waiting for execution events…</p>
      ) : (
        <ol
          ref={listRef}
          className="event-list"
          tabIndex={0}
          aria-label="Execution events"
          aria-live="polite"
        >
          {events.map((event) => {
            const presentation = eventPresentation(event);

            const Icon = presentation.icon;

            const pending = isPendingInvocation(event, run);

            return (
              <motion.li
                key={event.eventId}
                className={`event-row tone-${presentation.tone} ${
                  pending ? "event-pending" : ""
                }`}
                initial={{
                  opacity: 0,
                  x: -6,
                }}
                animate={{
                  opacity: 1,
                  x: 0,
                }}
                transition={{
                  duration: 0.25,
                  ease: "easeOut",
                }}
              >
                <span className="event-icon">
                  <Icon size={15} strokeWidth={1.8} />
                </span>

                <div className="event-copy">
                  <strong>{presentation.title}</strong>

                  <span className="event-detail">{presentation.detail}</span>

                  {pending && (
                    <span className="event-pending-label">
                      Pending invocation
                    </span>
                  )}
                </div>

                <span className="event-sequence" title={event.occurredAt}>
                  #{event.eventId}
                </span>
              </motion.li>
            );
          })}
        </ol>
      )}
    </div>
  );
}
