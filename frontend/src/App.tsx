import { lazy, Suspense, useState } from "react";

import {
  Activity,
  ArrowRight,
  Braces,
  ChartNoAxesColumn,
  CircleHelp,
  LoaderCircle,
  RefreshCw,
  Square,
  History,
  Layers3,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Play,
  Plug,
  Shield,
  ShieldCheck,
  Sun,
  Terminal,
} from "lucide-react";

import { AnimatePresence, MotionConfig, motion } from "motion/react";

import { useWorkspace } from "./hooks/useWorkspace";

import { usePlayground } from "./hooks/usePlayground";

import { useExecutionStream } from "./hooks/useExecutionStream";

import { ExecutionTimeline } from "./components/execution/ExecutionTimeline";

import { CodeViewer } from "./components/execution/CodeViewer";

import { ApprovalPanel } from "./components/execution/ApprovalPanel";

import type { ExecutionRun } from "./api/contracts";

import { Ecosystem } from "./components/workspace/Ecosystem";

const ToolRegistry = lazy(() => import("./components/workspace/ToolRegistry").then(module => ({ default: module.ToolRegistry })));

const AuditHistory = lazy(() => import("./components/workspace/AuditHistory").then(module => ({ default: module.AuditHistory })));

const PoliciesView = lazy(() => import("./components/workspace/PoliciesView").then(module => ({ default: module.PoliciesView })));

const McpConnect = lazy(() => import("./components/workspace/McpConnect").then(module => ({ default: module.McpConnect })));

import { scenarios } from "./playground/scenarios";

import { useTheme } from "./hooks/useTheme";

import { Button } from "./components/ui/Button";
import { GlassPanel } from "./components/ui/GlassPanel";
import { EmptyState } from "./components/ui/EmptyState";

const navigation = [
  { id: "ecosystem", label: "Overview", icon: Activity, description: "Monitor your governed AI connections." },
  {
    id: "playground",
    label: "Instant simulation",
    icon: Terminal,
    description: "Run predefined governed scripts against simulated tools.",
  },
  {
    id: "registry",
    label: "Tool registry",
    icon: Layers3,
    description: "Explore available enterprise connectors and their schemas.",
  },
  {
    id: "audit",
    label: "Audit history",
    icon: History,
    description: "Inspect execution history and governance decisions.",
  },
  {
    id: "policies",
    label: "Policies",
    icon: Shield,
    description: "Understand the boundaries governing agent operations.",
  },
  {
    id: "mcp",
    label: "MCP connect",
    icon: Plug,
    description: "Connect external agents to the governed execution gateway.",
  },
  {
    id: "benchmarks",
    label: "Benchmarks",
    icon: ChartNoAxesColumn,
    description: "Compare measured execution efficiency and tool usage.",
  },
] as const;

type WorkspaceView = (typeof navigation)[number]["id"] | "inspection";

const sessionIndicators = {
  loading: {
    label: "Connecting",
    className: "health-checking",
  },

  ready: {
    label: "Session connected",
    className: "health-connected",
  },

  offline: {
    label: "Backend unavailable",
    className: "health-unavailable",
  },

  expired: {
    label: "Session expired",
    className: "health-checking",
  },

  error: {
    label: "Connection error",
    className: "health-unavailable",
  },
} as const;

