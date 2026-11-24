import type { WORKFLOW_STALE_REASONS } from "../event-schema";
import type { StepDefinition } from "./failure-policy";
import type { GateReport } from "./gate-runner";
import type { PhaseDocument } from "./phase-document";
import type { FinishedRunStatus, RunDefinition, StepResult } from "./reducer";
import type { RunRetrievalConfig } from "./run-events";

// Producer-side serialization of workflow run events. Payloads NEVER carry a "type" key — the event
// envelope owns it — and every payload names its branch (runs are branch-scoped by ADR). The consumer
// fold lives in run-events.ts; both sides ship in the same change by the producer+consumer rule.

const STALE_REASON_BRANCH_NOT_FOUND: (typeof WORKFLOW_STALE_REASONS)[number] = "branch_not_found";

export interface DedupRejection {
  nearestId: string;
  similarity: number;
}

// One note as the phase's recall bundle carried it. The type rides along because the metric reads
// its denominator from THIS event — a reader that had to look the type up in the corpus would stop
// being a pure aggregation of the log.
export interface BundleNoteRef {
  id: string;
  type: string;
}

// One declared use: the note the agent leaned on, and the place it influenced. The evidence string
// is the anti-flattery mechanism — a declaration that cannot name a place is not a use.
export interface UsedNoteRef {
  id: string;
  evidence: string;
}

// One note a harvest actually staged (dedup noops never reach the queue, so they are not here). The
// run's own event names its notes, so a reader joins their curation by id instead of guessing which
// remember lines in the shared log belonged to this run.
export interface StagedNoteRef {
  id: string;
  type: string;
}

// bundleNotes, usedNotes and stagedNotes are three-valued on purpose: null means "this application
// says nothing about it" (a non-recall / non-harvest kind, or an uninstrumented caller), while an
// empty array is a positive statement — an empty bundle, "nothing was useful", or "nothing staged".
// gap is null for every application but a recall one.
export interface StepApplication {
  result: StepResult;
  attempt: number | null;
  gates: GateReport | null;
  harvestedCount: number | null;
  dedupRejected: DedupRejection[] | null;
  bundleNotes: BundleNoteRef[] | null;
  usedNotes: UsedNoteRef[] | null;
  gap: boolean | null;
  stagedNotes: StagedNoteRef[] | null;
}

// Where a run came from (schema v25). The spec is a migrated spec named by its slug, with the
// archive's Knowledge as the start read it (null when the archive was absent), or phases passed as
// text; the base commit is the project HEAD at start, or none in a repository without commits.
export type RunSpecOrigin = { kind: "spec"; slug: string; knowledge: string[] | null } | { kind: "inline" };
export type RunBaseCommit = { kind: "commit"; sha: string } | { kind: "no-commits" };

export interface RunProvenance {
  spec: RunSpecOrigin;
  baseCommit: RunBaseCommit;
}

export function runStartedPayload(
  runId: string,
  branch: string,
  definition: RunDefinition,
  retrieval: RunRetrievalConfig,
  provenance: RunProvenance,
): Record<string, unknown> {
  return {
    run_id: runId,
    branch,
    definition: definitionToPayload(definition, retrieval),
    spec: provenance.spec.kind === "spec" ? { slug: provenance.spec.slug, knowledge: provenance.spec.knowledge } : null,
    base_commit: provenance.baseCommit.kind === "commit" ? provenance.baseCommit.sha : null,
  };
}

export function stepAppliedPayload(
  runId: string,
  branch: string,
  application: StepApplication,
): Record<string, unknown> {
  const result = application.result;
  return {
    run_id: runId,
    branch,
    phase_id: result.phaseId,
    result_kind: result.kind,
    step_id: result.kind === "execute_step" ? result.stepId : null,
    outcome: result.kind === "execute_step" ? result.outcome : null,
    attempt: application.attempt,
    gates: application.gates === null ? null : gateReportPayload(application.gates),
    harvested_n: application.harvestedCount,
    dedup_rejected:
      application.dedupRejected === null
        ? null
        : application.dedupRejected.map((rejection) => ({
            nearest_id: rejection.nearestId,
            similarity: rejection.similarity,
          })),
    bundle_notes:
      application.bundleNotes === null
        ? null
        : application.bundleNotes.map((note) => ({ id: note.id, type: note.type })),
    used_notes:
      application.usedNotes === null
        ? null
        : application.usedNotes.map((note) => ({ id: note.id, evidence: note.evidence })),
    gap: application.gap,
    staged_notes:
      application.stagedNotes === null
        ? null
        : application.stagedNotes.map((note) => ({ id: note.id, type: note.type })),
  };
}

export function runMarkedStalePayload(runId: string, branch: string): Record<string, unknown> {
  return { run_id: runId, branch, reason: STALE_REASON_BRANCH_NOT_FOUND };
}

export function runAbandonedPayload(runId: string, branch: string, reason: string): Record<string, unknown> {
  return { run_id: runId, branch, reason };
}

export function runFinishedPayload(runId: string, branch: string, status: FinishedRunStatus): Record<string, unknown> {
  return { run_id: runId, branch, status };
}

function definitionToPayload(
  definition: RunDefinition,
  retrieval: RunRetrievalConfig,
): Record<string, unknown> {
  return {
    phases: Object.values(definition.graph.phases).map(phaseToPayload),
    steps: definition.steps.map(stepToPayload),
    max_iterations: definition.maxIterations,
    recall_budget: retrieval.recallBudget,
    recall_anchors: retrieval.recallAnchors,
    recall_domains: retrieval.recallDomains,
  };
}

function phaseToPayload(document: PhaseDocument): Record<string, unknown> {
  return {
    id: document.id,
    deps: document.deps,
    agent_role: document.agentRole,
    description: document.description,
    tasks: document.tasks,
    done_when: document.doneWhen.map((criterion) => ({
      kind: criterion.kind,
      description: criterion.description,
      command: criterion.kind === "executable" ? criterion.command : null,
      timeout_seconds: criterion.kind === "executable" ? criterion.timeoutSeconds : null,
    })),
  };
}

function stepToPayload(step: StepDefinition): Record<string, unknown> {
  return {
    id: step.id,
    max_attempts: step.maxAttempts,
    on_fail: { action: step.onFail.action, to: step.onFail.action === "rewind" ? step.onFail.to : null },
  };
}

function gateReportPayload(report: GateReport): Record<string, unknown> {
  return {
    passed: report.passed,
    executable_n: report.executableCount,
    agent_judged_n: report.agentJudgedCount,
    criteria: report.criterionResults.map((result) => ({
      kind: result.kind,
      description: result.description,
      passed: result.passed,
      reason: result.kind === "executable" ? result.reason : null,
      votes:
        result.kind === "agent-judged"
          ? result.votes.map((agentVote) => ({ vote: agentVote.vote, remarks: agentVote.remarks ?? null }))
          : null,
      duration_ms: result.kind === "executable" ? result.durationMs : null,
      timeout_seconds: result.kind === "executable" ? result.timeoutSeconds : null,
    })),
  };
}
