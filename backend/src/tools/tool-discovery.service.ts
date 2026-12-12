import { z } from "zod";

import type { DiscoverableTool } from "./tool-definition.types.js";

import type { ToolRegistry } from "./tool-registry.js";

import { getCanonicalToolIds } from "./tool-catalog.js";

import { DISCOVERY_LIMITS, rankTools } from "./tool-ranking.js";

export const discoverToolsInputSchema = z.strictObject({
  query: z.string().trim().min(1).max(DISCOVERY_LIMITS.maxQueryLength),

  limit: z
    .number()
    .int()
    .min(1)
    .max(DISCOVERY_LIMITS.maxResults)
    .default(DISCOVERY_LIMITS.defaultResults),
});

export type DiscoverToolsInput = z.input<typeof discoverToolsInputSchema>;

export interface DiscoverToolsResult {
  readonly returnedCount: number;

  readonly tools: readonly DiscoverableTool[];
}

export class ToolDiscoveryService {
  readonly #registry: ToolRegistry;

  constructor(registry: ToolRegistry) {
    this.#registry = registry;
  }

  discoverTools(
    input: unknown,
    allowedToolIds: ReadonlySet<string>,
  ): DiscoverToolsResult {
    const { query, limit } = discoverToolsInputSchema.parse(input);

    const canonicalToolIds = getCanonicalToolIds(this.#registry);

    const authorizedToolIds = new Set<string>();

    for (const id of canonicalToolIds) {
      if (allowedToolIds.has(id)) {
        authorizedToolIds.add(id);
      }
    }

    const ranked = rankTools(
      this.#registry.list(),
      query,
      authorizedToolIds,
      limit,
    );

    const tools: DiscoverableTool[] = [];

    for (const candidate of ranked) {
      const definition = this.#registry.describe(candidate.tool.id);

      if (!definition) {
        continue;
      }

      tools.push(definition);
    }

    return {
      returnedCount: tools.length,
      tools,
    };
  }
}
