import { afterEach, beforeEach, describe, expect, it } from "vitest";

import express from "express";

import type { Server } from "node:http";

import type { AddressInfo } from "node:net";

import { SqliteDatabase } from "../../src/persistence/sqlite-database.js";

import { createPersistentExecutionEngine } from "../../src/persistence/persistent-execution-engine.js";

import {
  createExecutionEventsRouter,
  MAX_SSE_SUBSCRIBERS_PER_SESSION,
} from "../../src/api/execution-events.router.js";

import { ExecutionStatus as Status } from "../../src/execution/execution.types.js";

import type { ExecutionEngine } from "../../src/execution/execution-engine.js";

const SESSION = "sse-session";

const OTHER_SESSION = "another-session";

const REFUND_CODE = `
  return await tools.call(
    "billing.issue_refund",
    {
      chargeId: "CHG-002",
      amountCents: 450000,
      currency: "USD",
      reason: "Confidential refund reason"
    }
  );
`;

interface ParsedFrame {
  readonly id?: number;
  readonly event?: string;
  readonly data?: unknown;
  readonly comment?: string;
}

class StreamReader {
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>;

  readonly #decoder = new TextDecoder();

  #buffer = "";

  constructor(response: Response) {
    if (!response.body) {
      throw new Error("Missing SSE response body");
    }

    this.#reader = response.body.getReader();
  }

  async next(): Promise<ParsedFrame | null> {
    while (!this.#buffer.includes("\n\n")) {
      const chunk = await this.#reader.read();

      if (chunk.done) {
        return null;
      }

      this.#buffer += this.#decoder.decode(chunk.value, { stream: true });
    }

    const boundary = this.#buffer.indexOf("\n\n");

    const raw = this.#buffer.slice(0, boundary);

    this.#buffer = this.#buffer.slice(boundary + 2);

    const frame: {
      id?: number;
      event?: string;
      data?: unknown;
      comment?: string;
    } = {};

    for (const line of raw.split("\n")) {
      if (line.startsWith("id: ")) {
        frame.id = Number(line.slice(4));
      } else if (line.startsWith("event: ")) {
        frame.event = line.slice(7);
      } else if (line.startsWith("data: ")) {
        frame.data = JSON.parse(line.slice(6));
      } else if (line.startsWith(": ")) {
        frame.comment = line.slice(2);
      }
    }

    return frame;
  }

  async until(
    predicate: (frame: ParsedFrame) => boolean,
  ): Promise<ParsedFrame> {
    for (let index = 0; index < 500; index++) {
      const frame = await this.next();

      if (!frame) {
        break;
      }

      if (predicate(frame)) {
        return frame;
      }
    }

    throw new Error("Expected SSE frame not received");
  }

  async all(): Promise<ParsedFrame[]> {
    const frames: ParsedFrame[] = [];

    for (let index = 0; index < 500; index++) {
      const frame = await this.next();

      if (!frame) {
        return frames;
      }

      frames.push(frame);
    }

    throw new Error("SSE stream exceeded test limit");
  }
}

