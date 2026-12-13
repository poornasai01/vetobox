import { useEffect, useRef, useState } from "react";

import {
  Check,
  Copy,
  KeyRound,
  LoaderCircle,
  Plug,
  RefreshCw,
  Unplug,
  ShieldCheck,
} from "lucide-react";

import { ApiError } from "../../api/client";

import type { useWorkspace } from "../../hooks/useWorkspace";
import { connectionStatus } from "../../state/connection-state";
import { QueryStatus } from "./QueryStatus";

import type { PairingSecret } from "../../api/contracts";

import {
  formatCountdown,
  remainingApprovalSeconds,
} from "../../playground/approval";

import { Button } from "../ui/Button";
import { GlassPanel } from "../ui/GlassPanel";

interface McpConnectProps {
  workspace: ReturnType<typeof useWorkspace>;
}

export function McpConnect({ workspace }: McpConnectProps) {
  const { api, connections, activity } = workspace;
  const [revoking, setRevoking] = useState<string | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [connectionMessage, setConnectionMessage] = useState<string | null>(null);
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const revokeRef = useRef<AbortController | null>(null);
  const reloadConnections = connections.reload;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    reloadConnections();
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => {
      window.clearInterval(timer);
      revokeRef.current?.abort();
    };
  }, [reloadConnections]);

  async function disconnect(connectionId: string) {
    if (revokeRef.current || confirmId !== connectionId) return;
    const controller = new AbortController();
    revokeRef.current = controller;
    setRevoking(connectionId);
    setConnectionMessage(null);
    setConnectionError(null);
    try {
      await api.revokeConnection(connectionId, controller.signal);
      if (!controller.signal.aborted) {
        setConnectionMessage("Connection revoked by the server.");
      }
    } catch (failure) {
      if (!controller.signal.aborted) {
        setConnectionError(failure instanceof ApiError && failure.status === 404
          ? "Connection is no longer available. The list will refresh."
          : "Disconnection could not be confirmed. Refresh and review the connection before retrying.");
      }
    } finally {
      if (revokeRef.current === controller) revokeRef.current = null;
      if (!controller.signal.aborted) {
        setRevoking(null);
        setConfirmId(null);
        connections.reload();
        activity.reload();
      }
    }
  }

  const [pairing, setPairing] = useState<PairingSecret | null>(null);

  const [busy, setBusy] = useState(false);

  const [error, setError] = useState<string | null>(null);

  const [copied, setCopied] = useState(false);

  const requestRef = useRef<AbortController | null>(null);

  const baseUrl = import.meta.env.DEV
    ? "http://127.0.0.1:3000"
    : window.location.origin;

  const endpoint = `${baseUrl}/mcp`;
  const hosted = !import.meta.env.DEV && window.location.protocol === "https:";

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
          <div><h2>AI connections</h2><p>Manage individual grants in this guest workspace.</p></div>
          <Button disabled={connections.loading || revoking !== null} onClick={connections.reload}><RefreshCw size={14} /> Refresh</Button>
        </div>
        <QueryStatus loading={connections.loading} error={connections.error} onRetry={connections.reload} />
        {connections.data?.connections.length === 0 && <p className="workspace-data-note">No AI connections authorized yet.</p>}
        <div className="workspace-data-stack">
          {connections.data?.connections.map(connection => (
            <div className="workspace-data-card" key={connection.connectionId}>
              <strong>{connection.clientName}</strong>
              <span className="ecosystem-state">{connectionStatus(connection, now).replaceAll("_", " ")}</span>
              <p>{connection.authenticationMethod} · {connection.identityVerification.replaceAll("_", " ")}</p>
              <code className="connector-name">{connection.connectionId}</code>
              <p>Expires: {new Date(connection.expiresAt).toLocaleString()}</p>
              <p>Last observed: {connection.lastSeenAt ? new Date(connection.lastSeenAt).toLocaleString() : "Not observed"}</p>
              {confirmId === connection.connectionId ? <>
                <p>Revoke this grant and cancel its outstanding executions? Previously committed effects remain.</p>
                <div className="workspace-pagination">
                  <Button variant="danger" disabled={revoking !== null} onClick={() => void disconnect(connection.connectionId)}>{revoking === connection.connectionId ? "Disconnecting…" : "Confirm disconnect"}</Button>
                  <Button disabled={revoking !== null} onClick={() => setConfirmId(null)}>Cancel</Button>
                </div>
              </> : <Button variant="secondary" disabled={revoking !== null} onClick={() => { setConfirmId(connection.connectionId); setConnectionMessage(null); setConnectionError(null); }}><Unplug size={14} /> Disconnect</Button>}
            </div>
          ))}
        </div>
        {connectionMessage && <p role="status">{connectionMessage}</p>}
        {connectionError && <p className="run-error" role="alert">{connectionError}</p>}
        <p className="workspace-data-note">Authorization does not prove client initialization or a live socket. Client labels are not verified platform identities. Reconnect by authorizing a new grant.</p>
      </GlassPanel>
      <GlassPanel>
        <div className="workspace-data-header"><div><h2>Connect Claude (native OAuth)</h2><p>Primary native client target. Hosted interoperability has not yet been verified.</p></div><ShieldCheck size={22} /></div>
        {!hosted && <p className="workspace-data-note">Native cloud clients require a reachable HTTPS deployment with the canonical public origin configured. Use generic pairing for local testing.</p>}
        {hosted && <div className="workspace-data-card"><span className="approval-field-label">Hosted MCP endpoint</span><code className="connector-name">{endpoint}</code><a className="vb-button vb-button--secondary" href="/api/oauth/consent" target="_blank" rel="noopener noreferrer">Open guest authorization page</a></div>}
        <ol className="workspace-data-stack">
          <li>In a compatible Claude connector configuration, add the hosted MCP endpoint. If asked for a public OAuth client ID, use <code>vetobox-claude</code>. No client secret is configured.</li>
          <li>Open the guest authorization page in your original VetoBox browser and generate a temporary linking secret.</li>
          <li>Enter that secret only in the VetoBox authorization form opened by the AI client. Copy the authorization reference shown after linking.</li>
          <li>Return to the original guest authorization page, inspect the reference and review the client and callback before approving or denying.</li>
          <li>Return to the authorization tab and continue. Refresh AI connections here to check authorization and initialization.</li>
        </ol>
        <p className="workspace-data-note">Never paste linking secrets into AI chat. No internal LLM key is required. If your client cannot complete this flow, use the generic MCP pairing option below.</p>
      </GlassPanel>
      <GlassPanel>
        <div className="workspace-data-header">
          <div>
            <h2>Generic MCP client pairing</h2>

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
              Overview or Audit History. Retain the run ID and call
              get_execution_status after the operator decides. Do not resubmit
              the script simply because human approval is pending.
            </p>
          </div>
        </div>
      </GlassPanel>
    </div>
  );
}
