export const OAUTH_LIMITS = Object.freeze({
  transactionTtlMs: 5 * 60 * 1000,

  authorizationCodeTtlMs: 60 * 1000,

  maxTransactions: 128,

  maxAuthorizationCodes: 128,

  maxStateLength: 512,
});

export const MCP_SCOPE = "mcp:execute";

export interface OAuthConfiguration {
  readonly origin: string;

  readonly issuer: URL;

  readonly resource: URL;

  readonly resourceMetadataUrl: string;
}

export function createOAuthConfiguration(
  origin: string,
  secureCookies: boolean,
): OAuthConfiguration {
  const url = new URL(origin);

  const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost";

  if (
    url.origin !== origin ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && loopback && !secureCookies))
  ) {
    throw new Error("Invalid VETOBOX_PUBLIC_ORIGIN configuration");
  }

  return {
    origin,

    issuer: new URL(origin),

    resource: new URL("/mcp", origin),

    resourceMetadataUrl: new URL(
      "/.well-known/oauth-protected-resource/mcp",
      origin,
    ).href,
  };
}
