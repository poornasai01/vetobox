import { createHash, randomBytes, randomUUID } from "node:crypto";

import type { Request } from "express";
import type { ExecutionAuthorization } from "../execution/execution-engine.js";

import { MockToolRegistry } from "../tools/mock-tool-registry.js";
import { getCanonicalToolIds } from "../tools/tool-catalog.js";

export const SESSION_COOKIE = "vetobox_session";

export const BROWSER_SESSION_TTL_MS = 8 * 60 * 60 * 1000;

export const PAIRING_TTL_MS = 5 * 60 * 1000;

export const AGENT_SESSION_TTL_MS = 30 * 60 * 1000;

const MAX_BROWSER_SESSIONS = 128;
const MAX_PAIRING_SECRETS = 128;
const MAX_AGENT_CREDENTIALS = 256;
export const MAX_CONNECTIONS_PER_GUEST = 8;

interface BrowserSession {
  readonly sessionId: string;
  readonly expiresAt: number;
}

interface ScopedCredential {
  readonly ownerKey: string;
  readonly expiresAt: number;
}

interface AgentCredential extends ScopedCredential {
  readonly connectionId: string;
  readonly authenticationMethod: "oauth" | "pairing";
  readonly createdAt: number;
  readonly controller: AbortController;
  readonly timer: ReturnType<typeof setTimeout>;
  clientName: string;
  identityVerification: "registered_client" | "self_reported" | "unknown";
  initializedAt: number | null;
  lastSeenAt: number | null;
}

export interface AgentSessionScope extends SessionScope {
  readonly connectionId: string;
  readonly authorization: ExecutionAuthorization;
}

function safeClientName(name: string, fallback: string): string {
  const value = name.trim();
  return /^[\p{L}\p{N}][\p{L}\p{N} ._()-]{0,63}$/u.test(value) &&
    !/[A-Za-z0-9_-]{43}/.test(value)
    ? value
    : fallback;
}

export interface SessionScope {
  readonly sessionId: string;
  readonly allowedToolIds: ReadonlySet<string>;
}

function randomToken(): string {
  return randomBytes(32).toString("base64url");
}

