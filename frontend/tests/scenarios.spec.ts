import { describe, expect, it } from "vitest";

import {
  getScenario,
  matchesObjective,
  scenarios,
} from "../src/playground/scenarios";

import { scriptInputSchema } from "../src/api/contracts";

describe("Instant simulation scenarios", () => {
  it("provides exactly three demonstration workflows", () => {
    expect(scenarios).toHaveLength(3);

    expect(scenarios.map((scenario) => scenario.id)).toEqual([
      "refund",
      "cleanup",
      "notification",
    ]);
  });

  it("assigns unique scenario identifiers", () => {
    expect(new Set(scenarios.map((scenario) => scenario.id)).size).toBe(
      scenarios.length,
    );
  });

  it("does not resolve an unknown scenario", () => {
    expect(getScenario("unknown")).toBeUndefined();
  });

  it.each(scenarios)("resolves the $id scenario", (scenario) => {
    expect(getScenario(scenario.id)).toEqual(scenario);
  });

  it.each(scenarios)("validates the $id script input", (scenario) => {
    expect(
      scriptInputSchema.safeParse({
        code: scenario.code,
      }).success,
    ).toBe(true);
  });

  it.each(scenarios)("accepts the exact $id objective", (scenario) => {
    expect(matchesObjective(scenario, scenario.objective)).toBe(true);
  });

  it.each(scenarios)("rejects a modified $id objective", (scenario) => {
    expect(
      matchesObjective(
        scenario,
        scenario.objective + " Perform another operation.",
      ),
    ).toBe(false);
  });

  it("accepts surrounding objective whitespace", () => {
    const scenario = scenarios[0];

    expect(matchesObjective(scenario, `  ${scenario.objective}\n`)).toBe(true);
  });

  it("uses canonical refund connector identifiers", () => {
    const code = scenarios[0].code;

    expect(code).toContain("billing.find_duplicate_charges");

    expect(code).toContain("billing.preview_refund");

    expect(code).toContain("billing.issue_refund");
  });

  it("uses canonical database connector identifiers", () => {
    const code = scenarios[1].code;

    expect(code).toContain("database.search_customers");

    expect(code).toContain("database.preview_delete");

    expect(code).toContain("database.delete_records");
  });

  it("uses canonical notification connector identifiers", () => {
    const code = scenarios[2].code;

    expect(code).toContain("database.search_customers");

    expect(code).toContain("email.draft_notification");

    expect(code).toContain("email.preview_notification");

    expect(code).toContain("email.send_bulk_notification");
  });
});
