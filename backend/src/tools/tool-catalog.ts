import type { ToolId } from "./tool-definition.types.js";

import type { ToolRegistry } from "./tool-registry.js";

export const COMPATIBILITY_TOOL_IDS: readonly ToolId[] = Object.freeze([
  "billing.get_invoice",
  "billing.refund_invoice",
  "email.send_notification",
]);

const compatibilityIds = new Set<string>(COMPATIBILITY_TOOL_IDS);

export function getCanonicalToolIds(
  registry: ToolRegistry,
): ReadonlySet<string> {
  return new Set(
    registry
      .list()
      .filter((tool) => tool.enabled && !compatibilityIds.has(tool.id))
      .map((tool) => tool.id),
  );
}
