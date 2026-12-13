import { describe, expect, it, vi } from "vitest";

import { ApiError, createApiClient } from "../src/api/client";

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,

    headers: {
      "Content-Type": "application/json",
    },
  });
}

const timestamp = "2026-12-12T10:00:00.000Z";

const completedRun = {
  runId: "run-1",

  status: "COMPLETED",

  terminal: true,

  createdAt: timestamp,

  startedAt: timestamp,

  completedAt: timestamp,

  result: {
    answer: 42,
  },

  resultAvailable: true,

  error: null,

  pendingApproval: null,
};

describe("VetoBox API client", () => {
  it("creates a session using same-origin cookies", async () => {
    const fetcher = vi.fn<typeof fetch>();

    fetcher.mockResolvedValue(
      jsonResponse(
        {
          sessionId: "owner-1",
          expiresAt: timestamp,
        },
        201,
      ),
    );

    const api = createApiClient({ fetcher });

    await expect(api.createSession()).resolves.toEqual({
      sessionId: "owner-1",
      expiresAt: timestamp,
    });

    expect(fetcher).toHaveBeenCalledWith(
      "/api/session",

      expect.objectContaining({
        method: "POST",

        credentials: "same-origin",

        cache: "no-store",

        redirect: "error",

        body: "{}",

        headers: {
          Accept: "application/json",

          "Content-Type": "application/json",
        },
      }),
    );
  });

  it("accepts an existing session without an expiry field", async () => {
    const fetcher = vi.fn<typeof fetch>();

    fetcher.mockResolvedValue(
      jsonResponse({
        sessionId: "owner-1",
      }),
    );

    await expect(
      createApiClient({
        fetcher,
      }).getSession(),
    ).resolves.toEqual({
      sessionId: "owner-1",
    });
  });

  it("rejects malformed session responses", async () => {
    const fetcher = vi.fn<typeof fetch>();

    fetcher.mockResolvedValue(
      jsonResponse({
        sessionId: "",
      }),
    );

    await expect(
      createApiClient({
        fetcher,
      }).createSession(),
    ).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
    });
  });

  it("does not retain unexpected credential fields", async () => {
    const fetcher = vi.fn<typeof fetch>();

    fetcher.mockResolvedValue(
      jsonResponse({
        sessionId: "owner-1",

        token: "unexpected-credential",
      }),
    );

    const session = await createApiClient({
      fetcher,
    }).getSession();

    expect(session).toEqual({
      sessionId: "owner-1",
    });
  });

  it("preserves structured API errors", async () => {
    const fetcher = vi.fn<typeof fetch>();

    fetcher.mockResolvedValue(
      jsonResponse(
        {
          error: {
            code: "INVALID_INPUT",

            message: "Invalid input.",

            requestId: "request-1",
          },
        },
        400,
      ),
    );

    await expect(
      createApiClient({
        fetcher,
      }).getSession(),
    ).rejects.toMatchObject({
      status: 400,

      code: "INVALID_INPUT",

      requestId: "request-1",
    });
  });

  it("notifies the workspace when a session becomes unauthorized", async () => {
    const fetcher = vi.fn<typeof fetch>();

    const onUnauthorized = vi.fn();

    fetcher.mockResolvedValue(
      jsonResponse(
        {
          error: {
            code: "UNAUTHORIZED",

            message: "Session required.",
          },
        },
        401,
      ),
    );

    const api = createApiClient({
      fetcher,
      onUnauthorized,
    });

    await expect(api.getRun("run-1")).rejects.toMatchObject({
      status: 401,

      code: "UNAUTHORIZED",
    });

    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it("maps network failures to a safe error", async () => {
    const fetcher = vi.fn<typeof fetch>();

    fetcher.mockRejectedValue(new Error("Internal network details"));

    await expect(
      createApiClient({
        fetcher,
      }).getSession(),
    ).rejects.toMatchObject({
      code: "NETWORK_ERROR",

      message: "Unable to reach the VetoBox server.",
    });
  });

  it("rejects unexpected non-JSON responses", async () => {
    const fetcher = vi.fn<typeof fetch>();

    fetcher.mockResolvedValue(new Response("<html>Error</html>"));

    await expect(
      createApiClient({
        fetcher,
      }).getSession(),
    ).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
    });
  });

  it("handles request cancellation", async () => {
    const fetcher = vi.fn<typeof fetch>();

    const controller = new AbortController();

    controller.abort();

    fetcher.mockRejectedValue(new DOMException("Cancelled", "AbortError"));

    await expect(
      createApiClient({
        fetcher,
      }).getSession(controller.signal),
    ).rejects.toMatchObject({
      code: "REQUEST_CANCELLED",
    });
  });

  it.each(["", " ", "a".repeat(65537), "é".repeat(32769)])(
    "rejects invalid scripts before network submission",
    async (code) => {
      const fetcher = vi.fn<typeof fetch>();

      const api = createApiClient({
        fetcher,
      });

      await expect(api.submitRun(code)).rejects.toMatchObject({
        code: "INVALID_INPUT",
      });

      expect(fetcher).not.toHaveBeenCalled();
    },
  );

  it("submits scripts without caller-controlled ownership", async () => {
    const fetcher = vi.fn<typeof fetch>();

    fetcher.mockResolvedValue(jsonResponse(completedRun, 201));

    const api = createApiClient({
      fetcher,
    });

    const result = await api.submitRun("return { answer: 42 };");

    expect(result.status).toBe("COMPLETED");

    expect(fetcher).toHaveBeenCalledWith(
      "/api/runs",

      expect.objectContaining({
        method: "POST",

        body: JSON.stringify({
          code: "return { answer: 42 };",
        }),
      }),
    );
  });

  it("accepts completed historical runs without raw results", async () => {
    const fetcher = vi.fn<typeof fetch>();

    fetcher.mockResolvedValue(
      jsonResponse({
        ...completedRun,

        result: null,

        resultAvailable: false,

        resultMetadata: {
          type: "object",
        },
      }),
    );

    const result = await createApiClient({
      fetcher,
    }).getRun("run-1");

    expect(result.status).toBe("COMPLETED");

    expect(result.resultAvailable).toBe(false);
  });

  it("rejects contradictory execution state", async () => {
    const fetcher = vi.fn<typeof fetch>();

    fetcher.mockResolvedValue(
      jsonResponse({
        ...completedRun,

        status: "RUNNING",

        terminal: true,
      }),
    );

    await expect(
      createApiClient({
        fetcher,
      }).getRun("run-1"),
    ).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
    });
  });

  it("binds decisions to exact run and approval identifiers", async () => {
    const fetcher = vi.fn<typeof fetch>();

    fetcher.mockResolvedValue(jsonResponse(completedRun));

    await createApiClient({
      fetcher,
    }).decideApproval(
      "run-1",

      "approval-1",

      "APPROVE",
    );

    expect(fetcher).toHaveBeenCalledWith(
      "/api/runs/run-1/approvals/approval-1",

      expect.objectContaining({
        method: "POST",

        body: '{"decision":"APPROVE"}',
      }),
    );
  });

  it("sends cancellation without mutable execution arguments", async () => {
    const fetcher = vi.fn<typeof fetch>();

    fetcher.mockResolvedValue(
      jsonResponse({
        ...completedRun,

        status: "CANCELLED",

        result: null,

        resultAvailable: false,

        error: {
          code: "EXECUTION_CANCELLED",
        },
      }),
    );

    await createApiClient({
      fetcher,
    }).cancelRun("run-1");

    expect(fetcher).toHaveBeenCalledWith(
      "/api/runs/run-1/cancel",

      expect.objectContaining({
        method: "POST",

        body: "{}",
      }),
    );
  });

  it("does not retry failed mutations automatically", async () => {
    const fetcher = vi.fn<typeof fetch>();

    fetcher.mockRejectedValue(new Error("Connection lost"));

    await expect(
      createApiClient({
        fetcher,
      }).submitRun("return 42;"),
    ).rejects.toBeInstanceOf(ApiError);

    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("encodes execution identifiers in paths", () => {
    const api = createApiClient();

    expect(api.eventsUrl("run/1?other")).toBe(
      "/api/runs/run%2F1%3Fother/events",
    );
  });
});

