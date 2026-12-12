import { useCallback, useState } from "react";

import { ArrowLeft, ArrowRight, History, RefreshCw } from "lucide-react";

import type { ApiClient } from "../../api/client";

import type { ExecutionRun } from "../../api/contracts";

import { useWorkspaceQuery } from "../../hooks/useWorkspaceQuery";

import { formatRefund } from "../../playground/approval";

import { Button } from "../ui/Button";
import { EmptyState } from "../ui/EmptyState";
import { GlassPanel } from "../ui/GlassPanel";

import { QueryStatus } from "./QueryStatus";

interface AuditHistoryProps {
  api: ApiClient;

  canOpenRun: (runId: string) => boolean;

  onOpenRun: (run: ExecutionRun) => void;
}

const PAGE_SIZE = 25;

const EVENT_PAGE_SIZE = 100;

function displayStatus(status: string): string {
  return status.replaceAll("_", " ");
}

function displayTime(value: string): string {
  return new Date(value).toLocaleString();
}

function RunDetails({
  api,
  runId,
  canOpenRun,
  onOpenRun,
}: {
  api: ApiClient;
  runId: string;
  canOpenRun: (runId: string) => boolean;
  onOpenRun: (run: ExecutionRun) => void;
}) {
  const [cursorHistory, setCursorHistory] = useState<number[]>([0]);

  const cursor = cursorHistory[cursorHistory.length - 1] ?? 0;

  const loadRun = useCallback(
    async (signal: AbortSignal) => {
      const approvals = await api.listApprovals(runId, signal);

      const run = await api.getRun(runId, signal);

      return { run, approvals };
    },
    [api, runId],
  );

  const loadEvents = useCallback(
    (signal: AbortSignal) =>
      api.getAudit(runId, cursor, EVENT_PAGE_SIZE, signal),
    [api, runId, cursor],
  );

  const details = useWorkspaceQuery(`details:${runId}`, loadRun);

  const audit = useWorkspaceQuery(`audit:${runId}:${cursor}`, loadEvents);

  function refresh(): void {
    details.reload();
    audit.reload();
  }

  const run = details.data?.run;

  return (
    <GlassPanel className="audit-detail-panel">
      <div className="workspace-data-header">
        <div>
          <h2>Execution details</h2>

          <code className="connector-name">{runId}</code>
        </div>

        <Button onClick={refresh}>
          <RefreshCw size={14} />
          Refresh
        </Button>
      </div>

      <QueryStatus
        loading={details.loading}
        error={details.error}
        onRetry={details.reload}
      />

      {run && (
        <>
          <div className="workspace-limit-list">
            <div className="workspace-limit-row">
              <span>Status</span>
              <strong>{displayStatus(run.status)}</strong>
            </div>

            <div className="workspace-limit-row">
              <span>Created</span>
              <strong>{displayTime(run.createdAt)}</strong>
            </div>

            <div className="workspace-limit-row">
              <span>Latest event</span>
              <strong>{run.latestEventId ?? "Unavailable"}</strong>
            </div>

            {run.completedAt && (
              <div className="workspace-limit-row">
                <span>Completed</span>
                <strong>{displayTime(run.completedAt)}</strong>
              </div>
            )}

            {run.error && (
              <div className="workspace-limit-row">
                <span>Outcome code</span>
                <strong>{run.error.code}</strong>
              </div>
            )}
          </div>

          {!run.terminal && (
            <>
              <Button
                variant="primary"
                disabled={!canOpenRun(run.runId)}
                onClick={() => onOpenRun(run)}
              >
                Open live execution
                <ArrowRight size={15} />
              </Button>

              {!canOpenRun(run.runId) && (
                <p className="workspace-data-note">
                  Finish your currently selected execution or recovery operation
                  before opening another active run.
                </p>
              )}
            </>
          )}

          {run.resultMetadata != null && (
            <details className="workspace-details">
              <summary>Persisted result metadata</summary>

              <pre
                tabIndex={0}
                aria-label="Persisted execution result metadata"
              >
                {JSON.stringify(run.resultMetadata, null, 2)}
              </pre>
            </details>
          )}

          <h3 className="workspace-section-title">Approval history</h3>

          {details.data?.approvals.approvals.length === 0 && (
            <p className="workspace-data-note">
              No approval requests recorded.
            </p>
          )}

          <div className="workspace-data-stack">
            {details.data?.approvals.approvals.map((approval) => (
              <article className="workspace-data-card" key={approval.id}>
                <div className="workspace-data-row">
                  <code className="connector-name">{approval.toolId}</code>

                  <span className="panel-status">{approval.status}</span>
                </div>

                <p>{approval.policyId}</p>

                <p>Requested: {displayTime(approval.requestedAt)}</p>

                {approval.resolvedAt && (
                  <p>Resolved: {displayTime(approval.resolvedAt)}</p>
                )}

                <div className="workspace-impact-summary">
                  <span>
                    Refund: {formatRefund(approval.impact.refundCents)}
                  </span>

                  <span>Records: {approval.impact.affectedRecordCount}</span>

                  <span>Recipients: {approval.impact.recipientCount}</span>
                </div>

                {approval.reason && <p>{approval.reason}</p>}

                {approval.arguments !== undefined && (
                  <details className="workspace-details">
                    <summary>Current canonical arguments</summary>

                    <pre
                      tabIndex={0}
                      aria-label={`${approval.toolId} canonical arguments`}
                    >
                      {JSON.stringify(approval.arguments, null, 2)}
                    </pre>
                  </details>
                )}
              </article>
            ))}
          </div>
        </>
      )}

      <h3 className="workspace-section-title">Persisted audit events</h3>

      <QueryStatus
        loading={audit.loading}
        error={audit.error}
        onRetry={audit.reload}
      />

      {audit.data && (
        <>
          {audit.data.events.length === 0 && (
            <p className="workspace-data-note">No additional audit events.</p>
          )}

          <div
            className="audit-event-list"
            role="region"
            tabIndex={0}
            aria-label="Persisted audit events"
          >
            {audit.data.events.map((event) => (
              <details key={event.eventId} className="workspace-details">
                <summary>
                  <span className="audit-event-heading">
                    <span>#{event.eventId}</span>
                    <span>{event.eventType}</span>
                  </span>
                </summary>

                <div className="audit-event-time">
                  {displayTime(event.occurredAt)}
                </div>

                <pre
                  tabIndex={0}
                  aria-label={`Audit event ${event.eventId} payload`}
                >
                  {JSON.stringify(event.payload, null, 2)}
                </pre>
              </details>
            ))}
          </div>

          <div className="workspace-pagination">
            <Button
              disabled={cursorHistory.length <= 1}
              onClick={() =>
                setCursorHistory((previous) => previous.slice(0, -1))
              }
            >
              <ArrowLeft size={14} />
              Previous
            </Button>

            <Button
              disabled={
                audit.data.events.length < EVENT_PAGE_SIZE ||
                audit.data.nextCursor <= cursor
              }
              onClick={() => {
                const nextCursor = audit.data?.nextCursor;

                if (nextCursor !== undefined && nextCursor > cursor) {
                  setCursorHistory((previous) => [...previous, nextCursor]);
                }
              }}
            >
              More events
              <ArrowRight size={14} />
            </Button>
          </div>
        </>
      )}
    </GlassPanel>
  );
}

