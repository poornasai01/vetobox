import express, { type Router } from "express";
import { join } from "node:path";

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

  readonly frontendDist?: string;
}

export function createApp(options: AppOptions = {}) {
  const app = express();

  app.disable("x-powered-by");

  app.set("trust proxy", false);

  app.use(requestIdMiddleware);

  // Log only allowlisted OAuth stages and HTTP status; never URLs with
  // queries, headers, bodies, cookies, codes, or token values.
  const oauthStages = new Set([
    "/authorize", "/oauth/link", "/api/oauth/link-secret",
    "/api/oauth/inspect", "/api/oauth/consent", "/oauth/complete", "/token",
  ]);
  app.use((request, response, next) => {
    const stage = request.path;
    if (process.env.NODE_ENV === "production" && oauthStages.has(stage)) {
      response.once("finish", () => {
        console.info(JSON.stringify({
          event: "oauth_stage",
          stage,
          status: response.statusCode,
          requestId: response.locals.requestId,
        }));
      });
    }
    next();
  });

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

  if (options.frontendDist !== undefined) {
    const frontendDist = options.frontendDist;

    // Only the built browser entry point gets a browser-compatible CSP.
    // API, OAuth and MCP responses retain their existing security headers.
    app.get("/", (_request, response) => {
      response.set("Content-Security-Policy", [
        "default-src 'none'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline'",
        "font-src 'self'",
        "img-src 'self' data:",
        "connect-src 'self'",
        "base-uri 'none'",
        "form-action 'self'",
        "frame-ancestors 'none'",
      ].join("; "));
      response.sendFile("index.html", {
        root: frontendDist,
        cacheControl: false,
      });
    });

    app.use("/assets", express.static(join(frontendDist, "assets"), {
      index: false,
      redirect: false,
      dotfiles: "ignore",
      immutable: true,
      maxAge: "1y",
      setHeaders: (response) => {
        response.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      },
    }));

    for (const file of ["favicon.svg", "icons.svg"]) {
      app.get(`/${file}`, (_request, response) => {
        response.sendFile(file, {
          root: frontendDist,
          cacheControl: false,
        });
      });
    }
  }

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
