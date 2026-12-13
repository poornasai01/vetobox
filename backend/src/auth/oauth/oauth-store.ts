import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

import { OAUTH_LIMITS } from "./oauth-config.js";

function randomToken(): string {
  return randomBytes(32).toString("base64url");
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function validOAuthToken(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
}

export interface OAuthAuthorizationRequest {
  readonly clientId: string;

  readonly redirectUri: string;

  readonly codeChallenge: string;

  readonly resource: string;

  readonly state: string | undefined;
}

interface AuthorizationTransaction {
  readonly request: OAuthAuthorizationRequest;

  readonly completionDigest: string;

  readonly expiresAt: number;

  decision: "pending" | "approved" | "denied";

  sessionId: string | null;
}

interface AuthorizationCode {
  readonly request: OAuthAuthorizationRequest;

  readonly sessionId: string;

  readonly expiresAt: number;
}

export class OAuthStore {
  readonly #transactions = new Map<string, AuthorizationTransaction>();

  readonly #links = new Map<
    string,
    {
      readonly sessionId: string;
      readonly expiresAt: number;
    }
  >();

  readonly #codes = new Map<string, AuthorizationCode>();

  readonly #now: () => number;

  #disposed = false;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  cleanup(): void {
    const now = this.#now();

    for (const [key, value] of this.#links) {
      if (value.expiresAt <= now) {
        this.#links.delete(key);
      }
    }

    for (const [key, value] of this.#transactions) {
      if (value.expiresAt <= now) {
        this.#transactions.delete(key);
      }
    }

    for (const [key, value] of this.#codes) {
      if (value.expiresAt <= now) {
        this.#codes.delete(key);
      }
    }
  }

  createLink(sessionId: string) {
    this.cleanup();

    if (this.#disposed) {
      return null;
    }

    // Only one outstanding linking secret per guest.
    for (const [key, link] of this.#links) {
      if (link.sessionId === sessionId) {
        this.#links.delete(key);
      }
    }

    if (this.#links.size >= OAUTH_LIMITS.maxTransactions) {
      return null;
    }

    const linkingSecret = randomToken();

    const expiresAt = this.#now() + OAUTH_LIMITS.transactionTtlMs;

    this.#links.set(digest(linkingSecret), {
      sessionId,
      expiresAt,
    });

    return {
      linkingSecret,
      expiresAt,
    };
  }

  bind(
    transaction: string,
    completionSecret: string,
    linkingSecret: string,
  ): boolean {
    this.cleanup();

    if (
      this.#disposed ||
      !validOAuthToken(transaction) ||
      !validOAuthToken(completionSecret) ||
      !validOAuthToken(linkingSecret)
    ) {
      return false;
    }

    const entry = this.#transactions.get(digest(transaction));

    const linkKey = digest(linkingSecret);

    const link = this.#links.get(linkKey);

    if (
      !entry ||
      !link ||
      entry.decision !== "pending" ||
      entry.sessionId !== null ||
      !timingSafeEqual(
        Buffer.from(entry.completionDigest, "hex"),
        Buffer.from(digest(completionSecret), "hex"),
      )
    ) {
      return false;
    }

    // Consume the secret and bind the transaction
    // synchronously before any consent is permitted.
    this.#links.delete(linkKey);

    entry.sessionId = link.sessionId;

    return true;
  }

  begin(request: OAuthAuthorizationRequest) {
    this.cleanup();

    if (
      this.#disposed ||
      this.#transactions.size >= OAUTH_LIMITS.maxTransactions
    ) {
      return null;
    }

    const transaction = randomToken();

    const completionSecret = randomToken();

    this.#transactions.set(digest(transaction), {
      request: { ...request },

      completionDigest: digest(completionSecret),

      expiresAt: this.#now() + OAUTH_LIMITS.transactionTtlMs,

      decision: "pending",

      sessionId: null,
    });

    return {
      transaction,
      completionSecret,
    };
  }

  inspect(transaction: string, sessionId: string) {
    this.cleanup();

    if (this.#disposed || !validOAuthToken(transaction)) {
      return null;
    }

    const entry = this.#transactions.get(digest(transaction));

    if (
      !entry ||
      entry.decision !== "pending" ||
      entry.sessionId !== sessionId
    ) {
      return null;
    }

    return {
      clientId: entry.request.clientId,

      redirectUri: entry.request.redirectUri,

      expiresAt: entry.expiresAt,
    };
  }

  decide(
    transaction: string,
    sessionId: string,
    decision: "approved" | "denied",
  ): boolean {
    this.cleanup();

    if (this.#disposed || !validOAuthToken(transaction)) {
      return false;
    }

    const entry = this.#transactions.get(digest(transaction));

    if (
      !entry ||
      entry.decision !== "pending" ||
      entry.sessionId !== sessionId
    ) {
      return false;
    }

    entry.decision = decision;

    return true;
  }

  complete(transaction: string, completionSecret: string) {
    this.cleanup();

    if (
      this.#disposed ||
      !validOAuthToken(transaction) ||
      !validOAuthToken(completionSecret)
    ) {
      return {
        status: "invalid",
      } as const;
    }

    const key = digest(transaction);

    const entry = this.#transactions.get(key);

    if (
      !entry ||
      !timingSafeEqual(
        Buffer.from(entry.completionDigest, "hex"),

        Buffer.from(digest(completionSecret), "hex"),
      )
    ) {
      return {
        status: "invalid",
      } as const;
    }

    if (entry.decision === "pending") {
      return {
        status: "pending",
        linked: entry.sessionId !== null,
      } as const;
    }

    if (entry.decision === "denied") {
      this.#transactions.delete(key);

      return {
        status: "denied",

        request: entry.request,
      } as const;
    }

    if (
      !entry.sessionId ||
      this.#codes.size >= OAUTH_LIMITS.maxAuthorizationCodes
    ) {
      return {
        status: "invalid",
      } as const;
    }

    const code = randomToken();

    this.#transactions.delete(key);

    this.#codes.set(digest(code), {
      request: entry.request,

      sessionId: entry.sessionId,

      expiresAt: this.#now() + OAUTH_LIMITS.authorizationCodeTtlMs,
    });

    return {
      status: "approved",

      request: entry.request,

      code,
    } as const;
  }

  challenge(clientId: string, code: string): string | null {
    this.cleanup();

    if (this.#disposed || !validOAuthToken(code)) {
      return null;
    }

    const entry = this.#codes.get(digest(code));

    if (!entry || entry.request.clientId !== clientId) {
      return null;
    }

    return entry.request.codeChallenge;
  }

  consume(
    clientId: string,
    code: string,
    redirectUri: string | undefined,
    resource: string,
  ): string | null {
    this.cleanup();

    if (this.#disposed || !validOAuthToken(code)) {
      return null;
    }

    const key = digest(code);

    const entry = this.#codes.get(key);

    if (
      !entry ||
      entry.request.clientId !== clientId ||
      entry.request.redirectUri !== redirectUri ||
      entry.request.resource !== resource
    ) {
      return null;
    }

    this.#codes.delete(key);

    return entry.sessionId;
  }

  dispose(): void {
    this.#disposed = true;

    this.#transactions.clear();

    this.#links.clear();

    this.#codes.clear();
  }
}
