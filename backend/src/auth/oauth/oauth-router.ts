import { randomBytes } from "node:crypto";

import express, { Router, type Response } from "express";

import { z } from "zod";

import { authorizationHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/authorize.js";

import { tokenHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/token.js";

import {
  InvalidGrantError,
  InvalidRequestError,
  InvalidScopeError,
  ServerError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";

import type { OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";

import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";

import { type SessionStore } from "../session-store.js";

import {
  MCP_SCOPE,
  OAUTH_LIMITS,
  type OAuthConfiguration,
} from "./oauth-config.js";

import { OAuthStore } from "./oauth-store.js";

const credentialSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

const inspectSchema = z.strictObject({
  transaction: credentialSchema,
});

const consentSchema = z.strictObject({
  transaction: credentialSchema,

  decision: z.enum(["approved", "denied"]),
});

const completionSchema = z.strictObject({
  transaction: credentialSchema,

  completionSecret: credentialSchema,
});

const linkingSchema = z.strictObject({
  transaction: credentialSchema,

  completionSecret: credentialSchema,

  linkingSecret: credentialSchema,
});

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function html(
  response: Response,
  title: string,
  body: string,
  script = "",
  allowClaudeCallback = false,
): void {
  const nonce = randomBytes(24).toString("base64");

  response.set({
    "Cache-Control": "no-store",

    "Referrer-Policy": "same-origin",

    "Content-Security-Policy":
      "default-src 'none'; " +
      "frame-ancestors 'none'; " +
      "base-uri 'none'; " +
      (allowClaudeCallback
        ? "form-action 'self' https://claude.ai/api/mcp/auth_callback; "
        : "form-action 'self'; ") +
      "connect-src 'self'; " +
      `script-src 'nonce-${nonce}'; ` +
      `style-src 'nonce-${nonce}'`,
  });

  response.type("html").send(`
<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport"
      content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} | VetoBox</title>
<style nonce="${nonce}">
  body {
    font-family: system-ui, sans-serif;
    background: #f5f4f8;
    color: #262338;
    margin: 0;
    padding: 24px;
  }

  main {
    max-width: 620px;
    margin: 48px auto;
    padding: 32px;
    background: white;
    border: 1px solid #ddd9e8;
    border-radius: 18px;
  }

  h1 { font-size: 26px; }

  p { line-height: 1.6; }

  input, button {
    box-sizing: border-box;
    width: 100%;
    padding: 12px;
    margin: 8px 0;
    border-radius: 8px;
    font: inherit;
  }

  input {
    border: 1px solid #aaa5b5;
  }

  button {
    border: 1px solid #7052b5;
    background: #7052b5;
    color: white;
    cursor: pointer;
  }

  button.secondary {
    color: #262338;
    background: white;
  }

  code {
    display: block;
    overflow-wrap: anywhere;
    padding: 14px;
    background: #f2eef9;
    border-radius: 8px;
    user-select: all;
  }
</style>
</head>
<body>
<main>
<p><strong>VetoBox</strong> / Secure connection</p>
<h1>${escapeHtml(title)}</h1>
${body}
</main>
${script ? `<script nonce="${nonce}">${script}</script>` : ""}
</body>
</html>
`);
}

function showAuthorizationPage(
  response: Response,
  transaction: string,
  completionSecret: string,
  clientId: string,
  linked = false,
): void {
  html(
    response,

    "Connect an AI client",

    `
<p>Client: <strong>${escapeHtml(clientId)}</strong></p>

<p>This connection requests access to your
simulated VetoBox tools. It cannot approve
sensitive operations.</p>

${
  linked
    ? `
<p>The connection is now linked to your guest
environment.</p>

<p>Copy this authorization reference:</p>

<code>${escapeHtml(transaction)}</code>

<p>In your original guest browser, review this reference and click Authorize.
Only then return here and continue.</p>
<p>If this is your original guest browser,
<a href="/api/oauth/consent#${escapeHtml(transaction)}" target="_blank" rel="noopener noreferrer">Review connection in a new tab</a>.</p>
`
    : `
<p>Open <strong>/api/oauth/consent</strong>
in your original VetoBox guest browser.</p>

<p>Generate a temporary linking secret there,
then enter it below.</p>

<form method="post" action="/oauth/link">

<input type="hidden" name="transaction"
value="${escapeHtml(transaction)}">

<input type="hidden" name="completionSecret"
value="${escapeHtml(completionSecret)}">

<label for="linkingSecret">
Guest linking secret
</label>

<input id="linkingSecret"
name="linkingSecret"
type="password"
autocomplete="off"
required
maxlength="43"
minlength="43">

<button type="submit">
Link guest environment
</button>

</form>
`
}

${linked ? `
<form method="post" action="/oauth/complete">

<input type="hidden" name="transaction"
value="${escapeHtml(transaction)}">

<input type="hidden" name="completionSecret"
value="${escapeHtml(completionSecret)}">

<button type="submit">
Continue after consent
</button>

</form>
` : ""}

<p>Only authorize a connection you initiated.
Do not share linking secrets or authorization
references with other people.</p>

<p>This transaction expires after five minutes.</p>
`,
    "",
    linked,
  );
}

export function createOAuthRouter(
  configuration: OAuthConfiguration,

  sessions: SessionStore,

  now: () => number = Date.now,
) {
  const router = Router();

  const store = new OAuthStore(now);

  const clients = new Map<string, OAuthClientInformationFull>();

  clients.set("vetobox-claude", {
    client_id: "vetobox-claude",

    client_name: "Claude",

    redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],

    token_endpoint_auth_method: "none",

    grant_types: ["authorization_code"],

    response_types: ["code"],
  });

  if (configuration.issuer.protocol === "http:") {
    clients.set("vetobox-local-test", {
      client_id: "vetobox-local-test",

      client_name: "VetoBox local test client",

      redirect_uris: [
        new URL("/oauth/test-callback", configuration.origin).href,
      ],

      token_endpoint_auth_method: "none",

      grant_types: ["authorization_code"],

      response_types: ["code"],
    });
  }

  const provider: OAuthServerProvider = {
    clientsStore: {
      getClient(clientId) {
        return clients.get(clientId);
      },
    },

    async authorize(client, params, response) {
      if (!client.redirect_uris.includes(params.redirectUri)) {
        throw new InvalidRequestError("Invalid redirect URI");
      }

      if (!/^[A-Za-z0-9_-]{43}$/.test(params.codeChallenge)) {
        throw new InvalidRequestError("Invalid PKCE challenge");
      }

      if (
        params.state !== undefined &&
        params.state.length > OAUTH_LIMITS.maxStateLength
      ) {
        throw new InvalidRequestError("Invalid OAuth state");
      }

      if (
        params.resource &&
        params.resource.href !== configuration.resource.href
      ) {
        throw new InvalidRequestError("Invalid resource");
      }

      if (params.scopes?.some((scope) => scope !== MCP_SCOPE)) {
        throw new InvalidScopeError("Unsupported scope");
      }

      const transaction = store.begin({
        clientId: client.client_id,

        redirectUri: params.redirectUri,

        codeChallenge: params.codeChallenge,

        resource: configuration.resource.href,

        state: params.state,
      });

      if (!transaction) {
        throw new ServerError("Authorization capacity exceeded");
      }

      showAuthorizationPage(
        response,

        transaction.transaction,

        transaction.completionSecret,

        client.client_id,
      );
    },

    async challengeForAuthorizationCode(client, code) {
      const challenge = store.challenge(client.client_id, code);

      if (!challenge) {
        throw new InvalidGrantError("Invalid authorization code");
      }

      return challenge;
    },

    async exchangeAuthorizationCode(
      client,
      code,
      _codeVerifier,
      redirectUri,
      resource,
    ) {
      if (resource && resource.href !== configuration.resource.href) {
        throw new InvalidGrantError("Invalid resource");
      }

      const sessionId = store.consume(
        client.client_id,

        code,

        redirectUri,

        configuration.resource.href,
      );

      if (!sessionId) {
        throw new InvalidGrantError("Invalid authorization code");
      }

      const credential = sessions.issueAgentForSession(
        sessionId,
        client.client_name ?? client.client_id,
      );

      if (!credential) {
        throw new InvalidGrantError("Guest session expired");
      }

      return {
        access_token: credential.accessToken,

        token_type: "Bearer",

        expires_in: Math.max(
          1,

          Math.floor((credential.expiresAt - now()) / 1000),
        ),

        scope: MCP_SCOPE,
      };
    },

    async exchangeRefreshToken() {
      throw new InvalidGrantError("Refresh tokens are not supported");
    },

    async verifyAccessToken() {
      // The existing MCP transport validates
      // credentials using SessionStore.
      // This SDK verification path is unused
      // and intentionally fails closed.
      throw new InvalidGrantError("Unsupported verification path");
    },
  };

  router.get(
    "/.well-known/oauth-protected-resource/mcp",
    (_request, response) => {
      response.json({
        resource: configuration.resource.href,

        authorization_servers: [configuration.issuer.href],

        scopes_supported: [MCP_SCOPE],

        bearer_methods_supported: ["header"],

        resource_name: "VetoBox",
      });
    },
  );

  router.get(
    "/.well-known/oauth-authorization-server",
    (_request, response) => {
      response.json({
        issuer: configuration.issuer.href,

        authorization_endpoint: new URL("/authorize", configuration.origin)
          .href,

        token_endpoint: new URL("/token", configuration.origin).href,

        response_types_supported: ["code"],

        grant_types_supported: ["authorization_code"],

        token_endpoint_auth_methods_supported: ["none"],

        code_challenge_methods_supported: ["S256"],

        scopes_supported: [MCP_SCOPE],
      });
    },
  );

  router.use(
    "/authorize",

    authorizationHandler({
      provider,
    }),
  );

  router.use(
    "/token",

    express.urlencoded({
      extended: false,

      limit: "4kb",

      parameterLimit: 12,

      inflate: false,
    }),

    (request, response, next) => {
      if (request.method !== "POST") {
        next();

        return;
      }

      if (!request.is("application/x-www-form-urlencoded")) {
        response.status(415).json({
          error: "invalid_request",
        });

        return;
      }

      if (
        request.body?.grant_type === "authorization_code" &&
        (typeof request.body.code_verifier !== "string" ||
          !/^[A-Za-z0-9._~-]{43,128}$/.test(request.body.code_verifier))
      ) {
        response.status(400).json({
          error: "invalid_grant",
        });

        return;
      }

      next();
    },

    tokenHandler({
      provider,
    }),
  );

  router.get(
    "/api/oauth/consent",

    (request, response) => {
      if (!sessions.resolveOperator(request)) {
        response.status(401);

        html(
          response,

          "Guest session required",

          "<p>Open VetoBox in your original guest browser first.</p>",
        );

        return;
      }

      html(
        response,

        "Authorize AI connection",

        `

<p>Generate a temporary linking secret and
enter it in your AI authorization browser.</p>

<button id="generateLink">
Generate linking secret
</button>

<code id="linkingSecret" hidden></code>

<p>After linking, return here to review and
authorize the connection.</p>

<p>Paste the authorization reference shown
in your AI connection browser.</p>

<label for="transaction">
Authorization reference
</label>

<input id="transaction"
autocomplete="off"
maxlength="43">

<button id="inspect">Review connection</button>

<p id="status" role="status"></p>

<div id="decisions" hidden>
<p>This grants access to simulated tools.
Human approval remains controlled separately.</p>

<button id="approve">Authorize</button>

<button id="deny" class="secondary">Deny</button>
</div>
`,

        `
const input = document.getElementById("transaction");
const status = document.getElementById("status");
const decisions = document.getElementById("decisions");

let reviewedTransaction = null;

const reference = location.hash.slice(1);
if (/^[A-Za-z0-9_-]{43}$/.test(reference)) {
  input.value = reference;
  history.replaceState(null, "", location.pathname);
}

async function post(path, body) {
  const response = await fetch(path, {
    method: "POST",
    credentials: "same-origin",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify(body)
  });

  if (!response.ok) {
    throw new Error("Request failed or expired.");
  }

  return response.json();
}

document.getElementById("generateLink")
  .addEventListener("click", async () => {
    const button =
      document.getElementById("generateLink");

    const output =
      document.getElementById("linkingSecret");

    button.disabled = true;

    output.textContent = "";
    output.hidden = true;

    try {
      const result = await post(
        "/api/oauth/link-secret",
        {}
      );

      output.textContent =
        result.linkingSecret;

      output.hidden = false;

      status.textContent =
        "Linking secret generated. " +
        "Use it within five minutes.";
    } catch {
      status.textContent =
        "Could not generate linking secret.";
    } finally {
      button.disabled = false;
    }
  });

input.addEventListener("input", () => {
  reviewedTransaction = null;
  decisions.hidden = true;
  status.textContent = "";
});

document.getElementById("inspect")
  .addEventListener("click", async () => {
    try {
      const transaction = input.value.trim();

      const result = await post(
        "/api/oauth/inspect",
        { transaction }
      );

      if (input.value.trim() !== transaction) {
        return;
      }

      reviewedTransaction = transaction;

      status.textContent =
        "Client: " + result.clientId +
        " | Callback: " + result.redirectUri;

      decisions.hidden = false;
    } catch {
      reviewedTransaction = null;
      decisions.hidden = true;
      status.textContent =
        "Invalid or expired authorization reference.";
    }
  });

async function decide(decision) {
  if (!reviewedTransaction) return;

  const transaction = reviewedTransaction;

  reviewedTransaction = null;
  decisions.hidden = true;

  try {
    await post("/api/oauth/consent", {
      transaction,
      decision
    });

    status.textContent =
      "Decision recorded. Return to the AI authorization tab.";
  } catch {
    status.textContent =
      "Decision could not be recorded. Review again.";
  }
}

document.getElementById("approve")
  .addEventListener("click", () => decide("approved"));

document.getElementById("deny")
  .addEventListener("click", () => decide("denied"));
`,
      );
    },
  );

  router.post(
    "/api/oauth/link-secret",

    (request, response) => {
      const scope = sessions.resolveOperator(request);

      if (request.get("origin") !== configuration.origin || !scope) {
        response.status(403).json({
          error: "access_denied",
        });

        return;
      }

      if (!z.strictObject({}).safeParse(request.body).success) {
        response.status(400).json({
          error: "invalid_request",
        });

        return;
      }

      const link = store.createLink(scope.sessionId);

      if (!link) {
        response.status(429).json({
          error: "temporarily_unavailable",
        });

        return;
      }

      response.status(201).json(link);
    },
  );

  router.post(
    "/oauth/link",

    express.urlencoded({
      extended: false,

      limit: "4kb",

      parameterLimit: 4,

      inflate: false,
    }),

    (request, response) => {
      if (request.get("origin") !== configuration.origin) {
        response.status(403).json({
          error: "access_denied",
        });

        return;
      }

      const parsed = linkingSchema.safeParse(request.body);

      if (
        !parsed.success ||
        !store.bind(
          parsed.data.transaction,

          parsed.data.completionSecret,

          parsed.data.linkingSecret,
        )
      ) {
        response.status(400).json({
          error: "invalid_request",
        });

        return;
      }

      showAuthorizationPage(
        response,

        parsed.data.transaction,

        parsed.data.completionSecret,

        "Linked AI client",

        true,
      );
    },
  );

  router.post(
    "/api/oauth/inspect",

    (request, response) => {
      const scope = sessions.resolveOperator(request);

      if (request.get("origin") !== configuration.origin || !scope) {
        response.status(403).json({
          error: "access_denied",
        });

        return;
      }

      const parsed = inspectSchema.safeParse(request.body);

      const result = parsed.success
        ? store.inspect(
            parsed.data.transaction,

            scope.sessionId,
          )
        : null;

      if (!result) {
        response.status(400).json({
          error: "invalid_request",
        });

        return;
      }

      response.json(result);
    },
  );

  router.post(
    "/api/oauth/consent",

    (request, response) => {
      const scope = sessions.resolveOperator(request);

      if (request.get("origin") !== configuration.origin || !scope) {
        response.status(403).json({
          error: "access_denied",
        });

        return;
      }

      const parsed = consentSchema.safeParse(request.body);

      if (
        !parsed.success ||
        !store.decide(
          parsed.data.transaction,

          scope.sessionId,

          parsed.data.decision,
        )
      ) {
        response.status(400).json({
          error: "invalid_request",
        });

        return;
      }

      response.json({
        accepted: true,
      });
    },
  );

  router.post(
    "/oauth/complete",

    express.urlencoded({
      extended: false,

      limit: "4kb",

      parameterLimit: 4,

      inflate: false,
    }),

    (request, response) => {
      if (request.get("origin") !== configuration.origin) {
        response.status(403).json({
          error: "access_denied",
        });

        return;
      }

      const parsed = completionSchema.safeParse(request.body);

      if (!parsed.success) {
        response.status(400).json({
          error: "invalid_request",
        });

        return;
      }

      const result = store.complete(
        parsed.data.transaction,

        parsed.data.completionSecret,
      );

      if (result.status === "pending") {
        showAuthorizationPage(
          response,

          parsed.data.transaction,

          parsed.data.completionSecret,

          "Awaiting guest consent",

          result.linked,
        );

        return;
      }

      if (result.status === "invalid") {
        response.status(400).json({
          error: "invalid_request",
        });

        return;
      }

      const redirect = new URL(result.request.redirectUri);

      if (result.request.state !== undefined) {
        redirect.searchParams.set(
          "state",

          result.request.state,
        );
      }

      if (result.status === "denied") {
        redirect.searchParams.set(
          "error",

          "access_denied",
        );
      } else {
        redirect.searchParams.set(
          "code",

          result.code,
        );
      }

      response.redirect(
        303,

        redirect.href,
      );
    },
  );

  return {
    router,

    dispose: () => store.dispose(),
  };
}
