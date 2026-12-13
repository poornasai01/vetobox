import { createApp } from "./app.js";

import { SessionStore } from "./auth/session-store.js";

import { createOAuthConfiguration } from "./auth/oauth/oauth-config.js";

import { createOAuthRouter } from "./auth/oauth/oauth-router.js";

import { createSessionRouter } from "./api/session.router.js";

import { createOperatorRouter } from "./api/operator.router.js";

import { createMcpTransportRouter } from "./mcp/mcp-transport.router.js";

import { createVetoBoxMcpServer } from "./mcp/mcp-server.js";

import { createMcpServiceHandlers } from "./mcp/mcp-service-handlers.js";

import { SqliteDatabase } from "./persistence/sqlite-database.js";

import { createPersistentExecutionEngine } from "./persistence/persistent-execution-engine.js";

export interface ApplicationOptions {
  readonly databasePath: string;

  readonly secureCookies: boolean;

  readonly now?: () => number;

  readonly allowedOrigins?: readonly string[];

  readonly publicOrigin?: string;

  readonly frontendDist?: string;

  readonly proxyMode?: "direct" | "railway";
}

export function createApplication(options: ApplicationOptions) {
  const oauthConfiguration =
    options.publicOrigin === undefined
      ? undefined
      : createOAuthConfiguration(options.publicOrigin, options.secureCookies);

  const database = new SqliteDatabase({
    path: options.databasePath,
  });

  try {
    const services = createPersistentExecutionEngine(database);

    const sessions = new SessionStore(options.now);

    const oauth = oauthConfiguration
      ? createOAuthRouter(
          oauthConfiguration,

          sessions,

          options.now ?? Date.now,
        )
      : undefined;

    const operator = createOperatorRouter({
      engine: services.engine,

      repository: services.repository,

      resolveScope: (request) => sessions.resolveOperator(request),
    });

    const gateway = createMcpTransportRouter({
      ...(oauthConfiguration
        ? {
            resourceMetadataUrl: oauthConfiguration.resourceMetadataUrl,
          }
        : {}),

      authenticate: (request) => sessions.authenticateAgent(request),
      onInitialized: (principal, name) =>
        sessions.markAgentInitialized(principal, name),
      onActivity: (principal) => sessions.recordAgentActivity(principal),

      isPrincipalValid: (principal) =>
        sessions.resolveAgent(principal) !== null,

      createServer: (principal) =>
        createVetoBoxMcpServer(
          createMcpServiceHandlers({
            engine: services.engine,

            repository: services.repository,

            resolveScope: () => sessions.resolveAgent(principal),
          }),
        ),
    });

    const sessionRouter = createSessionRouter(
      sessions,
      options.secureCookies,
      gateway.closePrincipal,
    );
    const app = createApp({
      sessionRouter,

      ...(options.frontendDist !== undefined
        ? { frontendDist: options.frontendDist }
        : {}),

      ...(oauth
        ? {
            oauthRouter: oauth.router,
          }
        : {}),

      operatorRouter: operator.router,

      mcpRouter: gateway.router,

      security: {
        proxyMode: options.proxyMode ?? "direct",
        allowedOrigins: [
          ...(options.allowedOrigins ?? []),

          ...(oauthConfiguration ? [oauthConfiguration.origin] : []),
        ],

        now: options.now ?? Date.now,

        resolveSessionId: (request) => {
          const path = request.path.toLowerCase();

          if (path === "/mcp" || path.startsWith("/mcp/")) {
            const principal = sessions.authenticateAgent(request);

            return principal
              ? (sessions.resolveAgent(principal)?.sessionId ?? null)
              : null;
          }

          return sessions.resolveOperator(request)?.sessionId ?? null;
        },
      },
    });

    services.startRetentionCleanup();

    let shutdownPromise: Promise<void> | undefined;

    let disposed = false;

    function stopAcceptingRequests(): Promise<void> {
      if (!shutdownPromise) {
        oauth?.dispose();

        sessions.dispose();

        operator.dispose();

        services.stopRetentionCleanup();

        shutdownPromise = gateway.dispose();
      }

      return shutdownPromise;
    }

    return {
      app,
      database,
      services,
      sessions,
      operator,
      gateway,

      stopAcceptingRequests,

      async dispose(): Promise<void> {
        if (disposed) {
          return;
        }

        disposed = true;

        try {
          await stopAcceptingRequests();
        } finally {
          try {
            services.dispose();
          } finally {
            database.close();
          }
        }
      },
    };
  } catch (error) {
    database.close();

    throw error;
  }
}
