import { describe, expect, it } from "vitest";
import { z } from "zod";

describe("Zod smoke tests", () => {
  const schema = z.strictObject({
    name: z.string().min(1),
    amount: z.number().int().positive(),
  });

  it("accepts valid input", () => {
    const result = schema.safeParse({
      name: "VetoBox",
      amount: 4500,
    });

    expect(result.success).toBe(true);
  });

  it("rejects invalid input", () => {
    const result = schema.safeParse({
      name: "",
      amount: -100,
    });

    expect(result.success).toBe(false);
  });

  it("rejects unexpected properties", () => {
    const result = schema.safeParse({
      name: "VetoBox",
      amount: 4500,
      bypass: true,
    });

    expect(result.success).toBe(false);
  });
});