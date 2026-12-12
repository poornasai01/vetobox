import type { TrustedImpact } from "./policy.types.js";

import { MutationOperation, POLICY_THRESHOLDS } from "./policy-rules.js";

export interface RunImpactBudgetSnapshot {
  readonly refundCents: number;

  readonly updatedRecords: number;

  readonly deletedRecords: number;

  readonly notificationRecipients: number;
}

function safeAdd(
  current: number,

  increment: number,
): number {
  if (
    !Number.isSafeInteger(current) ||
    current < 0 ||
    !Number.isSafeInteger(increment) ||
    increment < 0
  ) {
    throw new Error("Invalid cumulative impact");
  }

  const result = current + increment;

  if (!Number.isSafeInteger(result)) {
    throw new Error("Cumulative impact overflow");
  }

  return result;
}

export class RunImpactBudget {
  readonly #sessionId: string;

  readonly #runId: string;

  #refundCents = 0;

  #updatedRecords = 0;

  #deletedRecords = 0;

  #notificationRecipients = 0;

  constructor(
    sessionId: string,

    runId: string,
  ) {
    if (
      typeof sessionId !== "string" ||
      sessionId.trim().length === 0 ||
      typeof runId !== "string" ||
      runId.trim().length === 0
    ) {
      throw new Error("Invalid execution budget identity");
    }

    this.#sessionId = sessionId;

    this.#runId = runId;
  }

  belongsTo(
    sessionId: string,

    runId: string,
  ): boolean {
    return this.#sessionId === sessionId && this.#runId === runId;
  }

  snapshot(): RunImpactBudgetSnapshot {
    return Object.freeze({
      refundCents: this.#refundCents,

      updatedRecords: this.#updatedRecords,

      deletedRecords: this.#deletedRecords,

      notificationRecipients: this.#notificationRecipients,
    });
  }

  project(
    operation: MutationOperation,

    impact: TrustedImpact,
  ): RunImpactBudgetSnapshot {
    const next = {
      ...this.snapshot(),
    };

    switch (operation) {
      case MutationOperation.REFUND:
        next.refundCents = safeAdd(
          next.refundCents,

          impact.refundCents,
        );
        break;

      case MutationOperation.UPDATE:
        next.updatedRecords = safeAdd(
          next.updatedRecords,

          impact.affectedRecordIds.length,
        );
        break;

      case MutationOperation.DELETE:
        next.deletedRecords = safeAdd(
          next.deletedRecords,

          impact.affectedRecordIds.length,
        );
        break;

      case MutationOperation.NOTIFY:
      case MutationOperation.LEGACY_NOTIFY:
        next.notificationRecipients = safeAdd(
          next.notificationRecipients,

          impact.recipientCount,
        );
        break;

      default:
        throw new Error("Unsupported budget operation");
    }

    return Object.freeze(next);
  }

  requiresApproval(
    operation: MutationOperation,

    impact: TrustedImpact,
  ): boolean {
    const projected = this.project(
      operation,

      impact,
    );

    switch (operation) {
      case MutationOperation.REFUND:
        return projected.refundCents > POLICY_THRESHOLDS.refundCents;

      case MutationOperation.UPDATE:
        return projected.updatedRecords > POLICY_THRESHOLDS.updatedRecords;

      case MutationOperation.DELETE:
        return true;

      case MutationOperation.NOTIFY:
      case MutationOperation.LEGACY_NOTIFY:
        return (
          projected.notificationRecipients >
          POLICY_THRESHOLDS.notificationRecipients
        );

      default:
        throw new Error("Unsupported budget operation");
    }
  }

  recordExecuted(
    operation: MutationOperation,

    impact: TrustedImpact,
  ): RunImpactBudgetSnapshot {
    const next = this.project(
      operation,

      impact,
    );

    this.#refundCents = next.refundCents;

    this.#updatedRecords = next.updatedRecords;

    this.#deletedRecords = next.deletedRecords;

    this.#notificationRecipients = next.notificationRecipients;

    return this.snapshot();
  }
}
