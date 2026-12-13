import express, { type Router } from "express";

import { healthRouter } from "./api/health.router.js";

import { requestIdMiddleware } from "./api/request-id.middleware.js";

import { errorHandler, notFoundHandler } from "./api/error.middleware.js";

import {
  createSecurityMiddleware,
  securityHeaders,
  HTTP_BODY_LIMIT,
  type SecurityOptions,
} from "./api/security.middleware.js";

export interface AppOptions {
  readonly operatorRouter?: Router;

  readonly sessionRouter?: Router;

  readonly mcpRouter?: Router;

  readonly security?: SecurityOptions;

  readonly oauthRouter?: Router;
}

export function createApp(options: AppOptions = {}) {
  const app = express();

  app.disable("x-powered-by");

  app.set("trust proxy", false);

  app.use(requestIdMiddleware);

  app.use(securityHeaders);

  app.use(
    createSecurityMiddleware(
      options.security ?? {
        allowedOrigins: [],
      },
    ),
  );

  app.use(
    express.json({
      limit: HTTP_BODY_LIMIT,
      inflate: false,
      strict: true,
    }),
  );

  app.use("/health", healthRouter);

  if (options.oauthRouter) {
    app.use(options.oauthRouter);
  }

  if (options.sessionRouter) {
    app.use("/api/session", options.sessionRouter);
  }

  if (options.operatorRouter) {
    app.use("/api", options.operatorRouter);
  }

  if (options.mcpRouter) {
    app.use("/mcp", options.mcpRouter);
  }

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
