import { EXECUTION_LIMITS } from "../execution/execution-limits.js";

import type {
  PolicyDecision,
  PolicyDecisionType,
  PolicyId,
} from "./policy.types.js";

export interface PolicyAuditRecord {
  readonly sequence: number;

  readonly sessionId: string;

  readonly runId: string;

  readonly toolId: string;

  readonly stage: "dispatch" | "revalidation";

  readonly decision: PolicyDecisionType;

  readonly policyId: PolicyId;

  readonly refundCents: number | null;

  readonly affectedRecordCount: number | null;

  readonly recipientCount: number | null;

  readonly occurredAt: string;
}

export class PolicyAudit {
  readonly #sessionId: string;

  readonly #runId: string;

  readonly #records: PolicyAuditRecord[] = [];

  #sequence = 0;

  constructor(sessionId: string, runId: string) {
    this.#sessionId = sessionId;

    this.#runId = runId;
  }

  record(
    toolId: string,

    stage: PolicyAuditRecord["stage"],

    decision: PolicyDecision,
  ): void {
    const safeToolId =
      typeof toolId === "string" &&
      toolId.length <= 128 &&
      /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/.test(toolId)
        ? toolId
        : "[invalid-tool]";

    const entry: PolicyAuditRecord = Object.freeze({
      sequence: ++this.#sequence,

      sessionId: this.#sessionId,

      runId: this.#runId,

      toolId: safeToolId,

      stage,

      decision: decision.decision,

      policyId: decision.policyId,

      refundCents: decision.impact?.refundCents ?? null,

      affectedRecordCount: decision.impact?.affectedRecordIds.length ?? null,

      recipientCount: decision.impact?.recipientCount ?? null,

      occurredAt: new Date().toISOString(),
    });

    this.#records.push(entry);

    const maxRecords = EXECUTION_LIMITS.maxToolCalls * 4;

    if (this.#records.length > maxRecords) {
      this.#records.shift();
    }
  }

  snapshot(): readonly PolicyAuditRecord[] {
    return Object.freeze([...this.#records]);
  }
}
