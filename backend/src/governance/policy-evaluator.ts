import { z } from "zod";

import type { JsonValue } from "../execution/execution.types.js";

import { ToolRisk } from "../tools/tool-definition.types.js";

import type { ToolRegistry } from "../tools/tool-registry.js";

import {
  MutationOperation,
  evaluateMutationRule,
  resolveMutationOperation,
} from "./policy-rules.js";

import {
  PolicyDecisionType,
  PolicyId,
  type DeniedPolicyDecision,
  type PolicyContext,
  type PolicyDecision,
  type PolicyRequest,
  type TrustedImpact,
} from "./policy.types.js";

const trustedImpactSchema = z.strictObject({
  refundCents: z.number().int().nonnegative(),

  affectedRecordIds: z.array(z.string().min(1).max(128)).max(100),

  recipientCount: z.number().int().min(0).max(100),
});

export type TrustedImpactResolver = (
  toolId: string,

  canonicalArguments: JsonValue,

  context: PolicyContext,
) => TrustedImpact;

function deny(policyId: PolicyId, reason: string): DeniedPolicyDecision {
  return {
    decision: PolicyDecisionType.DENY,

    policyId,

    reason,

    canonicalArguments: null,

    impact: null,
  };
}

export class PolicyEvaluator {
  readonly #registry: ToolRegistry;

  readonly #resolveImpact: TrustedImpactResolver;

  constructor(
    registry: ToolRegistry,

    resolveImpact: TrustedImpactResolver,
  ) {
    this.#registry = registry;

    this.#resolveImpact = resolveImpact;
  }

  evaluate(
    request: PolicyRequest,

    context: PolicyContext,
  ): PolicyDecision {
    try {
      if (
        typeof context.sessionId !== "string" ||
        context.sessionId.trim().length === 0 ||
        typeof context.runId !== "string" ||
        context.runId.trim().length === 0
      ) {
        return deny(
          PolicyId.EVALUATION_FAILED,

          "Invalid policy context.",
        );
      }

      if (
        context.budget &&
        !context.budget.belongsTo(
          context.sessionId,

          context.runId,
        )
      ) {
        return deny(
          PolicyId.INVALID_BUDGET,

          "The impact budget does not belong to this execution.",
        );
      }

      const tool = this.#registry.get(request.toolId);

      if (!tool) {
        return deny(
          PolicyId.UNKNOWN_TOOL,

          "The requested tool is not registered.",
        );
      }

      if (!tool.enabled) {
        return deny(
          PolicyId.DISABLED_TOOL,

          "The requested tool is disabled.",
        );
      }

      if (!context.allowedToolIds.has(tool.id)) {
        return deny(
          PolicyId.UNAUTHORIZED_TOOL,

          "The session is not authorized to use this tool.",
        );
      }

      if (tool.risk !== ToolRisk.READ && tool.risk !== ToolRisk.MUTATION) {
        return deny(
          PolicyId.UNSUPPORTED_RISK,

          "The tool risk classification is unsupported.",
        );
      }

      const mutationOperation =
        tool.risk === ToolRisk.MUTATION
          ? resolveMutationOperation(tool.id)
          : undefined;

      if (tool.risk === ToolRisk.MUTATION && mutationOperation === undefined) {
        return deny(
          PolicyId.UNSUPPORTED_MUTATION,

          "The mutation has no supported policy.",
        );
      }

      let canonicalArguments: JsonValue;

      try {
        canonicalArguments = this.#registry.validateArguments(
          tool.id,

          request.arguments,
        );
      } catch {
        return deny(
          PolicyId.INVALID_ARGUMENTS,

          "Tool arguments failed validation.",
        );
      }

      const resolvedImpact = this.#resolveImpact(
        tool.id,

        structuredClone(canonicalArguments),

        context,
      );

      const parsedImpact = trustedImpactSchema.safeParse(resolvedImpact);

      if (
        !parsedImpact.success ||
        new Set(parsedImpact.data.affectedRecordIds).size !==
          parsedImpact.data.affectedRecordIds.length
      ) {
        return deny(
          PolicyId.INVALID_IMPACT,

          "Trusted impact validation failed.",
        );
      }

      const impact: TrustedImpact = {
        refundCents: parsedImpact.data.refundCents,

        affectedRecordIds: Object.freeze([
          ...parsedImpact.data.affectedRecordIds,
        ]),

        recipientCount: parsedImpact.data.recipientCount,
      };

      if (tool.risk === ToolRisk.READ) {
        if (
          impact.refundCents !== 0 ||
          impact.affectedRecordIds.length !== 0 ||
          impact.recipientCount !== 0
        ) {
          return deny(
            PolicyId.INVALID_IMPACT,

            "A read-only tool cannot declare mutation impact.",
          );
        }

        return {
          decision: PolicyDecisionType.ALLOW,

          policyId: PolicyId.SCOPED_READ,

          reason: "The read operation is enabled, authorized and validated.",

          canonicalArguments,

          impact: Object.freeze(impact),
        };
      }

      if (mutationOperation === undefined) {
        return deny(
          PolicyId.UNSUPPORTED_MUTATION,

          "The mutation has no supported policy.",
        );
      }

      const rule = evaluateMutationRule(
        mutationOperation,

        impact,
      );

      if (rule.decision === PolicyDecisionType.DENY) {
        return deny(
          rule.policyId,

          rule.reason,
        );
      }

      if (rule.decision === PolicyDecisionType.ALLOW) {
        if (!context.budget) {
          return deny(
            PolicyId.INVALID_BUDGET,

            "Automatic mutation authorization requires an execution budget.",
          );
        }

        if (
          context.budget.requiresApproval(
            mutationOperation,

            impact,
          )
        ) {
          let policyId: PolicyId;

          switch (mutationOperation) {
            case MutationOperation.REFUND:
              policyId = PolicyId.CUMULATIVE_REFUND_APPROVAL;
              break;

            case MutationOperation.UPDATE:
              policyId = PolicyId.CUMULATIVE_UPDATE_APPROVAL;
              break;

            case MutationOperation.NOTIFY:
            case MutationOperation.LEGACY_NOTIFY:
              policyId = PolicyId.CUMULATIVE_NOTIFICATION_APPROVAL;
              break;

            default:
              return deny(
                PolicyId.UNSUPPORTED_MUTATION,

                "Unsupported cumulative policy operation.",
              );
          }

          return {
            decision: PolicyDecisionType.REQUIRE_APPROVAL,

            policyId,

            reason:
              "The cumulative execution impact exceeds the automatic authorization threshold.",

            canonicalArguments,

            impact: Object.freeze(impact),
          };
        }
      }

      if (!context.budget) {
        return deny(
          PolicyId.INVALID_BUDGET,

          "Mutation authorization requires an execution budget.",
        );
      }

      return {
        decision: rule.decision,

        policyId: rule.policyId,

        reason: rule.reason,

        canonicalArguments,

        impact: Object.freeze(impact),
      };
    } catch {
      return deny(
        PolicyId.EVALUATION_FAILED,

        "Policy evaluation could not be completed safely.",
      );
    }
  }
}
