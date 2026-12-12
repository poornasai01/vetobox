import { MockToolRegistry } from "../tools/mock-tool-registry.js";

import { ToolRisk } from "../tools/tool-definition.types.js";

import { EnterpriseFixtureStore } from "../tools/fixtures/enterprise-fixture-store.js";

import { createTrustedImpactResolver } from "../governance/trusted-impact-resolver.js";

import type { TrustedImpactResolver } from "../governance/policy-evaluator.js";

import type { PolicyDecision } from "../governance/policy.types.js";

import type {
  ApprovalIdentity,
  BoundApproval,
} from "../governance/approval.types.js";

import type { JsonValue } from "../execution/execution.types.js";

import type { ExecutionRepository } from "./execution-repository.js";

import { SqliteFixtures } from "./sqlite-fixtures.js";

export class PersistentToolRegistry extends MockToolRegistry {
  readonly #fixtures: SqliteFixtures;

  readonly #identity: ApprovalIdentity;

  readonly #repository: ExecutionRepository;

  constructor(repository: ExecutionRepository, identity: ApprovalIdentity) {
    super();

    this.#repository = repository;

    this.#identity = {
      ...identity,
    };

    this.#fixtures = new SqliteFixtures(repository, identity.sessionId);
  }

  override createImpactResolver(): TrustedImpactResolver {
    return (toolId, canonicalArguments, context) => {
      if (
        context.sessionId !== this.#identity.sessionId ||
        context.runId !== this.#identity.runId
      ) {
        throw new Error("Invalid persistent tool ownership");
      }

      const store = new EnterpriseFixtureStore(
        this.#fixtures.organizationId,

        this.#fixtures.load(),
      );

      return createTrustedImpactResolver(store)(
        toolId,
        canonicalArguments,
        context,
      );
    };
  }

  override recordPolicyEvaluation(
    toolId: string,
    stage: "dispatch" | "revalidation",
    decision: PolicyDecision,
  ): void {
    this.#repository.recordPolicy(
      this.#identity.sessionId,
      this.#identity.runId,

      this.get(toolId) ? toolId : "[unknown-tool]",

      stage,
      decision,
    );
  }

  override recordApprovalAccepted(approval: BoundApproval): void {
    if (
      approval.sessionId !== this.#identity.sessionId ||
      approval.runId !== this.#identity.runId
    ) {
      throw new Error("Invalid persistent approval ownership");
    }

    this.#repository.acceptApproval(approval);
  }

  override invoke(name: string, input: unknown): JsonValue {
    // Preserve enabled-state and schema validation
    // from the actual registry.
    const canonicalArguments = this.validateArguments(name, input);

    const tool = this.get(name);

    if (!tool || !tool.enabled) {
      throw new Error("Persistent tool is unavailable");
    }

    return this.#repository.transaction(() => {
      this.#repository.assertRunning(
        this.#identity.sessionId,
        this.#identity.runId,
      );

      const before = this.#fixtures.load();

      const store = new EnterpriseFixtureStore(
        this.#fixtures.organizationId,
        before,
      );

      // The persistent path supports the existing,
      // predefined simulated connector catalog.
      const scopedRegistry = new MockToolRegistry(store);

      const scopedTool = scopedRegistry.get(name);

      if (!scopedTool || scopedTool.risk !== tool.risk) {
        throw new Error("Unsupported persistent connector");
      }

      const result = scopedRegistry.invoke(name, canonicalArguments);

      if (tool.risk === ToolRisk.MUTATION) {
        const impact = this.#fixtures.persistChanges(before, store);

        this.#repository.appendEvent(
          this.#identity.sessionId,
          this.#identity.runId,
          "mutation.committed",
          {
            toolId: name,

            ...impact,
          },
        );
      }

      this.#repository.appendEvent(
        this.#identity.sessionId,
        this.#identity.runId,
        "tool.completed",
        {
          toolId: name,
          risk: tool.risk,
        },
      );

      return result;
    });
  }
}
