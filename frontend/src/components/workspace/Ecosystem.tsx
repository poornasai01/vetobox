import { useCallback, useEffect, useRef, useState } from "react";
import { Bot, ShieldCheck, Database, Mail, CreditCard, ArrowRight, RefreshCw, Plug } from "lucide-react";
import type { useWorkspace } from "../../hooks/useWorkspace";
import type { ExecutionRun } from "../../api/contracts";
import { useWorkspaceQuery } from "../../hooks/useWorkspaceQuery";
import { connectionStatus } from "../../state/connection-state";
import { Button } from "../ui/Button";
import { GlassPanel } from "../ui/GlassPanel";
import { QueryStatus } from "./QueryStatus";

interface Props {
  workspace: ReturnType<typeof useWorkspace>;
  onConnect: () => void;
  onRegistry: () => void;
  onSimulation: () => void;
  canOpenRun: (id: string) => boolean;
  onOpenRun: (run: ExecutionRun) => void;
}

const packs = [
  { domain: "billing", label: "Billing", icon: CreditCard },
  { domain: "database", label: "Database", icon: Database },
  { domain: "email", label: "Email", icon: Mail },
] as const;

interface WirePath { id: string; d: string; }

// Measure real card edges rather than assuming equally sized or equally spaced nodes.
function useTopologyPaths(layoutKey: string) {
  const gridRef = useRef<HTMLDivElement>(null);
  const [paths, setPaths] = useState<WirePath[]>([]);
  useEffect(() => {
    const grid = gridRef.current;
    if (!grid) return;
    let frame = 0;
    const measure = () => {
      const core = grid.querySelector<HTMLElement>(".ecosystem-core");
      if (!core) return;
      const bounds = grid.getBoundingClientRect();
      const gateway = core.getBoundingClientRect();
      const next = Array.from(grid.querySelectorAll<HTMLElement>("[data-wire-node]")).map(node => {
        const rect = node.getBoundingClientRect();
        const id = node.dataset.wireNode!;
        const isTool = id.startsWith("tool:");
        const x1 = (isTool ? gateway.right : rect.right) - bounds.left;
        const y1 = (isTool ? gateway.top + gateway.height / 2 : rect.top + rect.height / 2) - bounds.top;
        const x2 = (isTool ? rect.left : gateway.left) - bounds.left;
        const y2 = (isTool ? rect.top + rect.height / 2 : gateway.top + gateway.height / 2) - bounds.top;
        const mid = (x1 + x2) / 2;
        return { id, d: `M${x1} ${y1} C${mid} ${y1} ${mid} ${y2} ${x2} ${y2}` };
      });
      setPaths(previous => JSON.stringify(previous) === JSON.stringify(next) ? previous : next);
    };
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    };
    const observer = new ResizeObserver(schedule);
    observer.observe(grid);
    grid.querySelectorAll(".ecosystem-column, .ecosystem-core, [data-wire-node]").forEach(node => observer.observe(node));
    schedule();
    return () => { observer.disconnect(); cancelAnimationFrame(frame); };
  }, [layoutKey]);
  return { gridRef, paths };
}

