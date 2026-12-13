import { describe, expect, it } from "vitest";

import { OAuthStore } from "../../src/auth/oauth/oauth-store.js";

import {
  OAUTH_LIMITS,
  createOAuthConfiguration,
} from "../../src/auth/oauth/oauth-config.js";

const request = {
  clientId: "vetobox-test",

  redirectUri: "https://example.com/callback",

  codeChallenge: "a".repeat(43),

  resource: "https://vetobox.example/mcp",

  state: "test-state",
};

function boundTransaction(store: OAuthStore, sessionId = "owner-a") {
  const transaction = store.begin(request)!;

  const link = store.createLink(sessionId)!;

  expect(
    store.bind(
      transaction.transaction,

      transaction.completionSecret,

      link.linkingSecret,
    ),
  ).toBe(true);

  return transaction;
}

describe("OAuth configuration", () => {
  it("accepts an HTTPS production origin", () => {
    const config = createOAuthConfiguration(
      "https://vetobox.example",

      true,
    );

    expect(config.resource.href).toBe("https://vetobox.example/mcp");
  });

  it("accepts local loopback development", () => {
    expect(
      createOAuthConfiguration(
        "http://127.0.0.1:3000",

        false,
      ).origin,
    ).toBe("http://127.0.0.1:3000");
  });

  it.each([
    "http://example.com",
    "https://example.com/path",
    "https://example.com?query=1",
    "https://example.com#fragment",
    "https://user@example.com",
  ])("rejects unsafe origin %s", (origin) => {
    expect(() =>
      createOAuthConfiguration(
        origin,

        true,
      ),
    ).toThrow();
  });

  it("rejects HTTP in secure production mode", () => {
    expect(() =>
      createOAuthConfiguration(
        "http://127.0.0.1:3000",

        true,
      ),
    ).toThrow();
  });
});

