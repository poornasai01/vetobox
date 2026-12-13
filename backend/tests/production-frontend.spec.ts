import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";

describe("Production frontend serving", () => {
  let directory: string;
  let server: Server;
  let origin: string;

  beforeAll(async () => {
    directory = mkdtempSync(join(tmpdir(), "vetobox-frontend-"));
    mkdirSync(join(directory, "assets"));
    writeFileSync(join(directory, "index.html"), "<!doctype html><title>VetoBox</title>");
    writeFileSync(join(directory, "assets", "index-test.js"), "export {};");
    writeFileSync(join(directory, "favicon.svg"), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    writeFileSync(join(directory, "private.txt"), "not public");
    server = await new Promise<Server>((resolve, reject) => {
      const instance = createApp({ frontendDist: directory }).listen(0, "127.0.0.1", () => resolve(instance));
      instance.once("error", reject);
    });
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
    if (directory) rmSync(directory, { recursive: true, force: true });
  });

  it("serves the application shell with a browser-only CSP and no-store", async () => {
    const response = await fetch(`${origin}/`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(response.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).toContain("VetoBox");
  });

  it("serves hashed assets with immutable caching and the public favicon", async () => {
    const asset = await fetch(`${origin}/assets/index-test.js`);
    expect(asset.status).toBe(200);
    expect(asset.headers.get("cache-control")).toContain("immutable");
    expect(await asset.text()).toBe("export {};");
    const favicon = await fetch(`${origin}/favicon.svg`);
    expect(favicon.status).toBe(200);
    expect(favicon.headers.get("content-type")).toContain("image/svg+xml");
    await favicon.text();
  });

  it("keeps the health endpoint and restrictive API security policy", async () => {
    const response = await fetch(`${origin}/health`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toBe("default-src 'none'; frame-ancestors 'none'");
    expect(await response.json()).toMatchObject({ status: "ok" });
  });

  it("does not serve private files or turn unknown API, OAuth and MCP routes into HTML", async () => {
    for (const path of ["/private.txt", "/assets/missing.js", "/api/unknown", "/mcp/unknown", "/oauth/unknown"]) {
      const response = await fetch(`${origin}${path}`);
      expect(response.status).toBe(404);
      expect(response.headers.get("content-type")).toContain("application/json");
      await response.json();
    }
  });
});
