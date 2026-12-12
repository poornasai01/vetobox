import { performance } from "node:perf_hooks";

import { isDeepStrictEqual } from "node:util";

import { EXECUTION_LIMITS } from "../execution/execution-limits.js";

import { MockToolRegistry } from "../tools/mock-tool-registry.js";

import { EnterpriseFixtureStore } from "../tools/fixtures/enterprise-fixture-store.js";

import { ToolRisk } from "../tools/tool-definition.types.js";

import { PolicyEvaluator } from "./policy-evaluator.js";

import { PolicyAudit, type PolicyAuditRecord } from "./policy-audit.js";

import {
  RunImpactBudget,
  type RunImpactBudgetSnapshot,
} from "./run-impact-budget.js";

import { resolveMutationOperation } from "./policy-rules.js";

import {
  PolicyDecisionType,
  PolicyId,
  type AllowedPolicyDecision,
  type ApprovalPolicyDecision,
  type PolicyContext,
  type PolicyRequest,
} from "./policy.types.js";

import { ApprovalBinding, type ApprovalClock } from "./approval-binding.js";

import {
  ApprovalStatus,
  type ApprovalIdentity,
  type BoundApproval,
  type ResolveApprovalInput,
} from "./approval.types.js";

import {
  DispatcherLifecycle,
  DispatchStatus,
  type DispatcherLifecycleSnapshot,
  type DispatchResult,
} from "./dispatch.types.js";

const systemClock: ApprovalClock = {
  now: () => Date.now(),

  monotonicNow: () => performance.now(),
};

export interface GovernedDispatcherOptions extends ApprovalIdentity {
  readonly store?: EnterpriseFixtureStore;

  readonly registry?: MockToolRegistry;

  readonly allowedToolIds: ReadonlySet<string>;

  readonly approvalTtlMs?: number;

  readonly wallTimeMs?: number;

  readonly clock?: ApprovalClock;
}

type TerminalLifecycle = Exclude<
  DispatcherLifecycle,
  typeof DispatcherLifecycle.ACTIVE
>;

export class GovernedToolDispatcher {
  readonly #registry: MockToolRegistry;

  readonly #evaluator: PolicyEvaluator;

  readonly #budget: RunImpactBudget;

  readonly #audit: PolicyAudit;

  readonly #allowedToolIds: Set<string>;

  readonly #context: PolicyContext;

  readonly #approvalTtlMs: number;

  readonly #clock: ApprovalClock;

  readonly #wallDeadline: number;

  #pending: ApprovalBinding | null = null;

  #terminalApproval: BoundApproval | null = null;

  #busy = false;

  #state: DispatcherLifecycle = DispatcherLifecycle.ACTIVE;

  constructor(options: GovernedDispatcherOptions) {
    this.#budget = new RunImpactBudget(
      options.sessionId,

      options.runId,
    );

    this.#audit = new PolicyAudit(options.sessionId, options.runId);

    this.#approvalTtlMs =
      options.approvalTtlMs ?? EXECUTION_LIMITS.approvalTimeoutMs;

    if (
      !Number.isSafeInteger(this.#approvalTtlMs) ||
      this.#approvalTtlMs <= 0 ||
      this.#approvalTtlMs > EXECUTION_LIMITS.approvalTimeoutMs
    ) {
      throw new Error("Invalid dispatcher approval TTL");
    }

    const wallTimeMs = options.wallTimeMs ?? EXECUTION_LIMITS.wallTimeMs;

    if (
      !Number.isSafeInteger(wallTimeMs) ||
      wallTimeMs <= 0 ||
      wallTimeMs > EXECUTION_LIMITS.wallTimeMs
    ) {
      throw new Error("Invalid dispatcher wall time");
    }

    this.#clock = options.clock ?? systemClock;

    const startedAt = this.#clock.monotonicNow();

    if (!Number.isFinite(startedAt)) {
      throw new Error("Invalid dispatcher clock");
    }

    this.#wallDeadline = startedAt + wallTimeMs;

    if ((options.registry === undefined) === (options.store === undefined)) {
      throw new Error(
        "Exactly one dispatcher registry or fixture store is required",
      );
    }

    this.#registry = options.registry ?? new MockToolRegistry(options.store!);

    this.#allowedToolIds = new Set(options.allowedToolIds);

    this.#context = {
      sessionId: options.sessionId,

      runId: options.runId,

      allowedToolIds: this.#allowedToolIds,

      budget: this.#budget,
    };

