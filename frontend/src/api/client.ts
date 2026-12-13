import { z } from "zod";

import { catalogSchema, policiesSchema } from "./catalog-contracts";

import {
  activeRunsSchema,
  agentConnectionsSchema,
  apiErrorSchema,
  approvalDecisionSchema,
  approvalHistorySchema,
  auditPageSchema,
  executionHistorySchema,
  executionSchema,
  pairingSchema,
  scriptInputSchema,
  sessionSchema,
} from "./contracts";

import type { ApprovalDecision, OperatorSession } from "./contracts";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId?: string;

  constructor(
    status: number,
    code: string,
    message: string,
    requestId?: string,
  ) {
    super(message);

    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.requestId = requestId;
  }
}

interface RequestOptions {
  method?: "GET" | "POST" | "DELETE";
  expectNoContent?: boolean;
  body?: unknown;
  signal?: AbortSignal;
}

interface ClientOptions {
  fetcher?: typeof fetch;
  onUnauthorized?: () => void;
}

const REQUEST_TIMEOUT_MS = 10_000;

function encodeIdentifier(value: string): string {
  if (value.trim().length === 0 || value.length > 128) {
    throw new ApiError(400, "INVALID_INPUT", "Invalid execution identifier.");
  }

  return encodeURIComponent(value);
}