const connectionId = "08e25af2-247d-4c83-8b60-2708050ebdaa";
const connection = {
  connectionId,
  clientName: "Claude",
  authenticationMethod: "oauth",
  identityVerification: "registered_client",
  createdAt: timestamp,
  expiresAt: "2026-12-12T10:30:00.000Z",
  initializedAt: null,
  lastSeenAt: null,
  status: "authorized",
};

describe("Connection and activity API", () => {
  it("parses safe connection metadata and discards credential fields", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({connections: [{...connection, token: "private"}]}));
    await expect(createApiClient({fetcher}).listConnections()).resolves.toEqual({connections: [connection]});
    expect(fetcher).toHaveBeenCalledWith("/api/session/connections", expect.objectContaining({credentials: "same-origin", cache: "no-store"}));
  });

  it("rejects inconsistent connection initialization and duplicate IDs", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const api = createApiClient({fetcher});
    fetcher.mockResolvedValueOnce(jsonResponse({connections: [{...connection, status: "initialized"}]}));
    await expect(api.listConnections()).rejects.toMatchObject({code: "INVALID_RESPONSE"});
    fetcher.mockResolvedValueOnce(jsonResponse({connections: [connection, connection]}));
    await expect(api.listConnections()).rejects.toMatchObject({code: "INVALID_RESPONSE"});
  });

  it("requires server-confirmed 204 for revocation", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, {status: 204})).mockResolvedValueOnce(jsonResponse(null));
    const api = createApiClient({fetcher});
    await expect(api.revokeConnection(connectionId)).resolves.toBeUndefined();
    expect(fetcher).toHaveBeenCalledWith(`/api/session/connections/${connectionId}`, expect.objectContaining({method: "DELETE", body: "{}", headers: expect.objectContaining({"Content-Type": "application/json"})}));
    await expect(api.revokeConnection(connectionId)).rejects.toMatchObject({code: "INVALID_RESPONSE"});
  });

  it("rejects invalid connection IDs without a request", async () => {
    const fetcher = vi.fn<typeof fetch>();
    await expect(createApiClient({fetcher}).revokeConnection("bad/id")).rejects.toMatchObject({code: "INVALID_INPUT"});
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("reports unauthorized connection access through the scoped callback", async () => {
    const onUnauthorized = vi.fn();
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({}, 401));
    await expect(createApiClient({fetcher, onUnauthorized}).listConnections()).rejects.toMatchObject({status: 401});
    expect(onUnauthorized).toHaveBeenCalledOnce();
  });

  it("preserves active execution attribution and revision", async () => {
    const run = {...completedRun, status: "RUNNING", terminal: false, result: null, resultAvailable: false, completedAt: null, source: "mcp", connectionId, latestEventId: 2};
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({runs: [run], pendingApprovalCount: 0}));
    await expect(createApiClient({fetcher}).listActiveRuns()).resolves.toEqual({runs: [run], pendingApprovalCount: 0});
  });

  it("rejects terminal, unattributed or inconsistent active snapshots", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const api = createApiClient({fetcher});
    const run = {...completedRun, status: "RUNNING", terminal: false, result: null, resultAvailable: false, completedAt: null, source: "mcp", connectionId, latestEventId: 2};
    for (const body of [
      {runs: [{...completedRun, source: "mcp", connectionId, latestEventId: 2}], pendingApprovalCount: 0},
      {runs: [{...run, connectionId: null}], pendingApprovalCount: 0},
      {runs: [run], pendingApprovalCount: 1},
      {runs: [run, run], pendingApprovalCount: 0},
    ]) {
      fetcher.mockResolvedValueOnce(jsonResponse(body));
      await expect(api.listActiveRuns()).rejects.toMatchObject({code: "INVALID_RESPONSE"});
    }
  });
});