describe("Session-scoped execution SSE", () => {
  let database: SqliteDatabase;

  let engine: ExecutionEngine;

  let server: Server;

  let baseUrl: string;

  let streaming: ReturnType<typeof createExecutionEventsRouter>;

  const controllers = new Set<AbortController>();

  beforeEach(async () => {
    database = new SqliteDatabase({
      path: ":memory:",
    });

    const services = createPersistentExecutionEngine(database);

    engine = services.engine;

    streaming = createExecutionEventsRouter({
      repository: services.repository,

      // Test-only identity injection.
      // Never use this header resolver in production.
      resolveSessionId: (request) => request.get("x-test-session") ?? null,

      pollIntervalMs: 10,

      heartbeatIntervalMs: 50,
    });

    const app = express();

    app.use("/executions", streaming.router);

    await new Promise<void>((resolve, reject) => {
      server = app.listen(0, "127.0.0.1", (error?: Error) => {
        if (error) {
          reject(error);
          return;
        }

        resolve();
      });
    });

    const address = server.address() as AddressInfo;

    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    for (const controller of controllers) {
      controller.abort();
    }

    controllers.clear();

    streaming.dispose();

    try {
      engine.dispose();
    } finally {
      database.close();

      await new Promise<void>((resolve) => {
        server.close(() => resolve());

        server.closeAllConnections();
      });
    }
  });

  async function execute(code = REFUND_CODE) {
    return engine.execute({
      sessionId: SESSION,
      code,
    });
  }

  async function connect(
    runId: string,

    sessionId: string | null = SESSION,

    cursor?: string,
  ) {
    const controller = new AbortController();

    controllers.add(controller);

    const headers: Record<string, string> = {};

    if (sessionId !== null) {
      headers["x-test-session"] = sessionId;
    }

    if (cursor !== undefined) {
      headers["Last-Event-ID"] = cursor;
    }

    const response = await fetch(
      `${baseUrl}/executions/${runId}/events`,

      {
        headers,

        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(3000)]),
      },
    );

    return {
      response,
      controller,
    };
  }

  it("rejects unauthenticated subscriptions", async () => {
    const result = await execute();

    const { response } = await connect(result.id, null);

    expect(response.status).toBe(401);

    expect(streaming.subscriberCount).toBe(0);
  });

  it("rejects access to another session's execution", async () => {
    const result = await execute();

    const { response } = await connect(result.id, OTHER_SESSION);

    expect(response.status).toBe(404);

    expect(streaming.subscriberCount).toBe(0);
  });

  it("does not expose nonexistent executions", async () => {
    const { response } = await connect("unknown-run");

    expect(response.status).toBe(404);

    expect(streaming.subscriberCount).toBe(0);
  });

  it("returns the correct SSE response headers", async () => {
    const result = await execute();

    const { response } = await connect(result.id);

    expect(response.status).toBe(200);

    expect(response.headers.get("content-type")).toContain("text/event-stream");

    expect(response.headers.get("cache-control")).toContain("no-store");

    expect(response.headers.get("x-accel-buffering")).toBe("no");
  });

  it("provides a sanitized pending execution snapshot", async () => {
    const result = await execute();

    const { response } = await connect(result.id);

    const reader = new StreamReader(response);

    const snapshot = await reader.until(
      (frame) => frame.event === "execution.snapshot",
    );

    expect(snapshot.id).toBeUndefined();

    expect(snapshot.data).toMatchObject({
      runId: result.id,

      status: Status.AWAITING_APPROVAL,

      pendingApproval: {
        id: result.pendingApproval!.id,

        toolId: "billing.issue_refund",

        refundCents: 450000,
      },
    });

    expect(JSON.stringify(snapshot)).not.toContain(
      "Confidential refund reason",
    );

    expect(JSON.stringify(snapshot)).not.toContain("arguments_digest");

    expect(JSON.stringify(snapshot)).not.toContain("CHG-002");
  });

  it("replays committed events in increasing order", async () => {
    const result = await execute("return 1;");

    const { response } = await connect(result.id);

    const frames = await new StreamReader(response).all();

    const ids = frames
      .filter((frame) => frame.id !== undefined)
      .map((frame) => frame.id);

    expect(ids).toEqual([1, 2, 3]);

    expect(streaming.subscriberCount).toBe(0);
  });

  it("delivers newly committed events after a human approval", async () => {
    const suspended = await execute();

    const { response } = await connect(suspended.id);

    const reader = new StreamReader(response);

    await reader.until((frame) => frame.event === "approval.requested");

    const completed = engine.approve(
      suspended.id,
      SESSION,
      suspended.pendingApproval!.id,
    );

    expect(completed?.status).toBe(Status.COMPLETED);

    const mutation = await reader.until(
      (frame) => frame.event === "mutation.committed",
    );

    expect(mutation.data).toMatchObject({
      payload: {
        refundCents: 450000,
      },
    });

    const remaining = await reader.all();

    expect(remaining.at(-1)?.data).toMatchObject({
      payload: {
        status: Status.COMPLETED,
      },
    });

    expect(streaming.subscriberCount).toBe(0);
  });

  it("replays missed events after reconnection without duplicates", async () => {
    const suspended = await execute();

    const first = await connect(suspended.id);

    const firstReader = new StreamReader(first.response);

    const lastReceived = await firstReader.until(
      (frame) => frame.event === "approval.requested",
    );

    const cursor = lastReceived.id!;

    first.controller.abort();

    engine.approve(suspended.id, SESSION, suspended.pendingApproval!.id);

    const second = await connect(suspended.id, SESSION, String(cursor));

    const frames = await new StreamReader(second.response).all();

    const ids = frames
      .filter((frame) => frame.id !== undefined)
      .map((frame) => frame.id!);

    expect(ids.length).toBeGreaterThan(0);

    expect(ids[0]).toBe(cursor + 1);

    expect(ids).toEqual(ids.map((_id, index) => cursor + index + 1));
  });

  it("streams veto decisions without mutation evidence", async () => {
    const suspended = await execute();

    const { response } = await connect(suspended.id);

    const reader = new StreamReader(response);

    await reader.until((frame) => frame.event === "approval.requested");

    engine.veto(suspended.id, SESSION, suspended.pendingApproval!.id);

    const frames = await reader.all();

    expect(
      frames.find((frame) => frame.event === "approval.resolved")?.data,
    ).toMatchObject({
      payload: {
        status: "VETOED",
      },
    });

    expect(frames.some((frame) => frame.event === "mutation.committed")).toBe(
      false,
    );
  });

  it("sends periodic heartbeat frames", async () => {
    const result = await execute();

    const { response } = await connect(result.id);

    const reader = new StreamReader(response);

    const heartbeat = await reader.until(
      (frame) => frame.comment === "heartbeat",
    );

    expect(heartbeat.id).toBeUndefined();
  });

  it("releases subscriber resources after client disconnect", async () => {
    const result = await execute();

    const { controller } = await connect(result.id);

    expect(streaming.subscriberCount).toBe(1);

    controller.abort();

    await expect
      .poll(
        () => streaming.subscriberCount,

        {
          interval: 10,
          timeout: 1000,
        },
      )
      .toBe(0);
  });

  it("closes all subscribers when disposed", async () => {
    const result = await execute();

    const { response } = await connect(result.id);

    const reader = new StreamReader(response);

    expect(streaming.subscriberCount).toBe(1);

    streaming.dispose();

    await reader.all();

    expect(streaming.subscriberCount).toBe(0);

    const subsequent = await connect(result.id);

    expect(subsequent.response.status).toBe(503);
  });

  it("enforces per-session subscriber capacity", async () => {
    const result = await execute();

    for (let index = 0; index < MAX_SSE_SUBSCRIBERS_PER_SESSION; index++) {
      const { response } = await connect(result.id);

      expect(response.status).toBe(200);
    }

    const excessive = await connect(result.id);

    expect(excessive.response.status).toBe(429);

    expect(streaming.subscriberCount).toBe(MAX_SSE_SUBSCRIBERS_PER_SESSION);
  });

  it.each(["-1", "1.5", "invalid", "Infinity", "9007199254740992"])(
    "rejects invalid replay cursor %s",
    async (cursor) => {
      const result = await execute();

      const { response } = await connect(result.id, SESSION, cursor);

      expect(response.status).toBe(400);

      expect(streaming.subscriberCount).toBe(0);
    },
  );

  it("rejects replay cursors beyond committed history", async () => {
    const result = await execute("return 1;");

    const { response } = await connect(result.id, SESSION, "999");

    expect(response.status).toBe(400);
  });

  it("returns a snapshot without duplicate events at the latest terminal cursor", async () => {
    const result = await execute("return 1;");

    const { response } = await connect(result.id, SESSION, "3");

    const frames = await new StreamReader(response).all();

    expect(
      frames.find((frame) => frame.event === "execution.snapshot")?.data,
    ).toMatchObject({
      status: Status.COMPLETED,
    });

    expect(frames.some((frame) => frame.id !== undefined)).toBe(false);
  });
});
