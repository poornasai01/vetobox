import type {
  ErrorRequestHandler,
  RequestHandler,
} from "express";

export const notFoundHandler: RequestHandler = (
  _request,
  response,
) => {
  response.status(404).json({
    error: {
      code: "NOT_FOUND",
      message: "The requested resource was not found.",
      requestId: response.locals.requestId,
    },
  });
};

export const errorHandler: ErrorRequestHandler = (
  error: unknown,
  _request,
  response,
  next,
) => {
  if (response.headersSent) {
    next(error);
    return;
  }

  const requestId = response.locals.requestId;

  const errorType =
    error instanceof Error && "type" in error
      ? error.type
      : undefined;

  if (errorType === "entity.parse.failed") {
    response.status(400).json({
      error: {
        code: "INVALID_JSON",
        message: "The request body contains invalid JSON.",
        requestId,
      },
    });

    return;
  }

  if (errorType === "entity.too.large") {
    response.status(413).json({
      error: {
        code: "PAYLOAD_TOO_LARGE",
        message: "The request body exceeds the allowed size.",
        requestId,
      },
    });

    return;
  }

  console.error(
    JSON.stringify({
      event: "request.failed",
      requestId,
      code: "INTERNAL_ERROR",
    }),
  );

  response.status(500).json({
    error: {
      code: "INTERNAL_ERROR",
      message: "An unexpected error occurred.",
      requestId,
    },
  });
};