    this.#evaluator = new PolicyEvaluator(
      this.#registry,

      this.#registry.createImpactResolver(),
    );
  }

  get active(): boolean {
    return this.#state === DispatcherLifecycle.ACTIVE;
  }

  get pendingApproval(): BoundApproval | null {
    this.checkExpiry();

    if (!this.active || !this.#pending) {
      return null;
    }

    const approval = this.#pending.snapshot();

    if (approval.status === ApprovalStatus.EXPIRED) {
      this.#terminate(
        DispatcherLifecycle.EXPIRED,

        approval,
      );

      return null;
    }

    return approval;
  }

  get remainingWallTimeMs(): number {
    const now = this.#clock.monotonicNow();

    if (!Number.isFinite(now)) {
      return 0;
    }

    return Math.max(
      0,

      this.#wallDeadline - now,
    );
  }

  lifecycleSnapshot(): DispatcherLifecycleSnapshot {
    this.checkExpiry();

    return Object.freeze({
      state: this.#state,

      sessionId: this.#context.sessionId,

      runId: this.#context.runId,

      terminalApproval: this.#terminalApproval,
    });
  }

  budgetSnapshot(): RunImpactBudgetSnapshot {
    return this.#budget.snapshot();
  }

  policyAuditSnapshot(): readonly PolicyAuditRecord[] {
    return this.#audit.snapshot();
  }

  checkExpiry(): boolean {
    if (!this.active || this.#busy) {
      return false;
    }

    return this.#enforceDeadline();
  }

  setToolEnabled(
    toolId: string,

    enabled: boolean,
  ): void {
    this.checkExpiry();

    if (this.#busy || !this.active) {
      throw new Error("Dispatcher is unavailable");
    }

    this.#registry.setEnabled(
      toolId,

      enabled,
    );
  }

  revokeTool(toolId: string): void {
    this.checkExpiry();

    if (this.#busy || !this.active) {
      throw new Error("Dispatcher is unavailable");
    }

    this.#allowedToolIds.delete(toolId);
  }

  dispatch(request: PolicyRequest): DispatchResult {
    if (!this.active) {
      return this.#blocked();
    }

    if (this.#busy) {
      return {
        status: DispatchStatus.BLOCKED,

        reason: "Another tool invocation is being processed.",
      };
    }

    this.#busy = true;

    try {
      if (this.#enforceDeadline()) {
        return this.#deadlineResult();
      }

      if (this.#pending) {
        return {
          status: DispatchStatus.BLOCKED,

          reason: "A tool invocation is awaiting human approval.",
        };
      }

      const decision = this.#evaluator.evaluate(
        request,

        this.#context,
      );

      this.#audit.record(
        request.toolId,

        "dispatch",

        decision,
      );

      this.#registry.recordPolicyEvaluation(
        request.toolId,
        "dispatch",
        decision,
      );

      if (this.#enforceDeadline()) {
        return this.#deadlineResult();
      }

      switch (decision.decision) {
        case PolicyDecisionType.DENY:
          this.#terminate(DispatcherLifecycle.DENIED);

          return {
            status: DispatchStatus.DENIED,

            policyId: decision.policyId,

            reason: decision.reason,
          };

        case PolicyDecisionType.REQUIRE_APPROVAL:
          return this.#requestApproval(
            request.toolId,

            decision,
          );

        case PolicyDecisionType.ALLOW:
          return this.#execute(
            request.toolId,

            decision,

            null,
          );
      }
    } catch {
      return this.#fail("Governed dispatch could not be completed safely.");
    } finally {
      this.#busy = false;
    }
  }

  resolveApproval(input: ResolveApprovalInput): DispatchResult {
    if (!this.active || this.#busy) {
      return this.#blocked();
    }

    this.#busy = true;

    try {
      const binding = this.#pending;

      if (!binding || !binding.belongsTo(input)) {
        return this.#invalidDecision();
      }

      const before = binding.snapshot();

      if (before.id !== input.approvalId) {
        return this.#invalidDecision();
      }

      if (this.#enforceDeadline()) {
        return this.#deadlineResult();
      }

      const resolution = binding.resolve(input);

      if (!resolution) {
        if (this.#enforceDeadline()) {
          return this.#deadlineResult();
        }

        return this.#invalidDecision();
      }

      this.#pending = null;

      if (resolution.status === ApprovalStatus.VETOED) {
        this.#terminate(
          DispatcherLifecycle.VETOED,

          resolution.approval,
        );

        return {
          status: DispatchStatus.VETOED,

          approval: resolution.approval,
        };
      }

      const invocation = resolution.invocation;

      this.#registry.recordApprovalAccepted(resolution.approval);

      if (this.#enforceDeadline()) {
        return this.#deadlineResult();
      }

      const current = this.#evaluator.evaluate(
        {
          toolId: invocation.toolId,

          arguments: invocation.canonicalArguments,
        },

        this.#context,
      );

      this.#audit.record(
        invocation.toolId,

        "revalidation",

        current,
      );

      this.#registry.recordPolicyEvaluation(
        invocation.toolId,
        "revalidation",
        current,
      );

      if (this.#enforceDeadline()) {
        return this.#deadlineResult();
      }

      if (current.decision === PolicyDecisionType.DENY) {
        this.#terminate(
          DispatcherLifecycle.DENIED,

          resolution.approval,
        );

        return {
          status: DispatchStatus.DENIED,

          policyId: current.policyId,

          reason: current.reason,
        };
      }

      const bindingMatches =
        isDeepStrictEqual(
          invocation.canonicalArguments,

          current.canonicalArguments,
        ) &&
        isDeepStrictEqual(
          invocation.impact,

          current.impact,
        ) &&
        invocation.policyId === current.policyId &&
        resolution.approval.reason === current.reason;

      if (!bindingMatches) {
        return this.#requestApproval(
          invocation.toolId,

          {
            decision: PolicyDecisionType.REQUIRE_APPROVAL,

            policyId: current.policyId,

            reason: current.reason,

            canonicalArguments: current.canonicalArguments,

            impact: current.impact,
          },
        );
      }

      return this.#execute(
        invocation.toolId,

        current,

        invocation.approvalId,
      );
    } catch {
      return this.#fail("Approval execution could not be completed safely.");
    } finally {
      this.#busy = false;
    }
  }

  cancel(identity: ApprovalIdentity): boolean {
    if (this.#busy || !this.active || !this.#owns(identity)) {
      return false;
    }

    if (this.#enforceDeadline()) {
      return false;
    }

    let approval: BoundApproval | null = null;

    if (this.#pending) {
      this.#pending.cancel(identity);

      approval = this.#pending.snapshot();

      if (approval.status === ApprovalStatus.EXPIRED) {
        this.#terminate(
          DispatcherLifecycle.EXPIRED,

          approval,
        );

        return false;
      }
    }

    return this.#terminate(
      DispatcherLifecycle.CANCELLED,

      approval,
    );
  }

  complete(identity: ApprovalIdentity): boolean {
    if (this.#busy || !this.active || !this.#owns(identity)) {
      return false;
    }

    if (this.#enforceDeadline()) {
      return false;
    }

    if (this.#pending) {
      return false;
    }

    return this.#terminate(DispatcherLifecycle.COMPLETED);
  }

  #owns(identity: ApprovalIdentity): boolean {
    return (
      identity.sessionId === this.#context.sessionId &&
      identity.runId === this.#context.runId
    );
  }

  #enforceDeadline(): boolean {
    if (!this.active) {
      return false;
    }

    if (this.remainingWallTimeMs <= 0) {
      let approval: BoundApproval | null = null;

      if (this.#pending) {
        this.#pending.cancel(this.#context);

        approval = this.#pending.snapshot();
      }

      return this.#terminate(
        DispatcherLifecycle.TIMED_OUT,

        approval,
      );
    }

    if (this.#pending) {
      const approval = this.#pending.snapshot();

      if (approval.status === ApprovalStatus.EXPIRED) {
        return this.#terminate(
          DispatcherLifecycle.EXPIRED,

          approval,
        );
      }
    }

    return false;
  }

  #deadlineResult(): DispatchResult {
    if (this.#state === DispatcherLifecycle.EXPIRED && this.#terminalApproval) {
      return {
        status: DispatchStatus.EXPIRED,

        approval: this.#terminalApproval,
      };
    }

    return {
      status: DispatchStatus.FAILED,

      reason: "The execution deadline has expired.",
    };
  }

  #terminate(
    state: TerminalLifecycle,

    approval: BoundApproval | null = null,
  ): boolean {
    if (!this.active) {
      return false;
    }

    this.#state = state;

    this.#terminalApproval = approval;

    this.#pending = null;

    return true;
  }

  #requestApproval(
    toolId: string,

    decision: ApprovalPolicyDecision,
  ): DispatchResult {
    if (!this.active || this.#pending) {
      throw new Error("Cannot create a new approval");
    }

    const remaining = Math.floor(this.remainingWallTimeMs);

    if (remaining <= 0) {
      this.#terminate(DispatcherLifecycle.TIMED_OUT);

      return this.#deadlineResult();
    }

    this.#pending = new ApprovalBinding(
      this.#context,

      toolId,

      decision,

      Math.min(
        this.#approvalTtlMs,

        remaining,
      ),

      this.#clock,
    );

    if (this.#enforceDeadline()) {
      return this.#deadlineResult();
    }

    const approval = this.#pending.snapshot();

    if (approval.status === ApprovalStatus.EXPIRED) {
      this.#terminate(
        DispatcherLifecycle.EXPIRED,

        approval,
      );

      return this.#deadlineResult();
    }

    return {
      status: DispatchStatus.AWAITING_APPROVAL,

      approval,
    };
  }

  #execute(
    toolId: string,

    decision: AllowedPolicyDecision | ApprovalPolicyDecision,

    approvalId: string | null,
  ): DispatchResult {
    if (!this.active) {
      return this.#blocked();
    }

    if (this.#enforceDeadline()) {
      return this.#deadlineResult();
    }

    if (
      decision.decision === PolicyDecisionType.REQUIRE_APPROVAL &&
      approvalId === null
    ) {
      return this.#fail("The mutation lacks required approval.");
    }

    const tool = this.#registry.get(toolId);

    if (!tool || !tool.enabled || !this.#allowedToolIds.has(toolId)) {
      this.#terminate(DispatcherLifecycle.DENIED);

      return {
        status: DispatchStatus.DENIED,

        policyId: PolicyId.UNAUTHORIZED_TOOL,

        reason: "The tool is no longer authorized for execution.",
      };
    }

    const argumentsSnapshot = structuredClone(decision.canonicalArguments);

    if (this.#enforceDeadline()) {
      return this.#deadlineResult();
    }

    if (tool.risk === ToolRisk.MUTATION) {
      const operation = resolveMutationOperation(toolId);

      if (!operation) {
        this.#terminate(DispatcherLifecycle.DENIED);

        return {
          status: DispatchStatus.DENIED,

          policyId: PolicyId.UNSUPPORTED_MUTATION,

          reason: "The mutation has no supported policy.",
        };
      }

      // Conservatively reserve impact before
      // attempting the synchronous invocation.
      this.#budget.recordExecuted(
        operation,

        decision.impact,
      );
    }

    try {
      const result = this.#registry.invoke(
        toolId,

        argumentsSnapshot,
      );

      if (this.#enforceDeadline()) {
        return this.#deadlineResult();
      }

      return {
        status: DispatchStatus.COMPLETED,

        toolId,

        result,

        policyId: decision.policyId,

        impact: decision.impact,

        approvalId,
      };
    } catch {
      return this.#fail(
        "The registered tool could not complete its invocation.",
      );
    }
  }

  #blocked(): DispatchResult {
    return {
      status: DispatchStatus.BLOCKED,

      reason: "The dispatcher is unavailable.",
    };
  }

  #invalidDecision(): DispatchResult {
    return {
      status: DispatchStatus.INVALID_DECISION,

      reason: "The approval decision does not match a pending authorization.",
    };
  }

  #fail(reason: string): DispatchResult {
    if (this.active) {
      let approval: BoundApproval | null = null;

      if (this.#pending) {
        this.#pending.cancel(this.#context);

        approval = this.#pending.snapshot();
      }

      this.#terminate(
        DispatcherLifecycle.FAILED,

        approval,
      );
    }

    return {
      status: DispatchStatus.FAILED,

      reason,
    };
  }
}
