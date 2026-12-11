import { describe, expect, it } from "vitest";

import { parseEnvironment } from "../src/config/env.js";

describe("Environment configuration", () => {
  it("provides valid development defaults", () => {
    expect(parseEnvironment({})).toEqual({
      NODE_ENV: "development",
      PORT: 3000,
      HOST: "127.0.0.1",
    });
  });

  it("accepts explicit configuration", () => {
    expect(
      parseEnvironment({
        NODE_ENV: "production",
        PORT: "8080",
        HOST: "0.0.0.0",
      }),
    ).toEqual({
      NODE_ENV: "production",
      PORT: 8080,
      HOST: "0.0.0.0",
    });
  });

  it.each([
    "0",
    "-1",
    "65536",
    "abc",
    "3.5",
    "",
  ])("rejects invalid port %s", (port) => {
    expect(() =>
      parseEnvironment({ PORT: port }),
    ).toThrow("Invalid environment configuration: PORT");
  });

  it("rejects unsupported environments", () => {
    expect(() =>
      parseEnvironment({ NODE_ENV: "staging" }),
    ).toThrow(
      "Invalid environment configuration: NODE_ENV",
    );
  });

  it("rejects an empty host", () => {
    expect(() =>
      parseEnvironment({ HOST: "" }),
    ).toThrow("Invalid environment configuration: HOST");
  });

  it("does not expose invalid environment values", () => {
    expect(() =>
      parseEnvironment({
        PORT: "sensitive-value",
      }),
    ).toThrow(
      /^Invalid environment configuration: PORT$/,
    );
  });
});