export function createApiClient(options: ClientOptions = {}) {
  const fetcher = options.fetcher ?? ((input, init) => fetch(input, init));

  async function request<T>(
    path: string,
    schema: z.ZodType<T>,
    config: RequestOptions = {},
  ): Promise<T> {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);

    const signal = config.signal
      ? AbortSignal.any([config.signal, timeout])
      : timeout;

    const headers: Record<string, string> = {
      Accept: "application/json",
    };

    if (config.method === "POST" || config.method === "DELETE") {
      headers["Content-Type"] = "application/json";
    }

    try {
      const response = await fetcher(path, {
        method: config.method ?? "GET",

        credentials: "same-origin",

        cache: "no-store",

        redirect: "error",

        headers,

        signal,

        ...(config.method === "POST" || config.method === "DELETE"
          ? {
              body: JSON.stringify(config.body ?? {}),
            }
          : {}),
      });

      if (response.status === 401) {
        options.onUnauthorized?.();
      }

      if (!response.ok) {
        const body: unknown = await response.json().catch(() => null);

        const parsed = apiErrorSchema.safeParse(body);

        if (parsed.success) {
          throw new ApiError(
            response.status,

            parsed.data.error.code,

            parsed.data.error.message,

            parsed.data.error.requestId,
          );
        }

        throw new ApiError(
          response.status,
          "HTTP_ERROR",
          "The server could not complete the request.",
        );
      }

      if (config.expectNoContent && response.status !== 204) {
        throw new ApiError(502, "INVALID_RESPONSE", "The server did not confirm revocation.");
      }

      const body: unknown = config.expectNoContent
        ? null
        : await response.json().catch(() => null);

      const parsed = schema.safeParse(body);

      if (!parsed.success) {
        throw new ApiError(
          502,
          "INVALID_RESPONSE",
          "The server returned an unexpected response.",
        );
      }

      return parsed.data;
    } catch (error) {
      if (error instanceof ApiError) {
        throw error;
      }

      if (config.signal?.aborted) {
        throw new ApiError(
          0,
          "REQUEST_CANCELLED",
          "The request was cancelled.",
        );
      }

      if (timeout.aborted) {
        throw new ApiError(
          0,
          "REQUEST_TIMEOUT",
          "The server took too long to respond.",
        );
      }

      throw new ApiError(
        0,
        "NETWORK_ERROR",
        "Unable to reach the VetoBox server.",
      );
    }
  }

  return {
    getSession(signal?: AbortSignal) {
      return request("/api/session", sessionSchema, { signal });
    },

    createSession(signal?: AbortSignal) {
      return request("/api/session", sessionSchema, {
        method: "POST",
        body: {},
        signal,
      });
    },

    async submitRun(code: string, signal?: AbortSignal) {
      const parsed = scriptInputSchema.safeParse({ code });

      if (!parsed.success) {
        throw new ApiError(
          400,
          "INVALID_INPUT",
          "A non-empty script of at most 64 KiB is required.",
        );
      }

      return request("/api/runs", executionSchema, {
        method: "POST",
        body: parsed.data,
        signal,
      });
    },

    listConnections(signal?: AbortSignal) {
      return request("/api/session/connections", agentConnectionsSchema, { signal });
    },

    async revokeConnection(connectionId: string, signal?: AbortSignal) {
      if (!z.uuid().safeParse(connectionId).success) {
        throw new ApiError(400, "INVALID_INPUT", "Invalid connection identifier.");
      }
      await request(`/api/session/connections/${encodeIdentifier(connectionId)}`, z.null(), {
        method: "DELETE",
        body: {},
        expectNoContent: true,
        signal,
      });
    },

    listActiveRuns(signal?: AbortSignal) {
      return request("/api/runs/active", activeRunsSchema, { signal });
    },

    getRun(runId: string, signal?: AbortSignal) {
      return request(`/api/runs/${encodeIdentifier(runId)}`, executionSchema, {
        signal,
      });
    },

    listRuns(limit = 25, offset = 0, signal?: AbortSignal) {
      const query = new URLSearchParams({
        limit: String(limit),
        offset: String(offset),
      });

      return request(`/api/runs?${query}`, executionHistorySchema, { signal });
    },

    cancelRun(runId: string, signal?: AbortSignal) {
      return request(
        `/api/runs/${encodeIdentifier(runId)}/cancel`,
        executionSchema,
        {
          method: "POST",
          body: {},
          signal,
        },
      );
    },

    async decideApproval(
      runId: string,
      approvalId: string,
      decision: ApprovalDecision,
      signal?: AbortSignal,
    ) {
      if (!approvalDecisionSchema.safeParse(decision).success) {
        throw new ApiError(400, "INVALID_INPUT", "Invalid approval decision.");
      }

      return request(
        `/api/runs/${encodeIdentifier(runId)}/approvals/${encodeIdentifier(approvalId)}`,
        executionSchema,
        {
          method: "POST",
          body: { decision },
          signal,
        },
      );
    },

    listApprovals(runId: string, signal?: AbortSignal) {
      return request(
        `/api/runs/${encodeIdentifier(runId)}/approvals`,
        approvalHistorySchema,
        { signal },
      );
    },

    getAudit(
      runId: string,
      afterEventId = 0,
      limit = 100,
      signal?: AbortSignal,
    ) {
      const query = new URLSearchParams({
        afterEventId: String(afterEventId),
        limit: String(limit),
      });

      return request(
        `/api/runs/${encodeIdentifier(runId)}/audit?${query}`,
        auditPageSchema,
        { signal },
      );
    },

    getCatalog(signal?: AbortSignal) {
      return request("/api/catalog", catalogSchema, {
        signal,
      });
    },

    getPolicies(signal?: AbortSignal) {
      return request("/api/policies", policiesSchema, {
        signal,
      });
    },

    createPairing(signal?: AbortSignal) {
      return request("/api/session/pairing", pairingSchema, {
        method: "POST",
        body: {},
        signal,
      });
    },

    eventsUrl(runId: string): string {
      return `/api/runs/${encodeIdentifier(runId)}/events`;
    },
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;

// Share one bootstrap request across StrictMode
// effect replay and concurrent consumers.

let pendingBootstrap: Promise<OperatorSession> | null = null;

const bootstrapClient = createApiClient();

export function bootstrapSession(): Promise<OperatorSession> {
  if (pendingBootstrap) {
    return pendingBootstrap;
  }

  pendingBootstrap = bootstrapClient.createSession().finally(() => {
    pendingBootstrap = null;
  });

  return pendingBootstrap;
}
