import { useEffect, useRef, useState } from "react";

import {
  Check,
  Copy,
  KeyRound,
  LoaderCircle,
  Plug,
  ShieldCheck,
} from "lucide-react";

import { ApiError } from "../../api/client";

import type { ApiClient } from "../../api/client";

import type { PairingSecret } from "../../api/contracts";

import {
  formatCountdown,
  remainingApprovalSeconds,
} from "../../playground/approval";

import { Button } from "../ui/Button";
import { GlassPanel } from "../ui/GlassPanel";

interface McpConnectProps {
  api: ApiClient;
}

export function McpConnect({ api }: McpConnectProps) {
  const [pairing, setPairing] = useState<PairingSecret | null>(null);

  const [busy, setBusy] = useState(false);

  const [error, setError] = useState<string | null>(null);

  const [copied, setCopied] = useState(false);

  const [now, setNow] = useState(() => Date.now());

  const requestRef = useRef<AbortController | null>(null);

  const baseUrl = import.meta.env.DEV
    ? "http://127.0.0.1:3000"
    : window.location.origin;

  const endpoint = `${baseUrl}/mcp`;

  const redemptionEndpoint = `${baseUrl}/api/session/redeem`;

  useEffect(() => {
    return () => {
      requestRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (!pairing) {
      return;
    }

    const timer = window.setInterval(() => setNow(Date.now()), 500);

    const expiryTimer = window.setTimeout(
      () => {
        setPairing(null);
        setCopied(false);
      },
      Math.max(0, Date.parse(pairing.expiresAt) - Date.now()),
    );

    return () => {
      window.clearInterval(timer);
      window.clearTimeout(expiryTimer);
    };
  }, [pairing]);

  const remaining = pairing
    ? remainingApprovalSeconds(pairing.expiresAt, now)
    : 0;

  async function generatePairing(): Promise<void> {
    if (requestRef.current) {
      return;
    }

    const controller = new AbortController();

    requestRef.current = controller;

    setBusy(true);
    setError(null);
    setPairing(null);
    setCopied(false);

    try {
      const result = await api.createPairing(controller.signal);

      if (!controller.signal.aborted) {
        setNow(Date.now());
        setPairing(result);
      }
    } catch (failure) {
      if (!controller.signal.aborted) {
        setError(
          failure instanceof ApiError
            ? failure.message
            : "Unable to generate an agent pairing secret.",
        );
      }
    } finally {
      requestRef.current = null;

      if (!controller.signal.aborted) {
        setBusy(false);
      }
    }
  }

  async function copySecret(): Promise<void> {
    if (
      !pairing ||
      remainingApprovalSeconds(pairing.expiresAt, Date.now()) === 0
    ) {
      return;
    }

    try {
      await navigator.clipboard.writeText(pairing.pairingSecret);

      setCopied(true);
    } catch {
      setError("Clipboard unavailable. Copy the pairing secret manually.");
    }
  }

  return (
    <div className="workspace-data-stack">
      <GlassPanel>
        <div className="workspace-data-header">
          <div>
            <h2>Connect an external agent</h2>

            <p>
              Authenticate an MCP client without exposing your browser session
              cookie.
            </p>
          </div>

          <Plug size={24} />
        </div>

        <div className="workspace-data-card">
          <span className="approval-field-label">Transport</span>

          <strong>Streamable HTTP</strong>

          <span className="approval-field-label">MCP endpoint</span>

          <code className="connector-name">{endpoint}</code>

          <span className="approval-field-label">
            Pairing redemption endpoint
          </span>

          <code className="connector-name">{redemptionEndpoint}</code>
        </div>

        <h3 className="workspace-section-title">Secure agent pairing</h3>

        <p className="workspace-data-note">
          Pairing secrets are single-use and expire after at most five minutes.
          Generating another secret replaces any outstanding unused secret for
          this operator session.
        </p>

        <Button
          variant="primary"
          disabled={busy}
          onClick={() => void generatePairing()}
        >
          {busy ? (
            <LoaderCircle size={16} className="loading-icon" />
          ) : (
            <KeyRound size={16} />
          )}

          {busy
            ? "Generating…"
            : pairing
              ? "Generate replacement secret"
              : "Generate pairing secret"}
        </Button>

        {pairing && remaining > 0 && (
          <div className="pairing-secret-panel">
            <div className="workspace-data-row">
              <strong>Single-use pairing secret</strong>

              <span className="pairing-countdown">
                {formatCountdown(remaining)}
              </span>
            </div>

            <code className="pairing-secret-value">
              {pairing.pairingSecret}
            </code>

            <div className="workspace-pagination">
              <Button onClick={() => void copySecret()}>
                {copied ? <Check size={14} /> : <Copy size={14} />}

                {copied ? "Copied" : "Copy secret"}
              </Button>

              <Button
                variant="ghost"
                onClick={() => {
                  setPairing(null);
                  setCopied(false);
                }}
              >
                Hide secret
              </Button>
            </div>

            <p className="workspace-data-note">
              Share only with your trusted agent client. Hiding the secret does
              not revoke it. A redeemed secret cannot be used again.
            </p>
          </div>
        )}

        {error && (
          <p className="run-error" role="alert">
            {error}
          </p>
        )}

        <div className="workspace-data-note">
          Credentials are not stored in localStorage. They do not survive a
          backend restart. Never include secrets in logs, screenshots, URLs or
          source control.
        </div>
      </GlassPanel>

      <GlassPanel>
        <div className="workspace-data-header">
          <div>
            <h2>Connection instructions</h2>

            <p>Use an MCP client supporting authenticated Streamable HTTP.</p>
          </div>

          <ShieldCheck size={22} />
        </div>

        <div className="workspace-data-stack">
          <div className="workspace-data-card">
            <h3>1. Redeem the pairing secret</h3>

            <p>
              POST to the redemption endpoint with a JSON body. Replace the
              placeholder using a trusted credential-handling mechanism.
            </p>

            <pre
              className="workspace-code-block"
              tabIndex={0}
              aria-label="Pairing redemption request example"
            >
              {JSON.stringify(
                {
                  pairingSecret: "<single-use-secret>",
                },
                null,
                2,
              )}
            </pre>

            <p>
              The server returns accessToken, tokenType and expiresAt. Agent
              credentials are valid for at most 30 minutes.
            </p>
          </div>

          <div className="workspace-data-card">
            <h3>2. Initialize MCP transport</h3>

            <p>
              Configure the MCP endpoint and attach the Authorization header to
              every request.
            </p>

            <pre
              className="workspace-code-block"
              tabIndex={0}
              aria-label="MCP authorization header example"
            >
              {"Authorization: Bearer <accessToken>"}
            </pre>

            <p>
              Preserve the MCP session identifier returned by initialization.
            </p>
          </div>

          <div className="workspace-data-card">
            <h3>3. Discover tools</h3>

            <code className="connector-name">discover_tools</code>

            <pre
              className="workspace-code-block"
              tabIndex={0}
              aria-label="MCP tool discovery example"
            >
              {JSON.stringify(
                {
                  query: "Find duplicate customer payments",
                  limit: 5,
                },
                null,
                2,
              )}
            </pre>
          </div>

          <div className="workspace-data-card">
            <h3>4. Execute governed JavaScript</h3>

            <code className="connector-name">execute_guarded_script</code>

            <pre
              className="workspace-code-block"
              tabIndex={0}
              aria-label="Guarded script execution example"
            >
              {JSON.stringify(
                {
                  code: "return { answer: 42 };",
                  waitMs: 0,
                },
                null,
                2,
              )}
            </pre>

            <p>
              For sensitive operations, inspect the pending execution through
              Audit History. Do not resubmit a script simply because human
              approval is pending.
            </p>
          </div>
        </div>
      </GlassPanel>
    </div>
  );
}
