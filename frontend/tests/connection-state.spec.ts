import { describe, expect, it } from "vitest";
import type { AgentConnection } from "../src/api/contracts";
import { connectionStatus } from "../src/state/connection-state";

const connection: AgentConnection = {
  connectionId: "08e25af2-247d-4c83-8b60-2708050ebdaa",
  clientName: "Claude",
  authenticationMethod: "oauth",
  identityVerification: "registered_client",
  createdAt: "2026-12-12T10:00:00.000Z",
  expiresAt: "2026-12-12T10:30:00.000Z",
  initializedAt: null,
  lastSeenAt: null,
  status: "authorized",
};
const now = Date.parse("2026-12-12T10:05:00.000Z");

describe("Connection presentation state", () => {
  it("does not infer initialization from authorization", () => {
    expect(connectionStatus(connection, now)).toBe("authorized");
  });
  it("distinguishes initialized from recent activity", () => {
    const initialized: AgentConnection = {...connection, status: "initialized", initializedAt: connection.createdAt};
    expect(connectionStatus(initialized, now)).toBe("initialized");
    expect(connectionStatus({...initialized, lastSeenAt: new Date(now - 1000).toISOString()}, now)).toBe("recently_active");
    expect(connectionStatus({...initialized, lastSeenAt: new Date(now + 1000).toISOString()}, now)).toBe("initialized");
  });
  it("prioritizes expiry over activity", () => {
    expect(connectionStatus({...connection, status: "initialized", initializedAt: connection.createdAt, lastSeenAt: connection.expiresAt}, Date.parse(connection.expiresAt))).toBe("expired");
  });
});
