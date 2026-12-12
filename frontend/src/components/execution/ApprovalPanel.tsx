import { useEffect, useState } from "react";

import {
  Check,
  CheckCircle2,
  Clock3,
  LoaderCircle,
  LockKeyhole,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  X,
  XCircle,
} from "lucide-react";

import { AnimatePresence, motion } from "motion/react";

import type {
  ApprovalDecision,
  ExecutionRun,
  PendingApproval,
} from "../../api/contracts";

import {
  canDecideApproval,
  describeApproval,
  formatCountdown,
  formatRefund,
  remainingApprovalSeconds,
} from "../../playground/approval";

import { Button } from "../ui/Button";
import { EmptyState } from "../ui/EmptyState";

interface ApprovalPanelProps {
  run: ExecutionRun | null;

  busy: boolean;

  synchronized: boolean;

  operation: string | null;

  onDecision: (approvalId: string, decision: ApprovalDecision) => Promise<void>;

  onRefresh: () => Promise<void>;
}

interface ApprovalCardProps extends Omit<ApprovalPanelProps, "run"> {
  run: ExecutionRun;

  approval: PendingApproval;
}

function ApprovalCard({
  run,
  approval,
  busy,
  synchronized,
  operation,
  onDecision,
  onRefresh,
}: ApprovalCardProps) {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 250);

    return () => window.clearInterval(timer);
  }, []);

  const remaining = remainingApprovalSeconds(approval.expiresAt, now);

  const expired = remaining === 0;

  const impact = approval.impact;

  const decisionEnabled =
    !busy && synchronized && canDecideApproval(run, approval.id, now);

  return (
    <motion.div
      className="approval-card"
      initial={{
        opacity: 0,
        y: 8,
        scale: 0.985,
      }}
      animate={{
        opacity: 1,
        y: 0,
        scale: 1,
      }}
      transition={{
        duration: 0.35,
        ease: [0.22, 1, 0.36, 1],
      }}
    >
      <div className="approval-card-heading">
        <div className="approval-shield">
          <ShieldAlert size={24} strokeWidth={1.6} />
        </div>

        <div>
          <div className="approval-eyebrow">Decision required</div>

          <h3>{describeApproval(approval)}</h3>
        </div>
      </div>

      <div className="approval-impact">
        <span className="approval-field-label">Trusted impact</span>

        {impact ? (
          <div className="approval-impact-values">
            {impact.refundCents > 0 && (
              <div>
                <strong>{formatRefund(impact.refundCents)}</strong>

                <span>Requested refund</span>
              </div>
            )}

            {impact.affectedRecordIds.length > 0 && (
              <div>
                <strong>{impact.affectedRecordIds.length}</strong>

                <span>Affected records</span>
              </div>
            )}

            {impact.recipientCount > 0 && (
              <div>
                <strong>{impact.recipientCount}</strong>

                <span>Notification recipients</span>
              </div>
            )}

            {impact.refundCents === 0 &&
              impact.affectedRecordIds.length === 0 &&
              impact.recipientCount === 0 && <p>No nonzero impact reported.</p>}
          </div>
        ) : (
          <p className="approval-warning">
            Trusted impact unavailable. Refresh the run before deciding.
          </p>
        )}
      </div>

      <div className="approval-policy">
        <span className="approval-field-label">Policy and threshold</span>

        <p>{approval.reason ?? "Policy information unavailable."}</p>

        {approval.policyId && <code>{approval.policyId}</code>}
      </div>

      <div className="approval-invocation">
        <span className="approval-field-label">Intercepted connector</span>

        <code className="approval-tool-name">{approval.toolId}</code>
      </div>

      <details className="approval-arguments" open>
        <summary>Canonical invocation arguments</summary>

        <pre tabIndex={0}>{JSON.stringify(approval.arguments, null, 2)}</pre>
      </details>

      {impact && impact.affectedRecordIds.length > 0 && (
        <details className="approval-records">
          <summary>
            Trusted affected record IDs ({impact.affectedRecordIds.length})
          </summary>

          <div className="approval-record-list">
            {impact.affectedRecordIds.map((id) => (
              <code key={id}>{id}</code>
            ))}
          </div>
        </details>
      )}

      <div
        className={`approval-expiry ${
          remaining <= 20 ? "approval-expiry-urgent" : ""
        }`}
      >
        <div>
          <Clock3 size={16} />

          <span>
            {expired ? "Decision window unavailable" : "Approval expires in"}
          </span>
        </div>

        <strong aria-label="Remaining approval time">
          {formatCountdown(remaining)}
        </strong>
      </div>

      {approval.expiresAt && (
        <p className="approval-deadline">
          Deadline: {new Date(approval.expiresAt).toLocaleTimeString()}
        </p>
      )}

      <div className="approval-safety-note">
        <LockKeyhole size={15} strokeWidth={1.8} />

        <span>
          {busy
            ? "Waiting for server confirmation."
            : expired
              ? "Refresh the run to confirm its current state."
              : "The pending mutation has not been executed."}
        </span>
      </div>

      {expired && (
        <p className="approval-warning" role="status">
          The local decision countdown has ended. The server determines the
          final execution status.
        </p>
      )}

      {!synchronized && (
        <p className="approval-warning" role="status">
          Execution state is being reconciled. Decisions remain disabled until
          current server state is confirmed. If necessary, refresh the run or
          reconnect the execution stream.
        </p>
      )}

      <div className="approval-actions">
        <Button
          variant="primary"
          disabled={!decisionEnabled}
          onClick={() => void onDecision(approval.id, "APPROVE")}
        >
          {operation === "approve" ? (
            <LoaderCircle size={16} className="loading-icon" />
          ) : (
            <Check size={17} />
          )}

          {operation === "approve" ? "Approving…" : "Approve"}
        </Button>

        <Button
          variant="danger"
          disabled={!decisionEnabled}
          onClick={() => void onDecision(approval.id, "VETO")}
        >
          {operation === "veto" ? (
            <LoaderCircle size={16} className="loading-icon" />
          ) : (
            <X size={17} />
          )}

          {operation === "veto" ? "Vetoing…" : "Veto"}
        </Button>
      </div>

      <p className="approval-action-description">
        Approve allows the bound operation to proceed. Veto stops the pending
        operation and remaining execution. Earlier committed changes are not
        rolled back.
      </p>

      {!decisionEnabled && !busy && (
        <Button variant="secondary" onClick={() => void onRefresh()}>
          <RefreshCw size={14} />
          Refresh approval
        </Button>
      )}
    </motion.div>
  );
}

