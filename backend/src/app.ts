import express from "express";

import { healthRouter } from "./api/health.router.js";

import { requestIdMiddleware } from "./api/request-id.middleware.js";

import {
  errorHandler,
  notFoundHandler,
} from "./api/error.middleware.js";

export function createApp() {
  const app = express();

  app.disable("x-powered-by");

  app.use(requestIdMiddleware);

  app.use(express.json({ limit: "1mb" }));

  app.use("/health", healthRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}