export function AuditHistory({
  api,
  canOpenRun,
  onOpenRun,
}: AuditHistoryProps) {
  const [offset, setOffset] = useState(0);

  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);

  const load = useCallback(
    (signal: AbortSignal) => api.listRuns(PAGE_SIZE, offset, signal),
    [api, offset],
  );

  const query = useWorkspaceQuery(`history:${offset}`, load);

  return (
    <div className="workspace-data-stack">
      <GlassPanel>
        <div className="workspace-data-header">
          <div>
            <h2>Execution history</h2>

            <p>Inspect persisted runs and human governance decisions.</p>
          </div>

          <Button disabled={query.loading} onClick={query.reload}>
            <RefreshCw size={14} />
            Refresh
          </Button>
        </div>

        <QueryStatus
          loading={query.loading}
          error={query.error}
          onRetry={query.reload}
        />

        {query.data && (
          <>
            {query.data.runs.length === 0 ? (
              <EmptyState
                icon={History}
                title="No executions on this page"
                description="Run a scenario or connect an external agent to create execution history."
              />
            ) : (
              <div className="audit-run-list">
                {query.data.runs.map((run) => (
                  <button
                    key={run.runId}
                    type="button"
                    className={`audit-run-row ${
                      selectedRunId === run.runId ? "audit-run-selected" : ""
                    }`}
                    aria-pressed={selectedRunId === run.runId}
                    onClick={() => setSelectedRunId(run.runId)}
                  >
                    <div>
                      <code>{run.runId.slice(0, 12)}</code>

                      <span>{displayTime(run.createdAt)}</span>
                    </div>

                    <span className="panel-status">
                      {displayStatus(run.status)}
                    </span>

                    <ArrowRight size={15} />
                  </button>
                ))}
              </div>
            )}

            <div className="workspace-pagination">
              <Button
                disabled={offset === 0}
                onClick={() => {
                  setSelectedRunId(null);

                  setOffset((value) => Math.max(0, value - PAGE_SIZE));
                }}
              >
                <ArrowLeft size={14} />
                Previous
              </Button>

              <span className="muted-label">
                Page {Math.floor(offset / PAGE_SIZE) + 1}
              </span>

              <Button
                disabled={!query.data.hasMore || offset + PAGE_SIZE > 10000}
                onClick={() => {
                  setSelectedRunId(null);

                  setOffset((value) => value + PAGE_SIZE);
                }}
              >
                Next
                <ArrowRight size={14} />
              </Button>
            </div>
          </>
        )}
      </GlassPanel>

      {selectedRunId && (
        <RunDetails
          key={selectedRunId}
          api={api}
          runId={selectedRunId}
          canOpenRun={canOpenRun}
          onOpenRun={onOpenRun}
        />
      )}
    </div>
  );
}
