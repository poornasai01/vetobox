import { isAbsolute } from "node:path";
import { createOAuthConfiguration } from "../auth/oauth/oauth-config.js";

export function validateProductionConfiguration(input: Record<string, string | undefined>) {
  const publicOrigin = input.VETOBOX_PUBLIC_ORIGIN;
  if (!publicOrigin) throw new Error("VETOBOX_PUBLIC_ORIGIN is required in production");
  try {
    createOAuthConfiguration(publicOrigin, true);
  } catch {
    throw new Error("Invalid VETOBOX_PUBLIC_ORIGIN configuration");
  }
  const databasePath = input.VETOBOX_DATABASE_PATH;
  if (!databasePath || !isAbsolute(databasePath) || databasePath.includes("\0")) {
    throw new Error("VETOBOX_DATABASE_PATH must be an absolute file path in production");
  }
  const proxy = input.VETOBOX_PROXY_MODE ?? "direct";
  if (proxy !== "direct" && proxy !== "railway") {
    throw new Error("Invalid VETOBOX_PROXY_MODE configuration");
  }
  if (proxy === "railway" && (!input.RAILWAY_ENVIRONMENT_ID || !input.RAILWAY_SERVICE_ID)) {
    throw new Error("Railway proxy mode requires Railway service metadata");
  }
  return { publicOrigin, databasePath, proxyMode: proxy } as const;
}
