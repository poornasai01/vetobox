import { useRef, useState } from "react";

import { ApiError } from "../api/client";

import type { ApprovalDecision, ExecutionRun } from "../api/contracts";

import { canDecideApproval } from "../playground/approval";

import { isAmbiguousFailure, isSameApproval } from "../playground/reliability";

import {
  getScenario,
  matchesObjective,
  scenarios,
} from "../playground/scenarios";

import type { useWorkspace } from "./useWorkspace";

type Workspace = ReturnType<typeof useWorkspace>;

type Operation =
  "submit" | "cancel" | "refresh" | "approve" | "veto" | "recover";

interface RecoveryState {
  generation: number;
  runs: ExecutionRun[];
  inspected: boolean;
}

function normalizeError(error: unknown): ApiError {
  return error instanceof ApiError
    ? error
    : new ApiError(
        0,
        "UNEXPECTED_ERROR",
        "The operation could not be completed.",
      );
}

export function usePlayground(workspace: Workspace, synchronized: boolean) {
  const { state, scope, api, dispatch } = workspace;

  const [scenarioId, setScenarioId] = useState<string>(scenarios[0].id);

  const [objective, setObjective] = useState<string>(scenarios[0].objective);

  const [operation, setOperation] = useState<Operation | null>(null);

  const [recovery, setRecovery] = useState<RecoveryState | null>(null);

  const operationRef = useRef(false);

  const scenario = getScenario(scenarioId);
  const run = state.run;

  const busy = operation !== null;
  const activeRun = Boolean(run && !run.terminal);

  const currentRecovery =
    recovery?.generation === state.generation ? recovery : null;

  const recoveryRequired = currentRecovery !== null;

  const objectiveMatches = Boolean(
    scenario && matchesObjective(scenario, objective),
  );

  const canRun = Boolean(
    scope && !busy && !activeRun && !recoveryRequired && objectiveMatches,
  );

  const canCancel = Boolean(
    scope && !busy && synchronized && run?.status === "AWAITING_APPROVAL",
  );

  function selectScenario(id: string): void {
    if (operationRef.current || activeRun) {
      return;
    }

    const next = getScenario(id);

    if (next) {
      setScenarioId(next.id);
      setObjective(next.objective);
    }
  }

  function restoreObjective(): void {
    if (scenario && !operationRef.current && !activeRun) {
      setObjective(scenario.objective);
    }
  }

  async function runAgent(): Promise<void> {
    if (!canRun || !scope || !scenario || operationRef.current) {
      return;
    }

    operationRef.current = true;
    setOperation("submit");

    dispatch({
      type: "RUN_CLEARED",
      scope,
    });

    try {
      const result = await api.submitRun(scenario.code);

      dispatch({
        type: "RUN_RECEIVED",
        scope,
        run: result,
        code: scenario.code,
      });
    } catch (error) {
      const failure = normalizeError(error);

      if (isAmbiguousFailure(failure.status)) {
        setRecovery({
          generation: scope.generation,
          runs: [],
          inspected: false,
        });
      }

      dispatch({
        type: "RUN_ERROR",
        scope,
        error: failure,
      });
    } finally {
      operationRef.current = false;
      setOperation(null);
    }
  }

  async function reconcileFailure(
    original: ExecutionRun,
    error: unknown,
  ): Promise<void> {
    if (!scope) {
      return;
    }

    const failure = normalizeError(error);

    try {
      const latest = await api.getRun(original.runId);

      dispatch({
        type: "RUN_REFRESHED",
        scope,
        run: latest,
      });

      if (
        isSameApproval(original, latest) ||
        (!latest.terminal && !latest.pendingApproval)
      ) {
        dispatch({
          type: "RUN_ERROR",
          scope,
          error: failure,
        });
      }

      // If a terminal outcome or a different approval is
      // returned, the new server state is authoritative.
    } catch {
      dispatch({
        type: "RUN_ERROR",
        scope,
        error: failure,
      });
    }
  }

  async function cancelRun(): Promise<void> {
    if (!canCancel || !scope || !run || operationRef.current) {
      return;
    }

    operationRef.current = true;
    setOperation("cancel");

    try {
      const result = await api.cancelRun(run.runId);

      dispatch({
        type: "RUN_REFRESHED",
        scope,
        run: result,
      });
    } catch (error) {
      await reconcileFailure(run, error);
    } finally {
      operationRef.current = false;
      setOperation(null);
    }
  }

  async function decideApproval(
    approvalId: string,
    decision: ApprovalDecision,
  ): Promise<void> {
    if (
      !scope ||
      !run ||
      !synchronized ||
      operationRef.current ||
      busy ||
      !canDecideApproval(run, approvalId, Date.now())
    ) {
      return;
    }

    if (decision !== "APPROVE" && decision !== "VETO") {
      return;
    }

    operationRef.current = true;
    setOperation(decision === "APPROVE" ? "approve" : "veto");

    try {
      const result = await api.decideApproval(run.runId, approvalId, decision);

      dispatch({
        type: "RUN_REFRESHED",
        scope,
        run: result,
      });
    } catch (error) {
      await reconcileFailure(run, error);
    } finally {
      operationRef.current = false;
      setOperation(null);
    }
  }

  async function refreshRun(): Promise<void> {
    if (!scope || !run || operationRef.current) {
      return;
    }

    operationRef.current = true;
    setOperation("refresh");

    try {
      const result = await api.getRun(run.runId);

      dispatch({
        type: "RUN_REFRESHED",
        scope,
        run: result,
      });
    } catch (error) {
      dispatch({
        type: "RUN_ERROR",
        scope,
        error: normalizeError(error),
      });
    } finally {
      operationRef.current = false;
      setOperation(null);
    }
  }

  async function inspectRecentRuns(): Promise<void> {
    if (!scope || !recoveryRequired || operationRef.current) {
      return;
    }

    operationRef.current = true;
    setOperation("recover");

    try {
      const history = await api.listRuns(100);

      setRecovery({
        generation: scope.generation,
        runs: history.runs,
        inspected: true,
      });
    } catch (error) {
      dispatch({
        type: "RUN_ERROR",
        scope,
        error: normalizeError(error),
      });
    } finally {
      operationRef.current = false;
      setOperation(null);
    }
  }

  async function recoverRun(runId: string): Promise<void> {
    if (
      !scope ||
      !currentRecovery?.inspected ||
      !currentRecovery.runs.some((item) => item.runId === runId) ||
      operationRef.current
    ) {
      return;
    }

    operationRef.current = true;
    setOperation("recover");

    try {
      const latest = await api.getRun(runId);

      dispatch({
        type: "RUN_RECEIVED",
        scope,
        run: latest,
      });

      setRecovery(null);
    } catch (error) {
      dispatch({
        type: "RUN_ERROR",
        scope,
        error: normalizeError(error),
      });
    } finally {
      operationRef.current = false;
      setOperation(null);
    }
  }

  function acknowledgeRecovery(): void {
    if (
      !scope ||
      !currentRecovery?.inspected ||
      currentRecovery.runs.some((item) => !item.terminal) ||
      operationRef.current
    ) {
      return;
    }

    setRecovery(null);

    dispatch({
      type: "RUN_ERROR_CLEARED",
      scope,
    });
  }

  return {
    scenarioId,
    scenario,
    objective,
    setObjective,
    selectScenario,
    restoreObjective,
    objectiveMatches,

    operation,
    busy,
    activeRun,
    canRun,
    canCancel,

    recoveryRequired,
    recoveryRuns: currentRecovery?.runs ?? [],
    recoveryInspected: currentRecovery?.inspected ?? false,

    runAgent,
    cancelRun,
    decideApproval,
    refreshRun,
    inspectRecentRuns,
    recoverRun,
    acknowledgeRecovery,
  };
}
