import type { AgentConnection } from "../api/contracts";

// Recency is a presentation hint, not proof of an open socket.
export function connectionStatus(connection: AgentConnection, now: number): "expired" | "authorized" | "initialized" | "recently_active" {
  if (Date.parse(connection.expiresAt) <= now) return "expired";
  if (connection.status === "authorized") return "authorized";
  const lastSeen = connection.lastSeenAt === null ? NaN : Date.parse(connection.lastSeenAt);
  if (Number.isFinite(lastSeen) && lastSeen <= now && now - lastSeen <= 30_000) return "recently_active";
  return "initialized";
}
