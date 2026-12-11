import { useEffect, useState } from "react";

type HealthStatus =
  | "checking"
  | "connected"
  | "unavailable";

export function useBackendHealth(): HealthStatus {
  const [status, setStatus] =
    useState<HealthStatus>("checking");

  useEffect(() => {
    const controller = new AbortController();

    const timeout = window.setTimeout(() => {
      controller.abort();
      setStatus("unavailable");
    }, 5000);

    let active = true;

    async function checkHealth() {
      try {
        const response = await fetch("/health", {
          signal: controller.signal,
          cache: "no-store",
        });

        if (!response.ok) {
          throw new Error("Health check failed");
        }

        const data: unknown = await response.json();

        const healthy =
          typeof data === "object" &&
          data !== null &&
          "status" in data &&
          data.status === "ok" &&
          "service" in data &&
          data.service === "vetobox";

        if (active) {
          setStatus(
            healthy ? "connected" : "unavailable",
          );
        }
      } catch {
        if (active) {
          setStatus("unavailable");
        }
      } finally {
        window.clearTimeout(timeout);
      }
    }

    void checkHealth();

    return () => {
      active = false;
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, []);

  return status;
}