import { randomUUID } from "node:crypto";

import { performance } from "node:perf_hooks";

import { z } from "zod";

import { EXECUTION_LIMITS } from "../execution/execution-limits.js";

import type { JsonValue } from "../execution/execution.types.js";

import {
  PolicyDecisionType,
  PolicyId,
  type ApprovalPolicyDecision,
  type TrustedImpact,
} from "./policy.types.js";

import {
  ApprovalDecision,
  ApprovalStatus,
  type ApprovalIdentity,
  type ApprovalResolution,
  type BoundApproval,
  type ImmutableJsonValue,
  type ResolveApprovalInput,
} from "./approval.types.js";

export interface ApprovalClock {
  readonly now: () => number;

  readonly monotonicNow: () => number;
}

const systemClock: ApprovalClock = {
  now: () => Date.now(),

  monotonicNow: () => performance.now(),
};

const impactSchema = z.strictObject({
  refundCents: z.number().int().nonnegative(),

  affectedRecordIds: z.array(z.string().min(1).max(128)).max(100),

  recipientCount: z.number().int().min(0).max(100),
});

function freezeJson(value: JsonValue): ImmutableJsonValue {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) {
      freezeJson(child);
    }

    Object.freeze(value);
  }

  return value;
}

function freezeImpact(impact: TrustedImpact): TrustedImpact {
  const parsed = impactSchema.parse(impact);

  if (
    new Set(parsed.affectedRecordIds).size !== parsed.affectedRecordIds.length
  ) {
    throw new Error("Invalid approval impact");
  }

  return Object.freeze({
    refundCents: parsed.refundCents,

    affectedRecordIds: Object.freeze([...parsed.affectedRecordIds]),

    recipientCount: parsed.recipientCount,
  });
}

export class ApprovalBinding {
  readonly #clock: ApprovalClock;

  readonly #expiresAtMonotonic: number;

  readonly #canonicalArguments: JsonValue;

  #approval: BoundApproval;

  constructor(
    identity: ApprovalIdentity,

    toolId: string,

    decision: ApprovalPolicyDecision,

    ttlMs: number = EXECUTION_LIMITS.approvalTimeoutMs,

    clock: ApprovalClock = systemClock,
  ) {
    if (
      typeof identity.sessionId !== "string" ||
      identity.sessionId.trim().length === 0 ||
      typeof identity.runId !== "string" ||
      identity.runId.trim().length === 0
    ) {
      throw new Error("Invalid approval identity");
    }

    if (
      typeof toolId !== "string" ||
      toolId.length > 128 ||
      !/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/.test(toolId)
    ) {
      throw new Error("Invalid approval tool identifier");
    }

    if (decision.decision !== PolicyDecisionType.REQUIRE_APPROVAL) {
      throw new Error("An approval-required policy decision is necessary");
    }

    if (
      !Object.values(PolicyId).includes(decision.policyId) ||
      typeof decision.reason !== "string" ||
      decision.reason.trim().length === 0 ||
      decision.reason.length > 1000
    ) {
      throw new Error("Invalid approval policy metadata");
    }

    if (
      !Number.isSafeInteger(ttlMs) ||
      ttlMs <= 0 ||
      ttlMs > EXECUTION_LIMITS.approvalTimeoutMs
    ) {
      throw new Error("Invalid approval expiry");
    }

    this.#clock = clock;

    const requestedAt = clock.now();

    const monotonicNow = clock.monotonicNow();

    if (!Number.isFinite(requestedAt) || !Number.isFinite(monotonicNow)) {
      throw new Error("Invalid approval clock");
    }

    this.#expiresAtMonotonic = monotonicNow + ttlMs;

    this.#canonicalArguments = z.json().parse(decision.canonicalArguments);

    const publicArguments = freezeJson(
      structuredClone(this.#canonicalArguments),
    );

    const impact = freezeImpact(decision.impact);

    this.#approval = Object.freeze({
      id: randomUUID(),

      sessionId: identity.sessionId,

      runId: identity.runId,

      toolId,

      arguments: publicArguments,

      policyId: decision.policyId,

      reason: decision.reason,

      impact,

      requestedAt: new Date(requestedAt).toISOString(),

      expiresAt: new Date(requestedAt + ttlMs).toISOString(),

      status: ApprovalStatus.PENDING,

      resolvedAt: null,
    });
  }

  snapshot(): BoundApproval {
    this.expireIfNecessary();

    return this.#approval;
  }

  belongsTo(identity: ApprovalIdentity): boolean {
    return (
      this.#approval.sessionId === identity.sessionId &&
      this.#approval.runId === identity.runId
    );
  }

  expireIfNecessary(): boolean {
    if (this.#approval.status !== ApprovalStatus.PENDING) {
      return false;
    }

    const now = this.#clock.monotonicNow();

    if (Number.isFinite(now) && now < this.#expiresAtMonotonic) {
      return false;
    }

    this.#transition(ApprovalStatus.EXPIRED);

    return true;
  }

  resolve(input: ResolveApprovalInput): ApprovalResolution | null {
    if (!this.belongsTo(input) || input.approvalId !== this.#approval.id) {
      return null;
    }

    if (
      input.decision !== ApprovalDecision.APPROVE &&
      input.decision !== ApprovalDecision.VETO
    ) {
      return null;
    }

    this.expireIfNecessary();

    if (this.#approval.status !== ApprovalStatus.PENDING) {
      return null;
    }

    if (input.decision === ApprovalDecision.VETO) {
      this.#transition(ApprovalStatus.VETOED);

      return {
        status: ApprovalStatus.VETOED,

        approval: this.#approval,
      };
    }

    const canonicalArguments = structuredClone(this.#canonicalArguments);

    // Consume the approval before returning
    // authorization to the dispatcher.
    this.#transition(ApprovalStatus.APPROVED);

    return {
      status: ApprovalStatus.APPROVED,

      approval: this.#approval,

      invocation: {
        approvalId: this.#approval.id,

        sessionId: this.#approval.sessionId,

        runId: this.#approval.runId,

        toolId: this.#approval.toolId,

        canonicalArguments,

        policyId: this.#approval.policyId,

        impact: this.#approval.impact,
      },
    };
  }

  cancel(identity: ApprovalIdentity): boolean {
    if (!this.belongsTo(identity)) {
      return false;
    }

    this.expireIfNecessary();

    if (this.#approval.status !== ApprovalStatus.PENDING) {
      return false;
    }

    this.#transition(ApprovalStatus.CANCELLED);

    return true;
  }

  #transition(
    status: Exclude<ApprovalStatus, typeof ApprovalStatus.PENDING>,
  ): void {
    if (this.#approval.status !== ApprovalStatus.PENDING) {
      throw new Error("Approval has already been resolved");
    }

    const resolvedAt = new Date(this.#clock.now()).toISOString();

    this.#approval = Object.freeze({
      ...this.#approval,

      status,

      resolvedAt,
    });
  }
}
