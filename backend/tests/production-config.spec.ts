import { describe, expect, it } from "vitest";
import { validateProductionConfiguration } from "../src/config/production.js";
import { resolveRateLimitIp } from "../src/api/security.middleware.js";
import type { Request } from "express";

const valid = {
  VETOBOX_PUBLIC_ORIGIN: "https://vetobox.example.com",
  VETOBOX_DATABASE_PATH: "/app/data/vetobox.sqlite",
};

describe("Production configuration", () => {
  it("accepts explicit HTTPS origin and persistent path", () => {
    expect(validateProductionConfiguration(valid)).toEqual({
      publicOrigin: valid.VETOBOX_PUBLIC_ORIGIN,
      databasePath: valid.VETOBOX_DATABASE_PATH,
      proxyMode: "direct",
    });
  });
  it.each([undefined, "http://example.com", "https://example.com/path", "https://example.com/"])("rejects invalid origin %s", (origin) => {
    expect(() => validateProductionConfiguration({ ...valid, VETOBOX_PUBLIC_ORIGIN: origin })).toThrow("VETOBOX_PUBLIC_ORIGIN");
  });
  it.each([undefined, ":memory:", "relative.sqlite"])("rejects invalid database path %s", (path) => {
    expect(() => validateProductionConfiguration({ ...valid, VETOBOX_DATABASE_PATH: path })).toThrow("VETOBOX_DATABASE_PATH");
  });
  it("requires explicit valid proxy mode and Railway metadata", () => {
    expect(() => validateProductionConfiguration({ ...valid, VETOBOX_PROXY_MODE: "all" })).toThrow("VETOBOX_PROXY_MODE");
    expect(() => validateProductionConfiguration({ ...valid, VETOBOX_PROXY_MODE: "railway" })).toThrow("Railway service metadata");
    expect(validateProductionConfiguration({ ...valid, VETOBOX_PROXY_MODE: "railway", RAILWAY_SERVICE_ID: "test", RAILWAY_ENVIRONMENT_ID: "test" }).proxyMode).toBe("railway");
  });
});

describe("Rate-limit IP resolution", () => {
  function request(header?: string | string[]): Pick<Request, "socket" | "headers"> {
    return { socket: { remoteAddress: "127.0.0.1" } as Request["socket"], headers: { "x-real-ip": header, "x-forwarded-for": "203.0.113.7" } };
  }
  it("ignores proxy headers in direct mode", () => {
    expect(resolveRateLimitIp(request("203.0.113.8"), "direct")).toBe("127.0.0.1");
  });
  it("accepts a single valid Railway address", () => {
    expect(resolveRateLimitIp(request("203.0.113.8"), "railway")).toBe("203.0.113.8");
    expect(resolveRateLimitIp(request("2001:0db8::1"), "railway")).toBe("[2001:db8::1]");
  });
  it.each([undefined, "bad", "fe80::1%eth0", "203.0.113.8, 203.0.113.9", ["203.0.113.8", "203.0.113.9"]])("falls back for malformed header %s", (header) => {
    expect(resolveRateLimitIp(request(header), "railway")).toBe("127.0.0.1");
  });
});
