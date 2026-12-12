import type {
  ErrorRequestHandler,
  RequestHandler,
  Request,
  Response,
} from "express";

function sendError(
  request: Request,
  response: Response,
  status: number,
  code: string,
  message: string,
): void {
  const requestId = response.locals.requestId;

  const path = request.path.toLowerCase();

  if (path === "/mcp" || path.startsWith("/mcp/")) {
    const rpcCode =
      code === "INVALID_JSON" ? -32700 : status >= 500 ? -32603 : -32600;

    response.status(status).json({
      jsonrpc: "2.0",

      id: null,

      error: {
        code: rpcCode,

        message,

        data: {
          code,
          requestId,
        },
      },
    });

    return;
  }

  response.status(status).json({
    error: {
      code,
      message,
      requestId,
    },
  });
}

export const notFoundHandler: RequestHandler = (request, response) => {
  sendError(
    request,
    response,
    404,
    "NOT_FOUND",
    "The requested resource was not found.",
  );
};

export const errorHandler: ErrorRequestHandler = (
  error: unknown,
  request,
  response,
  _next,
) => {
  if (response.headersSent) {
    console.error(
      JSON.stringify({
        event: "response.interrupted",

        requestId: response.locals.requestId,

        code: "INTERNAL_ERROR",
      }),
    );

    if (!response.destroyed) {
      response.destroy();
    }

    return;
  }

  const errorType =
    error instanceof Error && "type" in error ? error.type : undefined;

  if (errorType === "entity.parse.failed") {
    sendError(
      request,
      response,
      400,
      "INVALID_JSON",
      "The request body contains invalid JSON.",
    );

    return;
  }

  if (errorType === "entity.too.large") {
    sendError(
      request,
      response,
      413,
      "PAYLOAD_TOO_LARGE",
      "The request body exceeds the allowed size.",
    );

    return;
  }

  if (
    errorType === "encoding.unsupported" ||
    errorType === "charset.unsupported"
  ) {
    sendError(
      request,
      response,
      415,
      "UNSUPPORTED_MEDIA_TYPE",
      "The request encoding is not supported.",
    );

    return;
  }

  if (errorType === "request.aborted" || errorType === "request.size.invalid") {
    if (!response.destroyed) {
      sendError(
        request,
        response,
        400,
        "INVALID_REQUEST",
        "The request body could not be received.",
      );
    }

    return;
  }

  console.error(
    JSON.stringify({
      event: "request.failed",

      requestId: response.locals.requestId,

      code: "INTERNAL_ERROR",
    }),
  );

  sendError(
    request,
    response,
    500,
    "INTERNAL_ERROR",
    "An unexpected error occurred.",
  );
};
