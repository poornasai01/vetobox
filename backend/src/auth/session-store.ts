import { createHash, randomBytes, randomUUID } from "node:crypto";

import type { Request } from "express";

import { MockToolRegistry } from "../tools/mock-tool-registry.js";
import { getCanonicalToolIds } from "../tools/tool-catalog.js";

export const SESSION_COOKIE = "vetobox_session";

export const BROWSER_SESSION_TTL_MS = 8 * 60 * 60 * 1000;

export const PAIRING_TTL_MS = 5 * 60 * 1000;

export const AGENT_SESSION_TTL_MS = 30 * 60 * 1000;

const MAX_BROWSER_SESSIONS = 128;
const MAX_PAIRING_SECRETS = 128;
const MAX_AGENT_CREDENTIALS = 256;

interface BrowserSession {
  readonly sessionId: string;
  readonly expiresAt: number;
}

interface ScopedCredential {
  readonly ownerKey: string;
  readonly expiresAt: number;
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

  readonly #agents = new Map<string, ScopedCredential>();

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

    for (const credentials of [this.#pairings, this.#agents]) {
      for (const [key, credential] of credentials) {
        if (
          credential.expiresAt <= now ||
          !this.#browsers.has(credential.ownerKey)
        ) {
          credentials.delete(key);
        }
      }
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

    if (this.#agents.size >= MAX_AGENT_CREDENTIALS) {
      throw new SessionCapacityError();
    }

    // Consume before issuing the new credential.
    // This function is synchronous, so concurrent
    // redemption cannot consume the secret twice.
    this.#pairings.delete(key);

    const accessToken = randomToken();

    const expiresAt = Math.min(
      owner.expiresAt,
      this.#now() + AGENT_SESSION_TTL_MS,
    );

    this.#agents.set(digest(accessToken), {
      ownerKey: pairing.ownerKey,
      expiresAt,
    });

    return {
      accessToken,
      expiresAt,
    };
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

  resolveAgent(credentialKey: string): SessionScope | null {
    if (this.#disposed) {
      return null;
    }

    this.cleanup();

    const credential = this.#agents.get(credentialKey);

    return credential ? this.#scope(credential.ownerKey) : null;
  }

  dispose(): void {
    this.#disposed = true;

    this.#browsers.clear();
    this.#pairings.clear();
    this.#agents.clear();
  }
}