function App() {
  const workspace = useWorkspace();

  const { state, reconnect } = workspace;

  const stream = useExecutionStream(workspace);

  const synchronized = stream.status === "live" && !state.runError;

  const playground = usePlayground(workspace, synchronized);

  const run = state.run;

  const indicator = sessionIndicators[state.sessionStatus];

  const { theme, toggleTheme } = useTheme();

  const [view, setView] = useState<WorkspaceView>("ecosystem");

  const [collapsed, setCollapsed] = useState(false);

  const [showHelp, setShowHelp] = useState(false);

  const activeView = navigation.find((item) => item.id === view) ?? { label: "Execution inspection", icon: Activity, description: "Inspect a governed execution." };
  const inspection = view === "inspection" || (view === "playground" && Boolean(run && !state.submittedCode));

  function canOpenAuditRun(runId: string): boolean {
    return Boolean(
      workspace.scope &&
      !playground.busy &&
      !playground.recoveryRequired &&
      (!run || run.terminal || run.runId === runId),
    );
  }

  function openAuditRun(selected: ExecutionRun): void {
    const scope = workspace.scope;

    if (!scope || !canOpenAuditRun(selected.runId) || selected.terminal) {
      return;
    }

    workspace.dispatch({
      type: "RUN_RECEIVED",
      scope,
      run: selected,
    });

    setView("inspection");
  }

  function focusPlayground(): void {
    setView("playground");


  }

  return (
    <MotionConfig reducedMotion="user">
      <div
        className={`app-shell ${collapsed ? "sidebar-collapsed" : ""}`}
        data-theme={theme}
      >
        <div className="ambient-background" aria-hidden="true">
          <div className="ambient-orb orb-one" />
          <div className="ambient-orb orb-two" />
        </div>

        <a className="skip-link" href="#workspace">
          Skip to workspace
        </a>

        <aside className="sidebar" aria-label="Workspace sidebar">
          <div className="sidebar-brand">
            <div className="brand-mark">
              <ShieldCheck size={23} strokeWidth={1.7} />
            </div>

            <div className="brand-copy">
              <span className="brand-name">vetobox</span>

              <span className="brand-subtitle">Agent governance</span>
            </div>

            <Button
              variant="ghost"
              className="sidebar-toggle icon-button"
              aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
              aria-expanded={!collapsed}
              onClick={() => setCollapsed((value) => !value)}
            >
              {collapsed ? (
                <PanelLeftOpen size={17} />
              ) : (
                <PanelLeftClose size={17} />
              )}
            </Button>
          </div>

          <div className="sidebar-content">
            <div className="nav-caption">Workspace</div>

            <nav className="workspace-navigation" aria-label="Main navigation">
              {navigation.map((item) => {
                const Icon = item.icon;

                const selected = view === item.id;

                return (
                  <button
                    key={item.id}
                    type="button"
                    className={`nav-item ${selected ? "nav-item-active" : ""}`}
                    aria-current={selected ? "page" : undefined}
                    aria-label={item.label}
                    title={item.label}
                    onClick={() => setView(item.id)}
                  >
                    {selected && (
                      <motion.span
                        layoutId="nav-highlight"
                        className="nav-highlight"
                        transition={{
                          type: "spring",
                          stiffness: 400,
                          damping: 35,
                        }}
                      />
                    )}

                    <Icon size={18} strokeWidth={1.8} className="nav-icon" />

                    <span className="nav-label">{item.label}</span>
                  </button>
                );
              })}
            </nav>
          </div>

          <div className="sidebar-bottom">
            <div className="sidebar-note">
              <ShieldCheck size={21} strokeWidth={1.6} />

              <strong>Governed by design.</strong>

              <p>Agent autonomy, with human authority.</p>
            </div>

            <Button
              variant="ghost"
              className="help-button"
              aria-expanded={showHelp}
              onClick={() => setShowHelp((value) => !value)}
            >
              <CircleHelp size={17} />

              <span className="nav-label">About VetoBox</span>
            </Button>

            <span className="version-label">VETOBOX / V1</span>
          </div>
        </aside>

        <div className="workspace-shell">
          <header className="topbar">
            <div className="breadcrumbs">
              <span className="breadcrumb-parent">Workspace</span>

              <span className="breadcrumb-divider" aria-hidden="true">
                /
              </span>

              <span className="breadcrumb-current">{activeView.label}</span>
            </div>

            <div className="topbar-actions">
              <div className="health-indicator" role="status">
                <span className={`health-dot ${indicator.className}`} />

                <span>{indicator.label}</span>
              </div>

              <div className="topbar-divider" aria-hidden="true" />

              <Button
                variant="ghost"
                className="icon-button theme-toggle"
                aria-label={
                  theme === "dark"
                    ? "Switch to light theme"
                    : "Switch to dark theme"
                }
                title={theme === "dark" ? "Liquid Silver" : "Obsidian Glass"}
                onClick={toggleTheme}
              >
                <AnimatePresence mode="wait" initial={false}>
                  <motion.span
                    key={theme}
                    className="theme-icon"
                    initial={{
                      opacity: 0,
                      rotate: -30,
                    }}
                    animate={{
                      opacity: 1,
                      rotate: 0,
                    }}
                    exit={{
                      opacity: 0,
                      rotate: 30,
                    }}
                    transition={{
                      duration: 0.15,
                    }}
                  >
                    {theme === "dark" ? <Sun size={19} /> : <Moon size={19} />}
                  </motion.span>
                </AnimatePresence>
              </Button>
            </div>
          </header>

          <main id="workspace" className="workspace" tabIndex={-1}>
            {state.sessionStatus !== "ready" && (
              <div
                className="session-banner glass-panel"
                role={state.sessionStatus === "loading" ? "status" : "alert"}
              >
                <div className="session-banner-content">
                  <Shield size={20} />

                  <div>
                    <strong>{indicator.label}</strong>

                    <p>
                      {state.sessionStatus === "loading"
                        ? "Establishing your secure workspace."
                        : state.sessionStatus === "expired"
                          ? "Your session has expired. Reconnect to establish a new workspace."
                          : (state.sessionError?.message ??
                            "Unable to establish an operator session.")}
                    </p>
                  </div>
                </div>

                {state.sessionStatus !== "loading" && (
                  <Button variant="secondary" onClick={() => void reconnect()}>
                    Reconnect
                  </Button>
                )}
              </div>
            )}
            <AnimatePresence initial={false}>
              {showHelp && (
                <motion.div
                  className="about-panel glass-panel"
                  initial={{
                    opacity: 0,
                    y: -8,
                  }}
                  animate={{
                    opacity: 1,
                    y: 0,
                  }}
                  exit={{
                    opacity: 0,
                    y: -8,
                  }}
                >
                  <div>
                    <strong>About VetoBox</strong>

                    <p>
                      A code-mode MCP gateway and mid-script governance sandbox.
                      Sensitive agent actions can be paused for a human
                      decision.
                    </p>
                  </div>

                  <Button onClick={() => setShowHelp(false)}>Close</Button>
                </motion.div>
              )}
            </AnimatePresence>

            <AnimatePresence mode="wait">
              <motion.div
                key={view}
                className="workspace-view"
                initial={{
                  opacity: 0,
                  y: 7,
                }}
                animate={{
                  opacity: 1,
                  y: 0,
                }}
                exit={{
                  opacity: 0,
                  y: -5,
                }}
                transition={{
                  duration: 0.2,
                }}

              >
                {view === "ecosystem" ? (
                  <Ecosystem workspace={workspace} onConnect={() => setView("mcp")} onRegistry={() => setView("registry")} onSimulation={() => setView("playground")} canOpenRun={canOpenAuditRun} onOpenRun={openAuditRun} />
                ) : view === "playground" || view === "inspection" ? (
                  <>
                    <div className="workspace-intro">
                      <div>
                        <div className="eyebrow"><Activity size={13} /> Governance workspace</div>
                        <h1>{inspection ? "Execution inspection" : "Instant simulation"}</h1>
                        <p className="intro-description">{inspection ? "Review the selected server execution and its human approval decisions." : "Run a predefined script against simulated enterprise tools. No external AI is used."}</p>
                      </div>
                      <Button onClick={() => setView("ecosystem")}>Back to overview <ArrowRight size={16} /></Button>
                    </div>

                    <GlassPanel className="composer-panel">
                      {!inspection && <>
                        <div className="composer-heading"><span>Demonstration scenario</span><span className="muted-label">Predefined script</span></div>
                        <p className="intro-description">{playground.scenario?.description}</p>
                      </>}
                      <div className="composer-toolbar">
                        {!inspection && <div className="composer-options">
                          <select
                            className="workspace-select"
                            aria-label="Demonstration scenario"
                            value={playground.scenarioId}
                            disabled={playground.busy || playground.activeRun}
                            onChange={(event) =>
                              playground.selectScenario(event.target.value)
                            }
                          >
                            {scenarios.map((scenario) => (
                              <option key={scenario.id} value={scenario.id}>
                                {scenario.label}
                              </option>
                            ))}
                          </select>
                        </div>}

                        <div className="execution-actions">
                          {playground.activeRun ? (
                            <Button
                              variant="danger"
                              disabled={!playground.canCancel}
                              onClick={() => void playground.cancelRun()}
                            >
                              {playground.operation === "cancel" ? (
                                <LoaderCircle
                                  size={15}
                                  className="loading-icon"
                                />
                              ) : (
                                <Square size={13} />
                              )}

                              {playground.operation === "cancel"
                                ? "Cancelling…"
                                : "Cancel run"}
                            </Button>
                          ) : !inspection ? (
                            <Button
                              variant="primary"
                              disabled={!playground.canRun}
                              onClick={() => void playground.runAgent()}
                            >
                              {playground.operation === "submit" ? (
                                <LoaderCircle
                                  size={15}
                                  className="loading-icon"
                                />
                              ) : (
                                <Play size={15} fill="currentColor" />
                              )}

                              {playground.operation === "submit"
                                ? "Submitting…"
                                : "Run simulation"}
                            </Button>
                          ) : null}
                        </div>
                      </div>

                      {inspection && (!run || run.terminal) && (
                        <Button disabled={!workspace.scope || playground.busy || playground.recoveryRequired} onClick={() => {
                          if (!workspace.scope || playground.busy || playground.recoveryRequired || (run && !run.terminal)) return;
                          workspace.dispatch({ type: "RUN_CLEARED", scope: workspace.scope });
                          setView("playground");
                        }}>Start a new simulation</Button>
                      )}
                      <div className="execution-mode-note">
                        <span>{inspection ? (run?.source === "mcp" ? "External MCP execution" : "Operator or legacy execution") : "Predefined scripts · Simulated enterprise data"}</span>
                      </div>

                      {playground.recoveryRequired && (
                        <div className="run-error" role="alert">
                          <strong>Submission outcome uncertain</strong>

                          <p>
                            The server may have accepted the previous execution.
                            New submissions are disabled until you inspect your
                            recent runs.
                          </p>

                          <Button
                            disabled={playground.busy}
                            onClick={() => void playground.inspectRecentRuns()}
                          >
                            <RefreshCw size={14} />
                            Inspect recent runs
                          </Button>

                          {playground.recoveryInspected && (
                            <>
                              {playground.recoveryRuns.length === 0 ? (
                                <p>No recent executions were returned.</p>
                              ) : (
                                <div className="recovery-run-list">
                                  {playground.recoveryRuns.map((item) => (
                                    <Button
                                      key={item.runId}
                                      disabled={playground.busy}
                                      onClick={() =>
                                        void playground.recoverRun(item.runId)
                                      }
                                    >
                                      {item.runId.slice(0, 12)}
                                      {" · "}
                                      {item.status.replaceAll("_", " ")}
                                      {" · "}
                                      {new Date(
                                        item.createdAt,
                                      ).toLocaleTimeString()}
                                    </Button>
                                  ))}
                                </div>
                              )}

                              {!playground.recoveryRuns.some(
                                (item) => !item.terminal,
                              ) && (
                                <Button
                                  disabled={playground.busy}
                                  onClick={playground.acknowledgeRecovery}
                                >
                                  I checked history — enable new execution
                                </Button>
                              )}
                            </>
                          )}
                        </div>
                      )}

                      {state.runError && (
                        <div className="run-error" role="alert">
                          <strong>{state.runError.code}</strong>

                          <p>{state.runError.message}</p>

                          {!run && (
                            <p>
                              If the submission response was lost, the server
                              may have created an execution. Check execution
                              history before retrying.
                            </p>
                          )}

                          {run && (
                            <Button
                              disabled={playground.busy}
                              onClick={() => void playground.refreshRun()}
                            >
                              <RefreshCw size={14} />
                              Refresh run
                            </Button>
                          )}
                        </div>
                      )}
                    </GlassPanel>

                    <div className="workspace-panels">
                      <GlassPanel className="execution-panel" delay={0.06}>
                        <div className="panel-header">
                          <div className="panel-title">
                            <Activity size={17} />

                            <h2>Execution timeline</h2>
                          </div>

                          <span className="panel-status" role="status">
                            {run?.status.replaceAll("_", " ") ??
                              (playground.operation === "submit"
                                ? "Submitting"
                                : "Idle")}
                          </span>
                        </div>

                        {run ? (
                          <div className="run-summary" aria-live="polite">
                            <div className="run-summary-row">
                              <span>Execution</span>
                              <code title={run.runId}>
                                {run.runId.slice(0, 12)}
                              </code>
                            </div>

                            <div className="run-summary-row">
                              <span>Status</span>

                              <strong>{run.status.replaceAll("_", " ")}</strong>
                            </div>

                            {run.error && (
                              <div className="run-error">{run.error.code}</div>
                            )}

                            {run.terminal && run.resultAvailable && (
                              <pre
                                className="run-result"
                                tabIndex={0}
                                aria-label="Execution result"
                              >
                                {JSON.stringify(run.result, null, 2)}
                              </pre>
                            )}

                            {run.status === "COMPLETED" &&
                              !run.resultAvailable && (
                                <p className="muted-label">
                                  Execution completed. Raw result is unavailable
                                  in this snapshot.
                                </p>
                              )}

                            {!run.terminal && (
                              <Button
                                disabled={playground.busy}
                                onClick={() => void playground.refreshRun()}
                              >
                                <RefreshCw size={14} />
                                Refresh status
                              </Button>
                            )}

                            <ExecutionTimeline
                              run={run}
                              events={state.events}
                              connection={stream.status}
                              onReconnect={stream.reconnectStream}
                            />
                          </div>
                        ) : (
                          <>
                            <div
                              className="execution-progress"
                              aria-label="No execution snapshot"
                            />

                            <EmptyState
                              icon={Activity}
                              title={
                                playground.operation === "submit"
                                  ? "Submitting execution"
                                  : "No execution yet"
                              }
                              description={
                                playground.operation === "submit"
                                  ? "Waiting for a response from the governed sandbox."
                                  : inspection ? "Select an active execution from Overview." : "Select a scenario and run the simulation."
                              }
                            />
                          </>
                        )}
                      </GlassPanel>

                      <GlassPanel className="approval-panel" delay={0.12}>
                        <div className="panel-header">
                          <div className="panel-title">
                            <ShieldCheck size={17} />

                            <h2>Human oversight</h2>
                          </div>
                        </div>

                        <ApprovalPanel
                          key={`${state.generation}:${run?.runId ?? "empty"}`}
                          run={run}
                          busy={playground.busy}
                          synchronized={synchronized}
                          operation={playground.operation}
                          onDecision={playground.decideApproval}
                          onRefresh={playground.refreshRun}
                        />
                      </GlassPanel>
                    </div>

                    <GlassPanel className="code-panel" delay={0.18}>
                      <div className="panel-header">
                        <div className="panel-title">
                          <Braces size={17} />

                          <h2>Execution JavaScript</h2>
                        </div>

                        <span className="muted-label">QuickJS</span>
                      </div>

                      <CodeViewer
                        key={`${state.generation}:${run?.runId ?? "empty"}`}
                        code={state.submittedCode}
                        unavailable={Boolean(run && !state.submittedCode)}
                        pendingTool={
                          run?.status === "AWAITING_APPROVAL"
                            ? (run.pendingApproval?.toolId ?? null)
                            : null
                        }
                      />
                    </GlassPanel>
                  </>
                ) : (
                  <>
                    <div className="workspace-intro">
                      <div>
                        <div className="eyebrow">
                          <activeView.icon size={14} />
                          Governance workspace
                        </div>

                        <h1>{activeView.label}</h1>

                        <p className="intro-description">
                          {activeView.description}
                        </p>
                      </div>
                    </div>

                    {state.sessionStatus !== "ready" ? (
                      <GlassPanel>
                        <EmptyState
                          icon={Shield}
                          title="Operator session required"
                          description="Connect your workspace before accessing server data."
                        />
                      </GlassPanel>
                    ) : (
                      <div key={`${state.generation}:${view}`}><Suspense fallback={<p role="status">Loading workspace…</p>}>
                        {view === "registry" ? (
                          <ToolRegistry api={workspace.api} />
                        ) : view === "audit" ? (
                          <AuditHistory
                            api={workspace.api}
                            canOpenRun={canOpenAuditRun}
                            onOpenRun={openAuditRun}
                          />
                        ) : view === "policies" ? (
                          <PoliciesView api={workspace.api} />
                        ) : view === "mcp" ? (
                          <McpConnect workspace={workspace} />
                        ) : (
                          <GlassPanel>
                            <EmptyState
                              icon={activeView.icon}
                              title="Benchmark measurements pending"
                              description="Measured schema context usage and execution comparisons will appear here after reproducible benchmark collection."
                            />

                            <p className="benchmark-methodology">
                              Benchmark comparisons will use the actual
                              connector schemas, MCP primitives and discovery
                              responses. Upfront context usage and total task
                              usage will be reported separately. No estimated
                              savings are presented as measured results.
                            </p>

                            <div className="empty-state-action">
                              <Button onClick={focusPlayground}>
                                Open instant simulation
                                <ArrowRight size={15} />
                              </Button>
                            </div>
                          </GlassPanel>
                        )}
                      </Suspense></div>
                    )}
                  </>
                )}
              </motion.div>
            </AnimatePresence>

            <footer className="workspace-footer">
              <span>
                <ShieldCheck size={13} />
                Governed execution environment
              </span>

              <span>VetoBox v0.1.0</span>
            </footer>
          </main>
        </div>
      </div>
    </MotionConfig>
  );
}

export default App;
