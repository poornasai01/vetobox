import type { z } from "zod";

import type { JsonValue } from "../execution/execution.types.js";

export const ToolDomain = {
  BILLING: "billing",
  DATABASE: "database",
  EMAIL: "email",
} as const;

export type ToolDomain = (typeof ToolDomain)[keyof typeof ToolDomain];

export const ToolRisk = {
  READ: "read",
  MUTATION: "mutation",
} as const;

export type ToolRisk = (typeof ToolRisk)[keyof typeof ToolRisk];

export type ToolId = `${ToolDomain}.${string}`;

export interface ToolMetadata {
  readonly id: ToolId;
  readonly domain: ToolDomain;
  readonly description: string;
  readonly risk: ToolRisk;
}

export interface ToolDefinition<
  TArguments extends JsonValue = JsonValue,
  TResult extends JsonValue = JsonValue,
> extends ToolMetadata {
  readonly argumentSchema: z.ZodType<TArguments>;
  readonly resultSchema: z.ZodType<TResult>;

  readonly handler: (args: TArguments) => TResult;
}

export interface DiscoverableTool extends ToolMetadata {
  readonly argumentSchema: JsonValue;
  readonly resultSchema: JsonValue;
}
