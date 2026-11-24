import type { PhaseGraph, PhaseStatus } from "./phase-graph";
import type { StepDefinition, StepOutcome } from "./failure-policy";

// The plain JSON-serializable state and message types of the workflow reducer, restorable by folding
// StepResults through applyStepResult. Declarations live apart from reducer.ts solely for the
// 300-line file cap; reducer.ts re-exports them and remains the module callers import.

export interface RunDefinition {
  graph: PhaseGraph;
  steps: StepDefinition[];
  maxIterations: number;
}

export type RunStatus = "running" | "complete" | "failed" | "escalated";

// A run in one of these statuses takes no further step: the reducer refuses to apply one.
export type FinishedRunStatus = Exclude<RunStatus, "running">;

export interface RunEscalation {
  phaseId: string;
  stepId: string;
  reason: string;
}

export interface WorkflowRun {
  status: RunStatus;
  phaseStatuses: Record<string, PhaseStatus>;
  activePhaseId: string | null;
  stepIndex: number;
  stepAttempts: number[];
  iterationsUsed: number;
  failureReason: string | null;
  escalation: RunEscalation | null;
  // Consecutive inconclusive gate runs of the current attempt; any success or failure resets it.
  inconclusiveGateRuns: number;
}

export interface ExecuteStepDirective {
  kind: "execute_step";
  phaseId: string;
  stepId: string;
  agentRole: string;
  description: string;
  tasks: string[];
  attempt: number;
}

export interface RecallDirective {
  kind: "recall";
  phaseId: string;
}

export interface HarvestDirective {
  kind: "harvest";
  phaseId: string;
}

export type Directive =
  | ExecuteStepDirective
  | RecallDirective
  | HarvestDirective
  | { kind: "run_complete" }
  | { kind: "run_failed"; reason: string }
  | { kind: "escalate"; phaseId: string; stepId: string; reason: string };

export interface ExecuteStepResult {
  kind: "execute_step";
  phaseId: string;
  stepId: string;
  outcome: StepOutcome;
}

export interface RecallStepResult {
  kind: "recall";
  phaseId: string;
}

export interface HarvestStepResult {
  kind: "harvest";
  phaseId: string;
}

export type StepResult = ExecuteStepResult | RecallStepResult | HarvestStepResult;