describe("OAuth transaction store", () => {
  it("does not issue a code before consent", () => {
    const store = new OAuthStore();

    const transaction = boundTransaction(store);

    expect(
      store.complete(
        transaction.transaction,

        transaction.completionSecret,
      ),
    ).toEqual({
      status: "pending",
      linked: true,
    });
  });

  it("requires the matching completion secret", () => {
    const store = new OAuthStore();

    const transaction = boundTransaction(store);

    store.decide(
      transaction.transaction,

      "owner-a",

      "approved",
    );

    expect(
      store.complete(
        transaction.transaction,

        "z".repeat(43),
      ),
    ).toEqual({
      status: "invalid",
    });
  });

  it("consumes consent only once", () => {
    const store = new OAuthStore();

    const transaction = boundTransaction(store);

    expect(
      store.decide(
        transaction.transaction,

        "owner-a",

        "approved",
      ),
    ).toBe(true);

    expect(
      store.decide(
        transaction.transaction,

        "owner-b",

        "approved",
      ),
    ).toBe(false);
  });

  it("issues a code bound to the approving owner", () => {
    const store = new OAuthStore();

    const transaction = boundTransaction(store);

    store.decide(
      transaction.transaction,

      "owner-a",

      "approved",
    );

    const completed = store.complete(
      transaction.transaction,

      transaction.completionSecret,
    );

    expect(completed.status).toBe("approved");

    if (completed.status !== "approved") {
      throw new Error("Expected approved transaction");
    }

    expect(
      store.consume(
        request.clientId,

        completed.code,

        request.redirectUri,

        request.resource,
      ),
    ).toBe("owner-a");

    expect(
      store.consume(
        request.clientId,

        completed.code,

        request.redirectUri,

        request.resource,
      ),
    ).toBeNull();
  });

  it("rejects wrong client, redirect and resource", () => {
    const store = new OAuthStore();

    const transaction = boundTransaction(store);

    store.decide(
      transaction.transaction,

      "owner-a",

      "approved",
    );

    const completed = store.complete(
      transaction.transaction,

      transaction.completionSecret,
    );

    if (completed.status !== "approved") {
      throw new Error("Expected approved transaction");
    }

    expect(
      store.consume(
        "other-client",

        completed.code,

        request.redirectUri,

        request.resource,
      ),
    ).toBeNull();

    expect(
      store.consume(
        request.clientId,

        completed.code,

        "https://evil.example/callback",

        request.resource,
      ),
    ).toBeNull();

    expect(
      store.consume(
        request.clientId,

        completed.code,

        request.redirectUri,

        "https://other.example/mcp",
      ),
    ).toBeNull();
  });

  it("does not issue a code for denied consent", () => {
    const store = new OAuthStore();

    const transaction = boundTransaction(store);

    store.decide(
      transaction.transaction,

      "owner-a",

      "denied",
    );

    expect(
      store.complete(
        transaction.transaction,

        transaction.completionSecret,
      ).status,
    ).toBe("denied");

    expect(
      store.complete(
        transaction.transaction,

        transaction.completionSecret,
      ).status,
    ).toBe("invalid");
  });

  it("expires authorization transactions", () => {
    let now = Date.now();

    const store = new OAuthStore(() => now);

    const transaction = boundTransaction(store);

    now += OAUTH_LIMITS.transactionTtlMs;

    expect(
      store.decide(
        transaction.transaction,

        "owner-a",

        "approved",
      ),
    ).toBe(false);
  });

  it("expires issued authorization codes", () => {
    let now = Date.now();

    const store = new OAuthStore(() => now);

    const transaction = boundTransaction(store);

    store.decide(
      transaction.transaction,

      "owner-a",

      "approved",
    );

    const completed = store.complete(
      transaction.transaction,

      transaction.completionSecret,
    );

    if (completed.status !== "approved") {
      throw new Error("Expected approved transaction");
    }

    now += OAUTH_LIMITS.authorizationCodeTtlMs;

    expect(
      store.challenge(
        request.clientId,

        completed.code,
      ),
    ).toBeNull();
  });

  it("rejects transactions after disposal", () => {
    const store = new OAuthStore();

    const transaction = store.begin(request)!;

    store.dispose();

    expect(
      store.inspect(
        transaction.transaction,

        "owner-a",
      ),
    ).toBeNull();

    expect(store.begin(request)).toBeNull();
  });

  it("enforces transaction capacity", () => {
    const store = new OAuthStore();

    for (let index = 0; index < OAUTH_LIMITS.maxTransactions; index += 1) {
      expect(store.begin(request)).not.toBeNull();
    }

    expect(store.begin(request)).toBeNull();
  });

  it("rejects consent before guest binding", () => {
    const store = new OAuthStore();

    const pending = store.begin(request)!;

    expect(
      store.decide(
        pending.transaction,

        "owner-a",

        "approved",
      ),
    ).toBe(false);
  });

  it("rejects inspection and decisions by another guest", () => {
    const store = new OAuthStore();

    const pending = boundTransaction(store);

    expect(
      store.inspect(
        pending.transaction,

        "owner-b",
      ),
    ).toBeNull();

    expect(
      store.decide(
        pending.transaction,

        "owner-b",

        "approved",
      ),
    ).toBe(false);

    expect(
      store.decide(
        pending.transaction,

        "owner-b",

        "denied",
      ),
    ).toBe(false);

    expect(
      store.inspect(
        pending.transaction,

        "owner-a",
      ),
    ).not.toBeNull();

    expect(
      store.decide(
        pending.transaction,

        "owner-a",

        "approved",
      ),
    ).toBe(true);
  });

  it("requires completion proof to bind a guest", () => {
    const store = new OAuthStore();

    const pending = store.begin(request)!;

    const link = store.createLink("owner-a")!;

    expect(
      store.bind(
        pending.transaction,

        "z".repeat(43),

        link.linkingSecret,
      ),
    ).toBe(false);

    expect(
      store.bind(
        pending.transaction,

        pending.completionSecret,

        link.linkingSecret,
      ),
    ).toBe(true);
  });

  it("prevents linking secret replay and rebinding", () => {
    const store = new OAuthStore();

    const first = store.begin(request)!;

    const second = store.begin(request)!;

    const link = store.createLink("owner-a")!;

    expect(
      store.bind(
        first.transaction,

        first.completionSecret,

        link.linkingSecret,
      ),
    ).toBe(true);

    expect(
      store.bind(
        second.transaction,

        second.completionSecret,

        link.linkingSecret,
      ),
    ).toBe(false);

    const otherLink = store.createLink("owner-b")!;

    expect(
      store.bind(
        first.transaction,

        first.completionSecret,

        otherLink.linkingSecret,
      ),
    ).toBe(false);
  });

  it("invalidates replaced linking secrets", () => {
    const store = new OAuthStore();

    const pending = store.begin(request)!;

    const oldLink = store.createLink("owner-a")!;

    const newLink = store.createLink("owner-a")!;

    expect(
      store.bind(
        pending.transaction,

        pending.completionSecret,

        oldLink.linkingSecret,
      ),
    ).toBe(false);

    expect(
      store.bind(
        pending.transaction,

        pending.completionSecret,

        newLink.linkingSecret,
      ),
    ).toBe(true);
  });

  it("rejects expired linking secrets", () => {
    let now = Date.now();

    const store = new OAuthStore(() => now);

    const link = store.createLink("owner-a")!;

    now += OAUTH_LIMITS.transactionTtlMs;

    const pending = store.begin(request)!;

    expect(
      store.bind(
        pending.transaction,

        pending.completionSecret,

        link.linkingSecret,
      ),
    ).toBe(false);
  });
});
