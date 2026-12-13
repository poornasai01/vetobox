import { createHash } from "node:crypto";

import type { Server } from "node:http";

import type { AddressInfo } from "node:net";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";

import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { createApplication } from "../../src/application.js";

const ORIGIN = "http://127.0.0.1:3000";

const RESOURCE = ORIGIN + "/mcp";

const CALLBACK = ORIGIN + "/oauth/test-callback";

const CLIENT = "vetobox-local-test";

const VERIFIER = "v".repeat(64);

const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");

describe("Guest OAuth authorization", () => {
  let application: ReturnType<typeof createApplication>;

  let server: Server;

  let baseUrl: string;

  beforeEach(async () => {
    application = createApplication({
      databasePath: ":memory:",

      secureCookies: false,

      publicOrigin: ORIGIN,
    });

    await new Promise<void>((resolve, reject) => {
      server = application.app.listen(
        0,

        "127.0.0.1",

        (error?: Error) => {
          if (error) reject(error);
          else resolve();
        },
      );
    });

    const address = server.address() as AddressInfo;

    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    await application.stopAcceptingRequests();

    await new Promise<void>((resolve) => {
      server.close(() => resolve());

      server.closeAllConnections();
    });

    await application.dispose();
  });

  async function guest() {
    const response = await fetch(
      baseUrl + "/api/session",

      {
        method: "POST",

        headers: {
          "Content-Type": "application/json",
        },

        body: "{}",
      },
    );

    expect(response.status).toBe(201);

    return {
      cookie: response.headers.get("set-cookie")!.split(";")[0]!,

      body: await response.json(),
    };
  }

  async function begin(overrides: Record<string, string> = {}) {
    const query = new URLSearchParams({
      client_id: CLIENT,

      redirect_uri: CALLBACK,

      response_type: "code",

      code_challenge: CHALLENGE,

      code_challenge_method: "S256",

      state: "test-state",

      resource: RESOURCE,

      ...overrides,
    });

    return fetch(
      baseUrl + "/authorize?" + query,

      {
        redirect: "manual",
      },
    );
  }

  async function transaction() {
    const response = await begin();

    expect(response.status).toBe(200);

    expect(response.headers.get("referrer-policy")).toBe("same-origin");
    expect(response.headers.get("content-security-policy")).toContain("form-action 'self';");

    const html = await response.text();

    const transaction = html.match(
      /name="transaction"\s+value="([A-Za-z0-9_-]+)"/,
    )?.[1];

    const completionSecret = html.match(
      /name="completionSecret"\s+value="([A-Za-z0-9_-]+)"/,
    )?.[1];

    expect(transaction).toBeDefined();

    expect(completionSecret).toBeDefined();

    return {
      transaction: transaction!,

      completionSecret: completionSecret!,
    };
  }

  async function linkingSecret(cookie: string): Promise<string> {
    const response = await fetch(
      baseUrl + "/api/oauth/link-secret",

      {
        method: "POST",

        headers: {
          Cookie: cookie,

          Origin: ORIGIN,

          "Content-Type": "application/json",
        },

        body: "{}",
      },
    );

    expect(response.status).toBe(201);

    const data = await response.json();

    expect(data.linkingSecret).toMatch(/^[A-Za-z0-9_-]{43}$/);

    return data.linkingSecret;
  }

  function bindGuest(
    pending: {
      transaction: string;
      completionSecret: string;
    },

    secret: string,
  ) {
    return fetch(
      baseUrl + "/oauth/link",

      {
        method: "POST",

        headers: {
          Origin: ORIGIN,

          "Content-Type": "application/x-www-form-urlencoded",
        },

        body: new URLSearchParams({
          transaction: pending.transaction,

          completionSecret: pending.completionSecret,

          linkingSecret: secret,
        }),
      },
    );
  }

  async function linkedTransaction(cookie: string) {
    const secret = await linkingSecret(cookie);

    const pending = await transaction();

    expect(
      (
        await bindGuest(
          pending,

          secret,
        )
      ).status,
    ).toBe(200);

    return pending;
  }

  function inspectTransaction(
    cookie: string,

    transaction: string,
  ) {
    return fetch(
      baseUrl + "/api/oauth/inspect",

      {
        method: "POST",

        headers: {
          Cookie: cookie,

          Origin: ORIGIN,

          "Content-Type": "application/json",
        },

        body: JSON.stringify({
          transaction,
        }),
      },
    );
  }

  function consent(
    cookie: string,

    transaction: string,

    decision = "approved",

    origin = ORIGIN,
  ) {
    return fetch(
      baseUrl + "/api/oauth/consent",

      {
        method: "POST",

        headers: {
          Cookie: cookie,

          Origin: origin,

          "Content-Type": "application/json",
        },

        body: JSON.stringify({
          transaction,
          decision,
        }),
      },
    );
  }

  function complete(
    transaction: string,

    completionSecret: string,
  ) {
    return fetch(
      baseUrl + "/oauth/complete",

      {
        method: "POST",

        redirect: "manual",

        headers: {
          Origin: ORIGIN,

          "Content-Type": "application/x-www-form-urlencoded",
        },

        body: new URLSearchParams({
          transaction,
          completionSecret,
        }),
      },
    );
  }

  function exchange(
    code: string,

    overrides: Record<string, string> = {},
  ) {
    return fetch(
      baseUrl + "/token",

      {
        method: "POST",

        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
        },

        body: new URLSearchParams({
          grant_type: "authorization_code",

          client_id: CLIENT,

          code,

          redirect_uri: CALLBACK,

          code_verifier: VERIFIER,

          resource: RESOURCE,

          ...overrides,
        }),
      },
    );
  }

  it("publishes truthful OAuth metadata", async () => {
    const response = await fetch(
      baseUrl + "/.well-known/oauth-authorization-server",
    );

    expect(response.status).toBe(200);

    const data = await response.json();

    expect(data.grant_types_supported).toEqual(["authorization_code"]);

    expect(data.code_challenge_methods_supported).toEqual(["S256"]);

    expect(data.registration_endpoint).toBeUndefined();
  });

  it("publishes the exact protected resource", async () => {
    const response = await fetch(
      baseUrl + "/.well-known/oauth-protected-resource/mcp",
    );

    expect(await response.json()).toMatchObject({
      resource: RESOURCE,

      authorization_servers: [ORIGIN + "/"],
    });
  });

  it("advertises discovery for unauthenticated MCP", async () => {
    const response = await fetch(baseUrl + "/mcp");

    expect(response.status).toBe(401);

    expect(response.headers.get("www-authenticate")).toContain(
      ORIGIN + "/.well-known/oauth-protected-resource/mcp",
    );
  });

  it("rejects an unregistered redirect", async () => {
    const response = await begin({
      redirect_uri: "https://evil.example/callback",
    });

    expect(response.status).toBe(400);

    expect(response.headers.get("location")).toBeNull();
  });

  it("rejects non-S256 authorization", async () => {
    const response = await begin({
      code_challenge_method: "plain",
    });

    expect(response.status).toBe(302);

    expect(response.headers.get("location")).toContain("error=");
  });

  it("rejects consent without an operator cookie", async () => {
    const pending = await transaction();

    const response = await consent(
      "",

      pending.transaction,
    );

    expect(response.status).toBe(403);
  });

  it("rejects cross-origin consent", async () => {
    const owner = await guest();

    const pending = await linkedTransaction(owner.cookie);

    const response = await consent(
      owner.cookie,

      pending.transaction,

      "approved",

      "https://evil.example",
    );

    expect(response.status).toBe(403);
  });

  it("does not complete without consent", async () => {
    const pending = await transaction();

    const response = await complete(
      pending.transaction,

      pending.completionSecret,
    );

    expect(response.status).toBe(200);

    expect(response.headers.get("location")).toBeNull();
  });

  it("preserves guest binding when continuing before consent", async () => {
    const owner = await guest();
    const pending = await linkedTransaction(owner.cookie);
    const response = await complete(pending.transaction, pending.completionSecret);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(response.headers.get("content-security-policy")).toContain(
      "form-action 'self' https://claude.ai/api/mcp/auth_callback;",
    );
    expect(html).toContain("The connection is now linked");
    expect(html).not.toContain('action="/oauth/link"');
    expect(html).toContain('action="/oauth/complete"');
    expect(html).toContain("/api/oauth/consent#" + pending.transaction);
    expect((await inspectTransaction(owner.cookie, pending.transaction)).status).toBe(200);
    expect((await consent(owner.cookie, pending.transaction, "approved")).status).toBe(200);
    expect((await complete(pending.transaction, pending.completionSecret)).status).toBe(303);
  });

  it("returns access_denied after human denial", async () => {
    const owner = await guest();

    const pending = await linkedTransaction(owner.cookie);

    expect(
      (
        await consent(
          owner.cookie,

          pending.transaction,

          "denied",
        )
      ).status,
    ).toBe(200);

    const response = await complete(
      pending.transaction,

      pending.completionSecret,
    );

    expect(response.status).toBe(303);

    const redirect = new URL(response.headers.get("location")!);

    expect(redirect.searchParams.get("error")).toBe("access_denied");

    expect(redirect.searchParams.get("state")).toBe("test-state");
  });

  it("completes PKCE exchange and blocks code replay", async () => {
    const owner = await guest();

    const pending = await linkedTransaction(owner.cookie);

    expect(
      (
        await consent(
          owner.cookie,

          pending.transaction,
        )
      ).status,
    ).toBe(200);

    const response = await complete(
      pending.transaction,

      pending.completionSecret,
    );

    expect(response.status).toBe(303);

    const redirect = new URL(response.headers.get("location")!);

    const code = redirect.searchParams.get("code")!;

    expect(redirect.searchParams.get("state")).toBe("test-state");

    const wrongVerifier = await exchange(
      code,

      {
        code_verifier: "w".repeat(64),
      },
    );

    expect(wrongVerifier.status).toBe(400);

    const tokenResponse = await exchange(code);

    expect(tokenResponse.status).toBe(200);

    const token = await tokenResponse.json();

    expect(token.token_type).toBe("Bearer");

    expect(token.access_token).toMatch(/^[A-Za-z0-9_-]{43}$/);

    expect(token.refresh_token).toBeUndefined();

    expect((await exchange(code)).status).toBe(400);

    const operatorResponse = await fetch(
      baseUrl + "/api/session",

      {
        headers: {
          Authorization: `Bearer ${token.access_token}`,
        },
      },
    );

    expect(operatorResponse.status).toBe(401);

    const client = new Client({
      name: "vetobox-oauth-proof",

      version: "0.1.0",
    });

    const transport = new StreamableHTTPClientTransport(
      new URL(baseUrl + "/mcp"),

      {
        requestInit: {
          headers: {
            Authorization: `Bearer ${token.access_token}`,
          },
        },
      },
    );

    try {
      await client.connect(transport);

      const catalog = await client.listTools();
      const connectionResponse = await fetch(
        baseUrl + "/api/session/connections",
        {
          headers: { Cookie: owner.cookie },
        },
      );
      expect(connectionResponse.status).toBe(200);
      expect(await connectionResponse.json()).toMatchObject({
        connections: [
          {
            authenticationMethod: "oauth",
            clientName: "VetoBox local test client",
            identityVerification: "registered_client",
            status: "initialized",
          },
        ],
      });

      expect(catalog.tools.map((tool) => tool.name).sort()).toEqual([
        "discover_tools",

        "execute_guarded_script",
        "get_execution_status",
      ]);
    } finally {
      try {
        if (transport.sessionId) {
          await transport.terminateSession();
        }
      } finally {
        await client.close();
      }
    }
  });
  it("rejects consent for an unbound transaction", async () => {
    const owner = await guest();

    const pending = await transaction();

    expect(
      (
        await consent(
          owner.cookie,

          pending.transaction,
        )
      ).status,
    ).toBe(400);
  });

  it("prevents another guest from inspecting or deciding a linked transaction", async () => {
    const owner = await guest();

    const other = await guest();

    const pending = await linkedTransaction(owner.cookie);

    expect(
      (
        await inspectTransaction(
          other.cookie,

          pending.transaction,
        )
      ).status,
    ).toBe(400);

    expect(
      (
        await consent(
          other.cookie,

          pending.transaction,
        )
      ).status,
    ).toBe(400);

    expect(
      (
        await consent(
          other.cookie,

          pending.transaction,

          "denied",
        )
      ).status,
    ).toBe(400);

    expect(
      (
        await inspectTransaction(
          owner.cookie,

          pending.transaction,
        )
      ).status,
    ).toBe(200);

    expect(
      (
        await consent(
          owner.cookie,

          pending.transaction,
        )
      ).status,
    ).toBe(200);
  });

  it("rejects replay of a consumed linking secret", async () => {
    const owner = await guest();

    const secret = await linkingSecret(owner.cookie);

    const first = await transaction();

    const second = await transaction();

    expect(
      (
        await bindGuest(
          first,

          secret,
        )
      ).status,
    ).toBe(200);

    expect(
      (
        await bindGuest(
          second,

          secret,
        )
      ).status,
    ).toBe(400);
  });

  it("rejects a linking secret request without a browser credential", async () => {
    const response = await fetch(
      baseUrl + "/api/oauth/link-secret",

      {
        method: "POST",

        headers: {
          Origin: ORIGIN,

          "Content-Type": "application/json",
        },

        body: "{}",
      },
    );

    expect(response.status).toBe(403);
  });

  it("rejects an authorization request for another resource", async () => {
    const response = await begin({
      resource: "https://other.example/mcp",
    });

    expect(response.status).toBe(302);

    expect(response.headers.get("location")).toContain("error=");
  });

  it("rejects token exchange for another resource", async () => {
    const owner = await guest();

    const pending = await linkedTransaction(owner.cookie);

    expect(
      (
        await consent(
          owner.cookie,

          pending.transaction,
        )
      ).status,
    ).toBe(200);

    const response = await complete(
      pending.transaction,

      pending.completionSecret,
    );

    expect(response.status).toBe(303);

    const code = new URL(response.headers.get("location")!).searchParams.get(
      "code",
    )!;

    expect(
      (
        await exchange(code, {
          resource: "https://other.example/mcp",
        })
      ).status,
    ).toBe(400);

    expect((await exchange(code)).status).toBe(200);
  });

  it("rejects invalid PKCE verifier boundaries", async () => {
    for (const verifier of [
      "v".repeat(42),

      "v".repeat(129),

      "v".repeat(43) + "!",
    ]) {
      const response = await exchange(
        "a".repeat(43),

        {
          code_verifier: verifier,
        },
      );

      expect(response.status).toBe(400);

      expect(await response.json()).toMatchObject({
        error: "invalid_grant",
      });
    }
  });
});
