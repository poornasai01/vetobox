import { LoaderCircle, RefreshCw } from "lucide-react";

import type { ApiError } from "../../api/client";

import { Button } from "../ui/Button";

interface QueryStatusProps {
  loading: boolean;
  error: ApiError | null;
  onRetry: () => void;
}

export function QueryStatus({ loading, error, onRetry }: QueryStatusProps) {
  if (loading) {
    return (
      <div className="workspace-query-status" role="status">
        <LoaderCircle size={20} className="loading-icon" />

        <span>Retrieving server data…</span>
      </div>
    );
  }

  if (error) {
    return (
      <div className="workspace-query-status" role="alert">
        <strong>{error.code}</strong>

        <p>{error.message}</p>

        <Button onClick={onRetry}>
          <RefreshCw size={14} />
          Retry
        </Button>
      </div>
    );
  }

  return null;
}
