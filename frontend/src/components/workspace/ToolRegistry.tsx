import { useCallback, useState } from "react";

import { Layers3, RefreshCw, Search } from "lucide-react";

import { motion } from "motion/react";

import type { ApiClient } from "../../api/client";

import { useWorkspaceQuery } from "../../hooks/useWorkspaceQuery";

import { Button } from "../ui/Button";
import { EmptyState } from "../ui/EmptyState";
import { GlassPanel } from "../ui/GlassPanel";

import { QueryStatus } from "./QueryStatus";

interface ToolRegistryProps {
  api: ApiClient;
}

const domains = ["all", "billing", "database", "email"] as const;

type DomainFilter = (typeof domains)[number];

export function ToolRegistry({ api }: ToolRegistryProps) {
  const [search, setSearch] = useState("");
  const [domain, setDomain] = useState<DomainFilter>("all");

  const load = useCallback(
    (signal: AbortSignal) => api.getCatalog(signal),
    [api],
  );

  const query = useWorkspaceQuery("catalog", load);

  const tools = query.data?.tools ?? [];

  const normalizedSearch = search.trim().toLowerCase();

  const filteredTools = tools.filter(
    (tool) =>
      (domain === "all" || tool.domain === domain) &&
      `${tool.id} ${tool.description}`.toLowerCase().includes(normalizedSearch),
  );

  return (
    <GlassPanel>
      <div className="workspace-data-header">
        <div>
          <h2>Authorized connectors</h2>

          <p>
            Only connectors available to your current operator scope are listed.
          </p>
        </div>

        <Button disabled={query.loading} onClick={query.reload}>
          <RefreshCw size={14} />
          Refresh
        </Button>
      </div>

      <QueryStatus
        loading={query.loading}
        error={query.error}
        onRetry={query.reload}
      />

      {query.data && (
        <>
          <div className="workspace-metrics">
            <div>
              <span>Authorized tools</span>
              <strong>{query.data.returnedCount}</strong>
            </div>

            <div>
              <span>Read operations</span>

              <strong>
                {tools.filter((tool) => tool.risk === "read").length}
              </strong>
            </div>

            <div>
              <span>Mutations</span>

              <strong>
                {tools.filter((tool) => tool.risk === "mutation").length}
              </strong>
            </div>
          </div>

          <div className="registry-search">
            <Search size={17} />

            <input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search connectors..."
              aria-label="Search connectors"
            />
          </div>

          <div className="workspace-filters">
            {domains.map((item) => (
              <button
                key={item}
                type="button"
                className={`workspace-filter ${
                  domain === item ? "workspace-filter-active" : ""
                }`}
                aria-pressed={domain === item}
                onClick={() => setDomain(item)}
              >
                {item === "all" ? "All tools" : item}
              </button>
            ))}
          </div>

          {filteredTools.length === 0 ? (
            <EmptyState
              icon={Layers3}
              title="No matching connectors"
              description="Try another search or domain filter."
            />
          ) : (
            <div className="registry-grid">
              {filteredTools.map((tool) => (
                <motion.article
                  key={tool.id}
                  className="workspace-data-card"
                  initial={{ opacity: 0, y: 5 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.2 }}
                >
                  <div className="workspace-data-row">
                    <code className="connector-name">{tool.id}</code>

                    <span className={`risk-label risk-${tool.risk}`}>
                      {tool.risk}
                    </span>
                  </div>

                  <p>{tool.description}</p>

                  <span className="muted-label">
                    Authorized · {tool.domain}
                  </span>

                  <details className="workspace-details">
                    <summary>Argument schema</summary>

                    <pre tabIndex={0} aria-label={`${tool.id} argument schema`}>
                      {JSON.stringify(tool.argumentSchema, null, 2)}
                    </pre>
                  </details>

                  <details className="workspace-details">
                    <summary>Result schema</summary>

                    <pre tabIndex={0} aria-label={`${tool.id} result schema`}>
                      {JSON.stringify(tool.resultSchema, null, 2)}
                    </pre>
                  </details>
                </motion.article>
              ))}
            </div>
          )}

          <p className="workspace-data-note">
            Connector availability does not bypass runtime governance. Mutations
            remain subject to policy evaluation and human approval.
          </p>
        </>
      )}
    </GlassPanel>
  );
}
