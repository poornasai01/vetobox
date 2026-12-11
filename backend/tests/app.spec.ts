import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
} from "vitest";

import { createApp } from "../src/app.js";

describe("Application HTTP integration", () => {
  let server: Server;
  let baseUrl: string;

  beforeAll(async () => {
    server = await new Promise<Server>(
      (resolve, reject) => {
        const instance = createApp().listen(
          0,
          "127.0.0.1",
          () => resolve(instance),
        );

        instance.once("error", reject);
      },
    );

    const address = server.address() as AddressInfo;

    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    if (!server) {
      return;
    }

    server.closeAllConnections();

    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }

        resolve();
      });
    });
  });

  it("returns a successful health response", async () => {
    const response = await fetch(`${baseUrl}/health`);
    const body = await response.json();

    expect(response.status).toBe(200);

    expect(body).toMatchObject({
      status: "ok",
      service: "vetobox",
      version: "0.1.0",
    });

    expect(
      Number.isNaN(Date.parse(body.timestamp)),
    ).toBe(false);
  });

  it("includes a server-generated request ID", async () => {
    const response = await fetch(`${baseUrl}/health`, {
      headers: {
        "X-Request-ID": "untrusted-client-id",
      },
    });

    const requestId =
      response.headers.get("x-request-id");

    expect(requestId).toBeTruthy();
    expect(requestId).not.toBe("untrusted-client-id");

    expect(requestId).toMatch(
      /^[0-9a-f-]{36}$/i,
    );
  });

  it("generates distinct request IDs", async () => {
    const first = await fetch(`${baseUrl}/health`);
    const second = await fetch(`${baseUrl}/health`);

    expect(
      first.headers.get("x-request-id"),
    ).not.toBe(
      second.headers.get("x-request-id"),
    );
  });

  it("does not expose the Express framework header", async () => {
    const response = await fetch(`${baseUrl}/health`);

    expect(
      response.headers.get("x-powered-by"),
    ).toBeNull();
  });

  it("returns a consistent unknown-route response", async () => {
    const response = await fetch(`${baseUrl}/unknown`);
    const body = await response.json();

    expect(response.status).toBe(404);

    expect(body.error).toMatchObject({
      code: "NOT_FOUND",
      message: "The requested resource was not found.",
      requestId: response.headers.get("x-request-id"),
    });
  });

  it("rejects malformed JSON", async () => {
    const response = await fetch(`${baseUrl}/unknown`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: "{invalid",
    });

    const body = await response.json();

    expect(response.status).toBe(400);

    expect(body.error.code).toBe("INVALID_JSON");

    expect(body.error.requestId).toBe(
      response.headers.get("x-request-id"),
    );
  });

  it("rejects oversized request bodies", async () => {
    const response = await fetch(`${baseUrl}/unknown`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        data: "x".repeat(1024 * 1024 + 1),
      }),
    });

    const body = await response.json();

    expect(response.status).toBe(413);

    expect(body.error.code).toBe(
      "PAYLOAD_TOO_LARGE",
    );

    expect(body.error.requestId).toBe(
      response.headers.get("x-request-id"),
    );
  });
});