export function Ecosystem({ workspace, onConnect, onRegistry, onSimulation, canOpenRun, onOpenRun }: Props) {
  const { scope, api, connections, activity } = workspace;
  const load = useCallback((signal: AbortSignal) => api.getCatalog(signal), [api]);
  const catalog = useWorkspaceQuery(JSON.stringify(["ecosystem-catalog", scope]), load, scope !== null);
  const [now, setNow] = useState(() => Date.now());

useEffect(() => {
  const timer = window.setInterval(() => {
    setNow(Date.now());
  }, 1000);

  return () => window.clearInterval(timer);
}, []);
  const agents = connections.data?.connections ?? [];
  const pageSize = 3;
  const scopeKey = JSON.stringify(scope);
  const [agentPage, setAgentPage] = useState({ scopeKey, index: 0 });
  const pageCount = Math.max(1, Math.ceil(agents.length / pageSize));
  const page = Math.min(agentPage.scopeKey === scopeKey ? agentPage.index : 0, pageCount - 1);
  const visibleAgents = agents.slice(page * pageSize, (page + 1) * pageSize);
  const hasInitializedAgent = agents.some(agent => {
    const status = connectionStatus(agent, now);
    return status === "initialized" || status === "recently_active";
  });
  const pending = activity.data?.pendingApprovalCount;
  const runs = [...(activity.data?.runs ?? [])].sort((a, b) => Number(b.status === "AWAITING_APPROVAL") - Number(a.status === "AWAITING_APPROVAL"));
  const pendingDomains = new Set(runs.flatMap(run => run.status === "AWAITING_APPROVAL" && run.pendingApproval ? [run.pendingApproval.toolId.split(".")[0]] : []));
  const activeConnections = new Set(runs.filter(run => run.source === "mcp" && run.connectionId).map(run => run.connectionId));
  const pendingConnections = new Set(runs.filter(run => run.source === "mcp" && run.status === "AWAITING_APPROVAL").map(run => run.connectionId));
  const initializedConnections = new Set(agents.filter(agent => {
    const status = connectionStatus(agent, now);
    return status === "initialized" || status === "recently_active";
  }).map(agent => agent.connectionId));
  const layoutKey = JSON.stringify([scope, visibleAgents.map(agent => agent.connectionId), agents.length, Boolean(connections.data), Boolean(catalog.data), activeConnections.size, connections.loading, catalog.loading, connections.error, catalog.error]);
  const { gridRef, paths } = useTopologyPaths(layoutKey);
  const running = runs.some(run => run.status === "RUNNING" || run.status === "CREATED");

  return (
    <>
      <div className="workspace-intro">
        <div>
          <div className="eyebrow"><ShieldCheck size={14} /> Governance workspace</div>
          <h1>Let agents act.<span className="heading-accent"> Keep humans in control.</span></h1>
          <p className="intro-description">Connect your own AI client. VetoBox governs its access to simulated enterprise tools.</p>
        </div>
        <Button variant="primary" disabled={!scope} onClick={onConnect}><Plug size={16} /> Connect AI</Button>
      </div>
      <GlassPanel className="ecosystem-panel">
        <div className="workspace-data-header">
          <div><h2>Connected ecosystem</h2><p>Authorized grants and tool catalog from your guest workspace. Activity refreshes automatically while this tab is visible.</p></div>
          <Button disabled={!scope || connections.loading || activity.loading || catalog.loading} onClick={() => { connections.reload(); activity.reload(); catalog.reload(); }}><RefreshCw size={14} /> Refresh</Button>
        </div>
        {!scope ? <p role="status">Connect your operator session to view the ecosystem.</p> : (
          <div className="ecosystem-grid" ref={gridRef}>
            <svg className="ecosystem-topology" aria-hidden="true">
              {paths.filter(({ id }) => id.startsWith("tool:") || (id === "agent:empty" ? agents.length === 0 : visibleAgents.some(agent => id === `agent:${agent.connectionId}`))).map(({ id, d }, index) => {
                const isTool = id.startsWith("tool:");
                const connectionId = id.slice(6);
                const connected = isTool || initializedConnections.has(connectionId);
                const awaiting = isTool ? pendingDomains.has(id.slice(5)) : pendingConnections.has(connectionId);
                const active = !isTool && activeConnections.has(connectionId);
                return <g key={id} className={`ecosystem-topology-branch${connected ? " is-connected" : ""}${active ? " is-active" : ""}${awaiting ? " is-pending" : ""}`}>
                  <path className="ecosystem-topology-line" d={d} pathLength={100} />
                  {connected && !awaiting && <path className="ecosystem-topology-pulse" d={d} pathLength={100} style={{ animationDelay: `${index * -0.65}s` }} />}
                </g>;
              })}
            </svg>
            <section className="ecosystem-column ecosystem-agents" aria-label="AI connections">
              <div className="ecosystem-agent-heading">
                <h3>AI agents{connections.data ? ` (${agents.length})` : ""}</h3>
                {pageCount > 1 && <div className="ecosystem-agent-pagination" aria-label="Agent pages">
                  <button type="button" aria-label="Previous agent page" disabled={page === 0} onClick={() => setAgentPage({ scopeKey, index: page - 1 })}>‹</button>
                  <span aria-live="polite">{page + 1}/{pageCount}</span>
                  <button type="button" aria-label="Next agent page" disabled={page + 1 === pageCount} onClick={() => setAgentPage({ scopeKey, index: page + 1 })}>›</button>
                </div>}
              </div>
              <div className="ecosystem-agent-stack">
                <QueryStatus loading={connections.loading} error={connections.error} onRetry={connections.reload} />
                {connections.data && agents.length === 0 && <div className="ecosystem-node" data-wire-node="agent:empty"><Bot size={22} /><strong>No AI connected</strong><p>Use your own AI client to submit governed scripts.</p></div>}
                {visibleAgents.map(agent => <div className={`ecosystem-node ecosystem-agent-card${agents.length > 1 ? " is-compact" : ""}${activeConnections.has(agent.connectionId) ? " ecosystem-agent-active" : ""}`} key={agent.connectionId} data-wire-node={`agent:${agent.connectionId}`}>
                  <div className="ecosystem-agent-name"><Bot size={18} /><strong title={agent.clientName}>{agent.clientName}</strong></div>
                  <div className="ecosystem-agent-details"><span className="ecosystem-state">{pendingConnections.has(agent.connectionId) ? "Approval required" : activeConnections.has(agent.connectionId) ? "Execution active" : connectionStatus(agent, now).replaceAll("_", " ")}</span><code title={agent.connectionId}>{agent.connectionId.slice(0, 8)}</code></div>
                  <small>{agent.identityVerification.replaceAll("_", " ")} · {agent.authenticationMethod}</small>
                </div>)}
              </div>
              <Button onClick={onConnect}><Plug size={14} /> Add connection</Button>
            </section>
            <div className={`ecosystem-wire ecosystem-agent-wire${hasInitializedAgent ? " ecosystem-wire-connected" : ""}`} aria-hidden="true"><span /></div>
            <section className="ecosystem-column ecosystem-gateway" aria-label="Governance gateway">
              <h3>Governance gateway</h3>
              <div className={`ecosystem-core${pending ? " ecosystem-core-pending" : running ? " ecosystem-core-running" : ""}`}>
                <ShieldCheck size={36} strokeWidth={1.5} />
                <strong>VetoBox</strong>
                <span>Code-mode MCP</span>
                <span className="ecosystem-gateway-status">{pending ? "Approval required" : running ? "Execution active" : activity.data ? "No pending approvals" : "Activity unavailable"}</span>
              </div>
              <div className={`ecosystem-gateway-summary${pending ? " ecosystem-summary-pending" : ""}`}>
                <strong>{pending ?? "—"} pending {pending === 1 ? "approval" : "approvals"}</strong>
                <span>{activity.data ? `${runs.length} active ${runs.length === 1 ? "execution" : "executions"}` : "Activity unavailable"}</span>
              </div>
            </section>
            <div className="ecosystem-wire ecosystem-tool-wire" aria-hidden="true"><span /></div>
            <section className="ecosystem-column" aria-label="Simulated tool packs">
              <h3>Enterprise tools</h3>
              <div className="ecosystem-tool-body">
              <QueryStatus loading={catalog.loading} error={catalog.error} onRetry={catalog.reload} />
              {catalog.data && <div className="ecosystem-tool-stack">
                {packs.map(pack => {
                const tools = catalog.data!.tools.filter(tool => tool.domain === pack.domain);
                const Icon = pack.icon;
                const reads = tools.filter(tool => tool.risk === "read").length;
                const mutations = tools.filter(tool => tool.risk === "mutation").length;
                return <div className={`ecosystem-node ecosystem-tool-node${pendingDomains.has(pack.domain) ? " ecosystem-tool-pending" : ""}`} key={pack.domain} data-wire-node={`tool:${pack.domain}`}>
                  <Icon size={22} />
                  <div><strong>{pack.label}</strong><span>{tools.length} tools · Simulated</span><small>{reads} {reads === 1 ? "read" : "reads"} · {mutations} {mutations === 1 ? "mutation" : "mutations"}</small></div>
                </div>;
              })}</div>}
              </div>
              <Button onClick={onRegistry}>View tool registry <ArrowRight size={14} /></Button>
            </section>
          </div>
        )}
        <p className="ecosystem-footnote">Ambient wire motion illustrates topology, not live network traffic. Amber identifies server-reported pending tool approvals. Client labels are not verified platform identities.</p>
      </GlassPanel>
      <GlassPanel>
        <div className="workspace-data-header"><div><h2>Active executions</h2><p>Server-reported runs awaiting completion or a human decision. Inspect one run at a time; automatic updates never replace your selection.</p></div></div>
        <QueryStatus loading={activity.loading} error={activity.error} onRetry={activity.reload} />
        {activity.data && runs.length === 0 && <p className="muted-label">No active executions.</p>}
        {!scope && <p className="muted-label">Session required.</p>}
        <div className="ecosystem-runs">
          {runs.map(run => <div className="ecosystem-run" key={run.runId}>
            <div><strong>{run.status.replaceAll("_", " ")}</strong><p>{run.source === "mcp" ? "External AI" : "Operator or legacy"} · {run.runId.slice(0, 12)}</p>{run.connectionId && <small>Connection {run.connectionId.slice(0, 12)}</small>}{run.pendingApproval && <p>{run.pendingApproval.toolId}</p>}</div>
            <Button disabled={!canOpenRun(run.runId)} onClick={() => onOpenRun(run)}>Inspect run <ArrowRight size={14} /></Button>
          </div>)}
        </div>
      </GlassPanel>
      <GlassPanel><div className="workspace-data-header"><div><h2>Try without connecting an AI</h2><p>Run predefined scripts against simulated tools. No external AI is used.</p></div><Button onClick={onSimulation}>Instant simulation <ArrowRight size={14} /></Button></div></GlassPanel>
    </>
  );
}
