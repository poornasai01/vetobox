import { describe, expect, it, vi } from "vitest";

import { z } from "zod";

import {
  ToolDomain,
  ToolRisk,
  type ToolDefinition,
} from "../../src/tools/tool-definition.types.js";

import { ToolRegistry } from "../../src/tools/tool-registry.js";

const argumentSchema = z.strictObject({
  invoiceId: z.string().min(1).max(64),
});

const resultSchema = z.strictObject({
  invoiceId: z.string(),
  amount: z.number().int().nonnegative(),
});

function createDefinition(
  id: "billing.get_invoice" | "billing.preview_refund" = "billing.get_invoice",
): ToolDefinition<
  z.infer<typeof argumentSchema>,
  z.infer<typeof resultSchema>
> {
  return {
    id,
    domain: ToolDomain.BILLING,
    description: "Retrieve a simulated invoice.",
    risk: ToolRisk.READ,

    argumentSchema,
    resultSchema,

    handler: (args) => ({
      invoiceId: args.invoiceId,
      amount: 4500,
    }),
  };
}

describe("ToolRegistry", () => {
  it("starts with an empty registry", () => {
    const registry = new ToolRegistry();

    expect(registry.size).toBe(0);
    expect(registry.list()).toEqual([]);
  });

  it("registers a typed tool", () => {
    const registry = new ToolRegistry();

    registry.register(createDefinition());

    expect(registry.size).toBe(1);

    expect(registry.get("billing.get_invoice")).toMatchObject({
      id: "billing.get_invoice",
      domain: "billing",
      risk: "read",
      enabled: true,
    });
  });

  it("rejects duplicate tool identifiers", () => {
    const registry = new ToolRegistry();

    registry.register(createDefinition());

    expect(() => registry.register(createDefinition())).toThrow(
      "Tool is already registered",
    );

    expect(registry.size).toBe(1);
  });

  it("rejects identifiers that do not match the domain", () => {
    const registry = new ToolRegistry();

    expect(() =>
      registry.register({
        ...createDefinition(),
        id: "email.get_invoice",
      }),
    ).toThrow("Invalid tool identifier");
  });

  it("rejects malformed tool identifiers", () => {
    const registry = new ToolRegistry();

    expect(() =>
      registry.register({
        ...createDefinition(),
        id: "billing.",
      }),
    ).toThrow("Invalid tool identifier");
  });

  it("rejects empty tool descriptions", () => {
    const registry = new ToolRegistry();

    expect(() =>
      registry.register({
        ...createDefinition(),
        description: " ",
      }),
    ).toThrow("Invalid tool description");
  });

  it("returns undefined for unknown tools", () => {
    const registry = new ToolRegistry();

    expect(registry.get("billing.unknown")).toBeUndefined();
  });

  it("returns immutable metadata without executable handlers", () => {
    const registry = new ToolRegistry();

    registry.register(createDefinition());

    const tool = registry.get("billing.get_invoice");

    expect(Object.isFrozen(tool)).toBe(true);

    expect(tool).not.toHaveProperty("handler");
    expect(tool).not.toHaveProperty("invoke");
    expect(tool).not.toHaveProperty("credentials");
    expect(tool).not.toHaveProperty("secrets");
  });

  it("lists registered tools deterministically", () => {
    const registry = new ToolRegistry();

    registry.register(createDefinition());

    registry.register(createDefinition("billing.preview_refund"));

    expect(registry.list().map((tool) => tool.id)).toEqual([
      "billing.get_invoice",
      "billing.preview_refund",
    ]);
  });

  it("invokes a registered tool with validated arguments", () => {
    const registry = new ToolRegistry();

    registry.register(createDefinition());

    expect(
      registry.invoke("billing.get_invoice", {
        invoiceId: "INV-001",
      }),
    ).toEqual({
      invoiceId: "INV-001",
      amount: 4500,
    });
  });

  it("rejects unknown tool invocation", () => {
    const registry = new ToolRegistry();

    expect(() => registry.invoke("billing.unknown", {})).toThrow(
      "Unknown tool",
    );
  });

  it("rejects invalid arguments before invoking the handler", () => {
    const registry = new ToolRegistry();

    const definition = createDefinition();

    const handler = vi.fn(definition.handler);

    registry.register({
      ...definition,
      handler,
    });

    expect(() =>
      registry.invoke("billing.get_invoice", {
        invoiceId: "",
      }),
    ).toThrow();

    expect(handler).not.toHaveBeenCalled();
  });

  it("rejects additional undeclared arguments", () => {
    const registry = new ToolRegistry();

    registry.register(createDefinition());

    expect(() =>
      registry.invoke("billing.get_invoice", {
        invoiceId: "INV-001",
        unexpected: true,
      }),
    ).toThrow();
  });

  it("rejects handler results that violate the result schema", () => {
    const registry = new ToolRegistry();

    registry.register({
      ...createDefinition(),

      handler: (args) => ({
        invoiceId: args.invoiceId,
        amount: -100,
      }),
    });

    expect(() =>
      registry.invoke("billing.get_invoice", {
        invoiceId: "INV-001",
      }),
    ).toThrow();
  });

  it("validates arguments without executing the handler", () => {
    const registry = new ToolRegistry();

    const definition = createDefinition();

    const handler = vi.fn(definition.handler);

    registry.register({
      ...definition,
      handler,
    });

    expect(
      registry.validateArguments("billing.get_invoice", {
        invoiceId: "INV-001",
      }),
    ).toEqual({
      invoiceId: "INV-001",
    });

    expect(handler).not.toHaveBeenCalled();
  });

  it("disables registered tools", () => {
    const registry = new ToolRegistry();

    registry.register(createDefinition());

    registry.setEnabled("billing.get_invoice", false);

    expect(registry.get("billing.get_invoice")?.enabled).toBe(false);
  });

  it("rejects disabled tools before invoking the handler", () => {
    const registry = new ToolRegistry();

    const definition = createDefinition();

    const handler = vi.fn(definition.handler);

    registry.register({
      ...definition,
      handler,
    });

    registry.setEnabled("billing.get_invoice", false);

    expect(() =>
      registry.invoke("billing.get_invoice", {
        invoiceId: "INV-001",
      }),
    ).toThrow("Tool is disabled");

    expect(handler).not.toHaveBeenCalled();
  });

  it("rejects argument validation for disabled tools", () => {
    const registry = new ToolRegistry();

    registry.register(createDefinition());

    registry.setEnabled("billing.get_invoice", false);

    expect(() =>
      registry.validateArguments("billing.get_invoice", {
        invoiceId: "INV-001",
      }),
    ).toThrow("Tool is disabled");
  });

  it("supports re-enabling a disabled tool", () => {
    const registry = new ToolRegistry();

    registry.register(createDefinition());

    registry.setEnabled("billing.get_invoice", false);
    registry.setEnabled("billing.get_invoice", true);

    expect(
      registry.invoke("billing.get_invoice", {
        invoiceId: "INV-001",
      }),
    ).toMatchObject({
      amount: 4500,
    });
  });

  it("rejects enabled-state changes for unknown tools", () => {
    const registry = new ToolRegistry();

    expect(() => registry.setEnabled("billing.unknown", false)).toThrow(
      "Unknown tool",
    );
  });
});