function digest(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function validToken(token: unknown): token is string {
  return typeof token === "string" && /^[A-Za-z0-9_-]{43}$/.test(token);
}

function readCookie(request: Request): string | null {
  const values = (request.get("cookie") ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.startsWith(SESSION_COOKIE + "="));

  if (values.length !== 1) {
    return null;
  }

  const token = values[0]!.slice(SESSION_COOKIE.length + 1);

  return validToken(token) ? token : null;
}

export class SessionCapacityError extends Error {
  constructor() {
    super("Session credential capacity exceeded");
  }
}

export class SessionStore {
  readonly #browsers = new Map<string, BrowserSession>();

  readonly #pairings = new Map<string, ScopedCredential>();

  readonly #agents = new Map<string, AgentCredential>();

  readonly #canonicalToolIds = getCanonicalToolIds(new MockToolRegistry());

  readonly #now: () => number;

  #disposed = false;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  cleanup(): void {
    const now = this.#now();

    for (const [key, browser] of this.#browsers) {
      if (browser.expiresAt <= now) {
        this.#browsers.delete(key);
      }
    }

    for (const [key, pairing] of this.#pairings) {
      if (pairing.expiresAt <= now || !this.#browsers.has(pairing.ownerKey)) {
        this.#pairings.delete(key);
      }
    }
    for (const [key, agent] of this.#agents) {
      if (!this.#isAgentValid(key, agent)) this.#removeAgent(key);
    }
  }

  #browserKey(request: Request): string | null {
    if (this.#disposed) {
      return null;
    }

    this.cleanup();

    const token = readCookie(request);

    if (!token) {
      return null;
    }

    const key = digest(token);

    return this.#browsers.has(key) ? key : null;
  }

  #scope(ownerKey: string): SessionScope | null {
    const owner = this.#browsers.get(ownerKey);

    if (!owner) {
      return null;
    }

    return {
      sessionId: owner.sessionId,

      allowedToolIds: new Set(this.#canonicalToolIds),
    };
  }

  createBrowserSession() {
    if (this.#disposed) {
      throw new Error("Session service disposed");
    }

    this.cleanup();

    if (this.#browsers.size >= MAX_BROWSER_SESSIONS) {
      throw new SessionCapacityError();
    }

    const token = randomToken();

    const sessionId = randomUUID();

    const expiresAt = this.#now() + BROWSER_SESSION_TTL_MS;

    this.#browsers.set(digest(token), {
      sessionId,
      expiresAt,
    });

    return {
      token,
      sessionId,
      expiresAt,
    };
  }

  resolveOperator(request: Request): SessionScope | null {
    const key = this.#browserKey(request);

    return key ? this.#scope(key) : null;
  }

  createPairing(request: Request) {
    const ownerKey = this.#browserKey(request);

    if (!ownerKey) {
      return null;
    }

    // Keep at most one outstanding pairing
    // secret for each browser session.
    for (const [key, pairing] of this.#pairings) {
      if (pairing.ownerKey === ownerKey) {
        this.#pairings.delete(key);
      }
    }

    if (this.#pairings.size >= MAX_PAIRING_SECRETS) {
      throw new SessionCapacityError();
    }

    const owner = this.#browsers.get(ownerKey)!;

    const pairingSecret = randomToken();

    const expiresAt = Math.min(owner.expiresAt, this.#now() + PAIRING_TTL_MS);

    this.#pairings.set(digest(pairingSecret), {
      ownerKey,
      expiresAt,
    });

    return {
      pairingSecret,
      expiresAt,
    };
  }

  redeemPairing(secret: string) {
    if (this.#disposed || !validToken(secret)) {
      return null;
    }

    this.cleanup();

    const key = digest(secret);

    const pairing = this.#pairings.get(key);

    if (!pairing) {
      return null;
    }

    const owner = this.#browsers.get(pairing.ownerKey);

    if (!owner) {
      return null;
    }

    // Issuance and consumption are synchronous; capacity failures do not
    // consume an otherwise valid pairing secret.
    const credential = this.#issueAgent(
      pairing.ownerKey,
      "pairing",
      "MCP client",
    );
    this.#pairings.delete(key);
    return credential;
  }

  issueAgentForSession(sessionId: string, clientName = "OAuth client") {
    if (this.#disposed) {
      return null;
    }

    this.cleanup();

    const entry = [...this.#browsers.entries()].find(
      ([, browser]) => browser.sessionId === sessionId,
    );

    if (!entry) {
      return null;
    }

    return this.#issueAgent(entry[0], "oauth", clientName);
  }

  #issueAgent(
    ownerKey: string,
    authenticationMethod: AgentCredential["authenticationMethod"],
    clientName: string,
  ) {
    const owner = this.#browsers.get(ownerKey)!;
    const count = [...this.#agents.values()].filter(
      (agent) => agent.ownerKey === ownerKey,
    ).length;
    if (
      this.#agents.size >= MAX_AGENT_CREDENTIALS ||
      count >= MAX_CONNECTIONS_PER_GUEST
    ) {
      throw new SessionCapacityError();
    }
    const accessToken = randomToken();
    const key = digest(accessToken);
    const createdAt = this.#now();
    const expiresAt = Math.min(
      owner.expiresAt,
      createdAt + AGENT_SESSION_TTL_MS,
    );
    const controller = new AbortController();
    const timer = setTimeout(
      () => this.#removeAgent(key),
      Math.max(1, expiresAt - createdAt),
    );
    timer.unref();
    this.#agents.set(key, {
      ownerKey,
      expiresAt,
      createdAt,
      controller,
      timer,
      connectionId: randomUUID(),
      authenticationMethod,
      clientName: safeClientName(clientName, "MCP client"),
      identityVerification:
        authenticationMethod === "oauth" ? "registered_client" : "unknown",
      initializedAt: null,
      lastSeenAt: null,
    });
    return { accessToken, expiresAt };
  }

  #isAgentValid(key: string, agent: AgentCredential): boolean {
    const now = this.#now();
    const owner = this.#browsers.get(agent.ownerKey);
    return (
      !this.#disposed &&
      this.#agents.get(key) === agent &&
      !agent.controller.signal.aborted &&
      agent.expiresAt > now &&
      owner !== undefined &&
      owner.expiresAt > now
    );
  }

  #removeAgent(key: string): void {
    const agent = this.#agents.get(key);
    if (!agent) return;
    this.#agents.delete(key);
    clearTimeout(agent.timer);
    agent.controller.abort();
  }

  markAgentInitialized(key: string, reportedName: string): void {
    const agent = this.#agents.get(key);
    if (!agent || !this.#isAgentValid(key, agent)) return;
    const now = this.#now();
    if (agent.initializedAt === null) {
      agent.initializedAt = now;
      if (agent.authenticationMethod === "pairing") {
        const name = safeClientName(reportedName, "MCP client");
        agent.clientName = name;
        agent.identityVerification =
          name === "MCP client" ? "unknown" : "self_reported";
      }
    }
    agent.lastSeenAt = now;
  }

  recordAgentActivity(key: string): void {
    const agent = this.#agents.get(key);
    if (
      agent &&
      this.#isAgentValid(key, agent) &&
      agent.initializedAt !== null
    ) {
      agent.lastSeenAt = this.#now();
    }
  }

  listConnections(request: Request) {
    const ownerKey = this.#browserKey(request);
    if (!ownerKey) return null;
    return [...this.#agents.values()]
      .filter((agent) => agent.ownerKey === ownerKey)
      .map((agent) => ({
        connectionId: agent.connectionId,
        clientName: agent.clientName,
        authenticationMethod: agent.authenticationMethod,
        identityVerification: agent.identityVerification,
        createdAt: new Date(agent.createdAt).toISOString(),
        expiresAt: new Date(agent.expiresAt).toISOString(),
        initializedAt:
          agent.initializedAt === null
            ? null
            : new Date(agent.initializedAt).toISOString(),
        lastSeenAt:
          agent.lastSeenAt === null
            ? null
            : new Date(agent.lastSeenAt).toISOString(),
        status: agent.initializedAt === null ? "authorized" : "initialized",
      }));
  }

  revokeConnection(request: Request, connectionId: string): string | null {
    const ownerKey = this.#browserKey(request);
    if (!ownerKey) return null;
    for (const [key, agent] of this.#agents) {
      if (agent.ownerKey === ownerKey && agent.connectionId === connectionId) {
        this.#removeAgent(key);
        return key;
      }
    }
    return null;
  }

  authenticateAgent(request: Request): string | null {
    if (this.#disposed) {
      return null;
    }

    this.cleanup();

    const authorization = request.get("authorization") ?? "";

    const match = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(authorization);

    if (!match?.[1]) {
      return null;
    }

    const key = digest(match[1]);

    return this.#agents.has(key) ? key : null;
  }

  resolveAgent(credentialKey: string): AgentSessionScope | null {
    if (this.#disposed) {
      return null;
    }

    this.cleanup();

    const credential = this.#agents.get(credentialKey);

    if (!credential) return null;
    const scope = this.#scope(credential.ownerKey);
    if (!scope) return null;
    return {
      ...scope,
      connectionId: credential.connectionId,
      authorization: {
        signal: credential.controller.signal,
        isValid: () => this.#isAgentValid(credentialKey, credential),
      },
    };
  }

  dispose(): void {
    this.#disposed = true;

    this.#browsers.clear();
    this.#pairings.clear();
    for (const key of this.#agents.keys()) this.#removeAgent(key);
  }
}