function ExecutionOutcome({ run }: { run: ExecutionRun }) {
  const completed = run.status === "COMPLETED";

  const vetoed = run.status === "VETOED";

  const Icon = completed ? CheckCircle2 : vetoed ? ShieldCheck : XCircle;

  const title = completed
    ? "Execution completed"
    : vetoed
      ? "Human veto applied"
      : run.status === "CANCELLED"
        ? "Execution cancelled"
        : run.status === "TIMED_OUT"
          ? "Execution timed out"
          : run.status === "DENIED"
            ? "Execution denied"
            : "Execution failed";

  const description = completed
    ? "The backend confirmed successful completion."
    : vetoed
      ? "The pending operation was blocked and the remaining execution stopped."
      : "The backend confirmed that the execution has ended.";

  return (
    <motion.div
      className={`approval-outcome ${
        completed
          ? "outcome-success"
          : vetoed
            ? "outcome-veto"
            : "outcome-neutral"
      }`}
      initial={{
        opacity: 0,
        y: 6,
        scale: 0.98,
      }}
      animate={{
        opacity: 1,
        y: 0,
        scale: 1,
      }}
      transition={{
        duration: 0.3,
      }}
      role="status"
    >
      <div className="outcome-icon">
        <Icon size={32} strokeWidth={1.5} />
      </div>

      <h3>{title}</h3>

      <p>{description}</p>

      {run.error && <code>{run.error.code}</code>}
    </motion.div>
  );
}

export function ApprovalPanel(props: ApprovalPanelProps) {
  const { run } = props;

  const pending =
    run?.status === "AWAITING_APPROVAL" ? run.pendingApproval : null;

  return (
    <AnimatePresence mode="wait" initial={false}>
      {run && pending ? (
        <ApprovalCard
          key={`${run.runId}:${pending.id}`}
          {...props}
          run={run}
          approval={pending}
        />
      ) : run?.status === "AWAITING_APPROVAL" ? (
        <motion.div
          key={`${run.runId}:missing-approval`}
          className="approval-unavailable"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
        >
          <EmptyState
            icon={ShieldAlert}
            title="Approval details unavailable"
            description="Refresh the execution before submitting a decision."
          />

          <Button disabled={props.busy} onClick={() => void props.onRefresh()}>
            <RefreshCw size={14} />
            Refresh approval
          </Button>
        </motion.div>
      ) : run?.terminal ? (
        <ExecutionOutcome key={`${run.runId}:${run.status}`} run={run} />
      ) : (
        <motion.div
          key="oversight-idle"
          className="oversight-idle"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
        >
          <EmptyState
            icon={ShieldCheck}
            title="No pending approval"
            description="Sensitive operations will appear here when the backend requests a human decision."
          />
        </motion.div>
      )}
    </AnimatePresence>
  );
}
