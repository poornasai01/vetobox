import { z } from "zod";

import type { JsonValue } from "../execution/execution.types.js";

import {
  ToolDomain,
  ToolRisk,
  type ToolDefinition,
  type ToolMetadata,
  type DiscoverableTool,
} from "./tool-definition.types.js";

export interface RegisteredTool extends ToolMetadata {
  readonly name: string;
  readonly classification: ToolRisk;
  readonly enabled: boolean;
}

interface RegistryEntry {
  readonly metadata: ToolMetadata;

  readonly describe: () => DiscoverableTool;

  readonly parseArguments: (input: unknown) => JsonValue;

  readonly invoke: (input: unknown) => JsonValue;

  enabled: boolean;
}

export class ToolRegistry {
  readonly #entries = new Map<string, RegistryEntry>();

  get size(): number {
    return this.#entries.size;
  }

  register<TArguments extends JsonValue, TResult extends JsonValue>(
    definition: ToolDefinition<TArguments, TResult>,
  ): void {
    if (
      !Object.values(ToolDomain).includes(definition.domain) ||
      !Object.values(ToolRisk).includes(definition.risk)
    ) {
      throw new Error("Invalid tool metadata");
    }

    if (
      definition.id.length > 128 ||
      !/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/.test(definition.id) ||
      !definition.id.startsWith(`${definition.domain}.`)
    ) {
      throw new Error("Invalid tool identifier");
    }

    if (
      definition.description.trim().length === 0 ||
      definition.description.length > 1000
    ) {
      throw new Error("Invalid tool description");
    }

    if (this.#entries.has(definition.id)) {
      throw new Error("Tool is already registered");
    }

    const metadata: ToolMetadata = Object.freeze({
      id: definition.id,
      domain: definition.domain,
      description: definition.description,
      risk: definition.risk,
    });

    const { argumentSchema, resultSchema, handler } = definition;

    this.#entries.set(metadata.id, {
      metadata,
      enabled: true,

      describe: () => ({
        ...metadata,

        argumentSchema: z.json().parse(
          z.toJSONSchema(argumentSchema, {
            io: "input",
          }),
        ),

        resultSchema: z.json().parse(
          z.toJSONSchema(resultSchema, {
            io: "output",
          }),
        ),
      }),

      parseArguments: (input) => argumentSchema.parse(input),

      invoke: (input) => {
        const args = argumentSchema.parse(input);

        const result = handler(args);

        return resultSchema.parse(result);
      },
    });
  }

  get(name: string): RegisteredTool | undefined {
    const entry = this.#entries.get(name);

    if (!entry) {
      return undefined;
    }

    return Object.freeze({
      ...entry.metadata,
      name: entry.metadata.id,
      classification: entry.metadata.risk,
      enabled: entry.enabled,
    });
  }

  list(): readonly RegisteredTool[] {
    return Object.freeze(
      Array.from(this.#entries.keys(), (name) => this.get(name)!),
    );
  }

  describe(name: string): DiscoverableTool | undefined {
    const entry = this.#entries.get(name);

    if (!entry || !entry.enabled) {
      return undefined;
    }

    return structuredClone(entry.describe());
  }

  setEnabled(name: string, enabled: boolean): void {
    const entry = this.#entries.get(name);

    if (!entry) {
      throw new Error("Unknown tool");
    }

    if (typeof enabled !== "boolean") {
      throw new Error("Invalid tool enabled state");
    }

    entry.enabled = enabled;
  }

  validateArguments(name: string, input: unknown): JsonValue {
    return this.#requireEnabled(name).parseArguments(input);
  }

  invoke(name: string, input: unknown): JsonValue {
    return this.#requireEnabled(name).invoke(input);
  }

  #requireEnabled(name: string): RegistryEntry {
    const entry = this.#entries.get(name);

    if (!entry) {
      throw new Error("Unknown tool");
    }

    if (!entry.enabled) {
      throw new Error("Tool is disabled");
    }

    return entry;
  }
}
