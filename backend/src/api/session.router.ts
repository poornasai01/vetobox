import { Router, type Response } from "express";

import { z } from "zod";

import {
  BROWSER_SESSION_TTL_MS,
  SESSION_COOKIE,
  SessionCapacityError,
  type SessionStore,
} from "../auth/session-store.js";

const emptyInput = z.strictObject({});

const redeemInput = z.strictObject({
  pairingSecret: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});

function fail(
  response: Response,
  status: number,
  code: string,
  message: string,
): void {
  response.status(status).json({
    error: {
      code,
      message,
      requestId: response.locals.requestId,
    },
  });
}

export function createSessionRouter(
  sessions: SessionStore,
  secureCookies: boolean,
  closePrincipal: (principal: string) => Promise<void>,
) {
  const router = Router();

  router.use((_request, response, next) => {
    response.set("Cache-Control", "no-store");

    next();
  });

  router.post("/", (request, response) => {
    if (
      !request.is("application/json") ||
      !emptyInput.safeParse(request.body).success
    ) {
      fail(response, 400, "INVALID_INPUT", "A JSON object is required.");

      return;
    }

    const existing = sessions.resolveOperator(request);

    if (existing) {
      response.json({
        sessionId: existing.sessionId,
      });

      return;
    }

    const session = sessions.createBrowserSession();

    response.cookie(SESSION_COOKIE, session.token, {
      httpOnly: true,
      sameSite: "strict",
      secure: secureCookies,
      path: "/api",
      maxAge: BROWSER_SESSION_TTL_MS,
    });

    response.status(201).json({
      sessionId: session.sessionId,

      expiresAt: new Date(session.expiresAt).toISOString(),
    });
  });

  router.get("/", (request, response) => {
    const scope = sessions.resolveOperator(request);

    if (!scope) {
      fail(response, 401, "UNAUTHORIZED", "An operator session is required.");

      return;
    }

    response.json({
      sessionId: scope.sessionId,
    });
  });

  router.post("/pairing", (request, response) => {
    if (
      !request.is("application/json") ||
      !emptyInput.safeParse(request.body).success
    ) {
      fail(response, 400, "INVALID_INPUT", "A JSON object is required.");

      return;
    }

    const pairing = sessions.createPairing(request);

    if (!pairing) {
      fail(response, 401, "UNAUTHORIZED", "An operator session is required.");

      return;
    }

    response.status(201).json({
      pairingSecret: pairing.pairingSecret,

      expiresAt: new Date(pairing.expiresAt).toISOString(),
    });
  });

  router.post("/redeem", (request, response) => {
    const parsed = redeemInput.safeParse(request.body);

    if (!request.is("application/json") || !parsed.success) {
      fail(response, 400, "INVALID_INPUT", "Invalid pairing request.");

      return;
    }

    const credential = sessions.redeemPairing(parsed.data.pairingSecret);

    if (!credential) {
      fail(
        response,
        401,
        "INVALID_PAIRING",
        "The pairing secret is invalid or expired.",
      );

      return;
    }

    response.json({
      accessToken: credential.accessToken,

      tokenType: "Bearer",

      expiresAt: new Date(credential.expiresAt).toISOString(),
    });
  });

  router.get("/connections", (request, response) => {
    const connections = sessions.listConnections(request);
    if (connections === null) {
      fail(response, 401, "UNAUTHORIZED", "An operator session is required.");
      return;
    }
    response.json({ connections });
  });

  router.delete("/connections/:connectionId", async (request, response) => {
    if (!sessions.resolveOperator(request)) {
      fail(response, 401, "UNAUTHORIZED", "An operator session is required.");
      return;
    }
    const parsed = z.uuid().safeParse(request.params.connectionId);
    if (!parsed.success || !emptyInput.safeParse(request.body).success) {
      fail(response, 400, "INVALID_INPUT", "Invalid connection request.");
      return;
    }
    const principal = sessions.revokeConnection(request, parsed.data);
    if (principal === null) {
      fail(response, 404, "NOT_FOUND", "Connection not found.");
      return;
    }
    await closePrincipal(principal);
    response.status(204).end();
  });

  // Handle capacity failures without exposing
  // internal exception details.
  router.use(
    (
      error: unknown,
      _request: import("express").Request,
      response: Response,
      next: import("express").NextFunction,
    ) => {
      if (error instanceof SessionCapacityError) {
        fail(
          response,
          503,
          "SESSION_CAPACITY_EXCEEDED",
          "Session capacity exceeded.",
        );

        return;
      }

      next(error);
    },
  );

  return router;
}
