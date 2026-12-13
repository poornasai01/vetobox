import { accessSync, constants } from "node:fs";

import { fileURLToPath } from "node:url";

import { homedir } from "node:os";

import { join } from "node:path";

import { createApplication } from "./application.js";

import { validateProductionConfiguration } from "./config/production.js";

import { parseEnvironment } from "./config/env.js";

const env = parseEnvironment(process.env);

const production = env.NODE_ENV === "production"
  ? validateProductionConfiguration(process.env)
  : undefined;

const databasePath =
  production?.databasePath ?? process.env.VETOBOX_DATABASE_PATH ??
  join(homedir(), ".vetobox", "vetobox.sqlite");

const allowedOrigins = (
  process.env.VETOBOX_ALLOWED_ORIGINS ??
  (env.NODE_ENV === "production"
    ? ""
    : [
        "http://localhost:5173",
        "http://127.0.0.1:5173",
        `http://localhost:${env.PORT}`,
        `http://127.0.0.1:${env.PORT}`,
      ].join(","))
)
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

const publicOrigin =
  production?.publicOrigin ?? process.env.VETOBOX_PUBLIC_ORIGIN ??
  (env.NODE_ENV === "production" ? undefined : `http://127.0.0.1:${env.PORT}`);

const frontendDist = env.NODE_ENV === "production"
  ? fileURLToPath(new URL("../../frontend/dist/", import.meta.url))
  : undefined;

if (frontendDist !== undefined) {
  accessSync(join(frontendDist, "index.html"), constants.R_OK);
}

const application = createApplication({
  ...(frontendDist !== undefined ? { frontendDist } : {}),

  databasePath,
  proxyMode: production?.proxyMode ?? "direct",

  secureCookies: env.NODE_ENV === "production",
  allowedOrigins,

  ...(publicOrigin ? { publicOrigin } : {}),
});

const server = application.app.listen(env.PORT, env.HOST, (error?: Error) => {
  if (error) {
    console.error("VetoBox server startup failed");

    void application.dispose().finally(() => {
      process.exitCode = 1;
    });

    return;
  }

  console.log(`VetoBox backend running at http://${env.HOST}:${env.PORT}`);
});

server.requestTimeout = 15_000;

server.headersTimeout = 10_000;

server.keepAliveTimeout = 5_000;

server.maxHeadersCount = 100;

server.maxRequestsPerSocket = 1000;

let shuttingDown = false;

async function shutdown(): Promise<void> {
  if (shuttingDown) {
    return;
  }

  shuttingDown = true;

  const serverClosed = new Promise<void>((resolve) => {
    server.close(() => resolve());
  });

  try {
    await application.stopAcceptingRequests();
  } catch {
    console.error("VetoBox transport shutdown failed");

    process.exitCode = 1;
  }

  await serverClosed;

  try {
    await application.dispose();
  } catch {
    console.error("VetoBox shutdown failed");

    process.exitCode = 1;
  }
}

process.once("SIGINT", () => {
  void shutdown();
});

process.once("SIGTERM", () => {
  void shutdown();
});
