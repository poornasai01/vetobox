import { useCallback } from "react";

import { LockKeyhole, RefreshCw, ShieldCheck } from "lucide-react";

import type { ApiClient } from "../../api/client";

import { useWorkspaceQuery } from "../../hooks/useWorkspaceQuery";

import { formatRefund } from "../../playground/approval";

import { Button } from "../ui/Button";
import { GlassPanel } from "../ui/GlassPanel";

import { QueryStatus } from "./QueryStatus";

interface PoliciesViewProps {
  api: ApiClient;
}

const limitLabels = {
  memoryBytes: "Sandbox memory",
  stackBytes: "Sandbox stack",
  maxScriptBytes: "Maximum script size",
  maxResultBytes: "Maximum result size",
  maxArgumentBytes: "Maximum argument size",
  maxToolCalls: "Tool calls per execution",
  activeExecutionMs: "Active execution time",
  approvalTimeoutMs: "Approval timeout",
  wallTimeMs: "Execution wall time",
  maxConcurrentExecutions: "Global concurrent executions",
  maxConcurrentExecutionsPerSession: "Concurrent executions per session",
  pendingJobsPerBatch: "Pending jobs per batch",
} as const;

function formatLimit(key: string, value: number): string {
  if (key.endsWith("Bytes")) {
    if (value >= 1024 * 1024) {
      return `${value / (1024 * 1024)} MiB`;
    }

    return `${value / 1024} KiB`;
  }

  if (key.endsWith("Ms")) {
    return `${value / 1000} s`;
  }

  return value.toLocaleString();
}

export function PoliciesView({ api }: PoliciesViewProps) {
  const load = useCallback(
    (signal: AbortSignal) => api.getPolicies(signal),
    [api],
  );

  const query = useWorkspaceQuery("policies", load);

  const policies = query.data;

  return (
    <GlassPanel>
      <div className="workspace-data-header">
        <div>
          <h2>Governance policy defaults</h2>

          <p>Server-enforced rules and trusted execution boundaries.</p>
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

      {policies && (
        <>
          <div className="workspace-metrics">
            <div>
              <span>Refund approval above</span>

              <strong>{formatRefund(policies.thresholds.refundCents)}</strong>
            </div>

            <div>
              <span>Update approval above</span>

              <strong>{policies.thresholds.updatedRecords}</strong>

              <span>records</span>
            </div>

            <div>
              <span>Notification approval above</span>

              <strong>{policies.thresholds.notificationRecipients}</strong>

              <span>recipients</span>
            </div>
          </div>

          <div className="workspace-data-grid">
            <section className="workspace-data-card">
              <ShieldCheck size={22} />

              <h3>Read operations</h3>

              <p>
                Allowed when authorized and otherwise valid under the runtime
                rules.
              </p>
            </section>

            <section className="workspace-data-card">
              <LockKeyhole size={22} />

              <h3>Record deletion</h3>

              <p>Every deletion requires human approval.</p>
            </section>

            <section className="workspace-data-card">
              <ShieldCheck size={22} />

              <h3>Cumulative impact</h3>

              <p>
                {policies.rules.cumulativeImpact
                  ? "Enabled. Governance evaluates cumulative impact across an execution."
                  : "Not enabled by the current server configuration."}
              </p>
            </section>
          </div>

          <h3 className="workspace-section-title">Execution resource limits</h3>

          <div className="workspace-limit-list">
            {Object.entries(policies.limits).map(([key, value]) => (
              <div key={key} className="workspace-limit-row">
                <span>
                  {limitLabels[key as keyof typeof limitLabels] ?? key}
                </span>

                <strong>{formatLimit(key, value)}</strong>
              </div>
            ))}
          </div>

          <div className="workspace-data-note">
            Policy configuration is read-only in V1. These values are retrieved
            directly from the backend and enforced independently of the
            frontend.
          </div>
        </>
      )}
    </GlassPanel>
  );
}
