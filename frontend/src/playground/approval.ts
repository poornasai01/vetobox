import type { ExecutionRun, PendingApproval } from "../api/contracts";

export function remainingApprovalSeconds(
  expiresAt: string | null,
  now: number,
): number {
  if (!expiresAt || !Number.isFinite(now)) {
    return 0;
  }

  const deadline = Date.parse(expiresAt);

  if (!Number.isFinite(deadline)) {
    return 0;
  }

  return Math.max(0, Math.ceil((deadline - now) / 1000));
}

export function formatCountdown(seconds: number): string {
  const remaining = Number.isFinite(seconds)
    ? Math.max(0, Math.floor(seconds))
    : 0;

  const minutes = Math.floor(remaining / 60);

  const remainder = remaining % 60;

  return (
    String(minutes).padStart(2, "0") + ":" + String(remainder).padStart(2, "0")
  );
}

export function canDecideApproval(
  run: ExecutionRun | null,
  approvalId: string,
  now: number,
): boolean {
  const approval = run?.pendingApproval;

  return Boolean(
    run &&
    !run.terminal &&
    run.status === "AWAITING_APPROVAL" &&
    approval &&
    approval.id === approvalId &&
    approval.impact &&
    approval.policyId &&
    approval.reason &&
    remainingApprovalSeconds(approval.expiresAt, now) > 0,
  );
}

const usdFormatter = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
});

export function formatRefund(cents: number): string {
  return usdFormatter.format(cents / 100);
}

export function describeApproval(approval: PendingApproval): string {
  switch (approval.toolId) {
    case "billing.issue_refund":
    case "billing.refund_invoice":
      return "Review refund";

    case "database.delete_records":
      return "Review record deletion";

    case "email.send_bulk_notification":
    case "email.send_notification":
      return "Review customer notification";

    default:
      return "Review sensitive operation";
  }
}
