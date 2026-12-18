import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { AGENT_VOTE_VALUES, WORKFLOW_ON_FAIL_ACTIONS, WORKFLOW_STEP_OUTCOMES } from "../event-schema";
import { readEvents } from "../events";
import { isMapSectionId } from "../map/map-section";
import { readMapSections } from "../map/map-store";
import { textResult } from "../mcp-rendering";
import { isNoteId, validateAnchor } from "../note";
import { singleLineProblem } from "../response-text";
import { countStagedNotes } from "../staging";
import type { StagingDeps } from "../staging";
import type { AgentVote, Vote } from "./converge";
import type { StepDefinition } from "./failure-policy";
import { phaseDocumentsFromSpec } from "./from-spec";
import { HARVEST_BODY_LIMIT_RULE } from "./harvest-artifacts";
import type { PhaseArtifact } from "./harvest-artifacts";
import { readMigratedSpec } from "./migrated-spec";
import { applyMigration, planMigration, specSlug } from "./migration";
import type { MigrationPlan, MigrationReport } from "./migration";
import {
  renderHoldersRefusal,
  renderKeptFolder,
  renderMigrated,
  renderMigrationManifest,
  renderPathList,
  renderPhaseGraph,
  renderRefusalForecast,
  renderReplacement,
  renderRunCommand,
  renderSpecHolders,
  writtenAbsolutePaths,
} from "./migration-rendering";
import { parsePhaseDocument } from "./phase-document";
import type { PhaseDocument } from "./phase-document";
import { buildPhaseGraph } from "./phase-graph";
import { initialRun } from "./reducer";
import type { RunDefinition, StepResult } from "./reducer";
import { resolveBaseCommit } from "./run-base-commit";
import { resolveCurrentBranch } from "./run-branch";
import {
  describePending,
  joinSections,
  renderCurrentDirective,
  renderExistingRunNotice,
  renderNoActiveRun,
  renderReissueNotice,
  renderRunHeader,
  renderRunStarted,
  surveySections,
} from "./run-directives";
import { abandonedRunIds, isFinalStep, pendingDirectiveOf, restoreRuns } from "./run-events";
import type { ReadableRun, RunRetrievalConfig } from "./run-events";
import { applyGatedFinalStep, applyHarvest, echoMatches, recordStep, runEngineSteps } from "./run-executor";
import { runAbandonedPayload, runStartedPayload } from "./run-payloads";
import type { RunBaseCommit, RunSpecOrigin, UsedNoteRef } from "./run-payloads";
import { USED_NOTES_WITHOUT_HARVEST } from "./used-notes";
import { inspectRuns, surveyRuns } from "./run-survey";
import { findReplacementHolders } from "./spec-holders";
import type { SpecHolders } from "./spec-holders";
import { renderSurveyLine, renderSurveyMap, renderSurveyOffBranch } from "./run-survey-rendering";

export class WorkflowToolError extends Error {}

export const WORKFLOW_START_DESCRIPTION =
  "Start a workflow run anchored to the CURRENT git branch. Pass exactly one phase source: " +
  "spec_slug names a spec workflow_migrate already wrote into this project's corpus, and the engine " +
  "reads its phase files and its archived Knowledge itself; phases are phase-document markdown texts " +
  "(the run then records no spec). steps define the retry/failure policy applied inside every phase; " +
  "run state lives only in the append-only event log, which also records the spec and the project " +
  "HEAD the run started from. If this branch already has an unfinished run, its run_id is returned " +
  "and the submitted definition is IGNORED (nothing is read). Call workflow_step for the first " +
  "directive.";
export const WORKFLOW_STEP_DESCRIPTION =
  "Advance or inspect the current branch's workflow run. The reducer decides ALL sequencing; the " +
  "caller never chooses the next step - it only executes the pending directive and submits the " +
  "result, looping until the run is terminal. " +
  "Calling with no arguments is ALWAYS a safe sync that re-issues the pending directive. A " +
  "step_result submission must ECHO the pending directive's phase_id, step_id and attempt; a " +
  "mismatched echo changes nothing and re-issues the directive. Done-when gates run only when the " +
  "phase's FINAL step succeeds - send agent_votes (one array per agent-judged criterion; a vote is " +
  '"pass"|"fail" or { vote, remarks }, and remarks of fail votes are replayed into the retry directive) ' +
  "with that submission; a failure never runs gates. A gate run whose every red criterion timed out is " +
  "INCONCLUSIVE: the attempt is not consumed and the same directive returns with the same attempt, so " +
  "resubmit success once the environment is quiet (at most 2 such re-runs per attempt). " +
  "When a harvest directive is pending, submit " +
  `harvest_artifacts (an empty array is allowed) to close the phase; ${HARVEST_BODY_LIMIT_RULE}. ` +
  "That same call MAY carry " +
  "used_notes: the notes from THIS phase's recall bundle you actually leaned on, each with " +
  "evidence naming where it influenced the work (following its contract, avoiding a gotcha it " +
  "named, quoting its decision). Sharing a topic is NOT use. An empty array is a legitimate, " +
  "honest answer; a note that was not in the bundle, or evidence you cannot state, refuses the " +
  "whole call.";
export const WORKFLOW_ABANDON_DESCRIPTION =
  "Abandon an unfinished workflow run by run_id: a terminal human refusal, distinct from failure. " +
  "The run leaves every survey listing and can NEVER be resumed; its branch is untouched and a new " +
  "run can be started there at any time. Abandoning an already-abandoned run is a no-op that " +
  "appends nothing; abandoning an unknown run or a run that already reached a terminal is an error.";
export const WORKFLOW_MIGRATE_DESCRIPTION =
  "Convert a spec's # Gameplan into workflow phase files under this project's corpus " +
  "(<corpusDir>/workflow/<spec-slug>/), so the phases of one task live together. DRY-RUN by default: " +
  "it classifies every phase of the spec as create, identical or replace, and every phase file of the " +
  "folder the spec no longer has as drop, and writes NOTHING; pass apply: true to perform the writes. " +
  "A replace or a drop replaces the folder WHOLE: the current folder moves to " +
  "<corpusDir>/workflow-replaced/<spec-slug>/<UTC stamp>/ and nothing is deleted. An unfinished run " +
  "that holds the spec - started from its slug, or from phase texts one of which is a phase of the " +
  "folder - refuses the replacement until it is finished or abandoned; a migration of only create and " +
  "identical writes in place and is never refused. A byte-identical target is skipped, so " +
  "re-migrating an unchanged spec is idempotent. Both responses carry the phase graph (id, deps, " +
  "done-when kinds); apply also carries the written paths, the kept folder and the /mneme:dev command " +
  "that runs them.";
export const WORKFLOW_SURVEY_DESCRIPTION =
  "Orient on the CURRENT git branch's workflow state WITHOUT side effects: it reads everything " +
  "(the event log, git) and writes NOTHING — no event, no file, no stale marks. The answer is the " +
  "branch's unfinished run with its pending directive and last activity, the staged-note count, " +
  "paused runs on other branches, orphan candidates whose branch is gone (they are only REPORTED " +
  "here; the next workflow_start/workflow_step marks them), log anomalies, and the branch's last " +
  "terminal run. A detached HEAD or a git error returns an informational text, never an error. " +
  "Pass brief: true for a ONE-LINE summary instead of the map (for a session-start hook). This " +
  "tool never starts, advances, or submits anything.";

// The two refusals of a start that names its phases zero or two ways, quoted by the run-spec handoff.
export const START_BOTH_SOURCES_TEXT = "pass phases or spec_slug, not both";
export const START_NO_SOURCE_TEXT = "pass phases or spec_slug: neither was given";

export const WORKFLOW_START_INPUT = {
  phases: z.array(z.string()).min(1).optional(),
  spec_slug: z.string().optional(),
  steps: z
    .array(
      z.object({
        id: z.string(),
        max_attempts: z.number().int().positive(),
        on_fail: z.object({ action: z.enum(WORKFLOW_ON_FAIL_ACTIONS), to: z.string().optional() }),
      }),
    )
    .min(1),
  max_iterations: z.number().int().positive(),
  recall_budget: z.number().int().positive().optional(),
  recall_anchors: z.record(z.string(), z.array(z.string())).optional(),
  recall_domains: z.record(z.string(), z.array(z.string())).optional(),
};

export const WORKFLOW_MIGRATE_INPUT = {
  spec_path: z.string(),
  apply: z.boolean().optional(),
};

export const WORKFLOW_ABANDON_INPUT = {
  run_id: z.string(),
  reason: z.string(),
};

export const WORKFLOW_SURVEY_INPUT = {
  brief: z.boolean().optional(),
};

export interface WorkflowSurveyArgs {
  brief?: boolean;
}

// The tool boundary accepts BOTH vote shapes: the bare "pass"|"fail" enum (every pre-remarks caller
// stays valid) and the enriched { vote, remarks? } object. Normalization to the canonical AgentVote
// happens once, here, so the engine below this boundary knows exactly one shape.
const submittedAgentVote = z.union([
  z.enum(AGENT_VOTE_VALUES),
  z.object({ vote: z.enum(AGENT_VOTE_VALUES), remarks: z.string().optional() }),
]);

const harvestArtifact = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("fixed_test"), test: z.string(), failure: z.string(), fix: z.string(), anchors: z.array(z.string()) }),
  z.object({ kind: z.literal("resolved_error"), error: z.string(), resolution: z.string(), anchors: z.array(z.string()) }),
  z.object({ kind: z.literal("decision"), decision: z.string(), rationale: z.string(), anchors: z.array(z.string()) }),
]);

// The usage declaration's SHAPE is enforced here, at the SDK boundary (the MENU_INPUT precedent): a
// refused call never reaches dispatch, so a malformed declaration leaves the log completely empty —
// not even a tool_error — and cannot pollute the metric's populations. The evidence string is the
// anti-flattery mechanism, so a blank one is a shape error: a use you cannot place is not a use.
const submittedUsedNote = z.object({
  id: z.string().refine(isNoteId, { message: "id is not a note id" }),
  evidence: z
    .string()
    .refine((text) => text.trim().length > 0, { message: "evidence must name where the note influenced the work" })
    .transform((text) => text.trim()),
});

export const WORKFLOW_STEP_INPUT = {
  run_id: z.string().optional(),
  step_result: z
    .object({
      phase_id: z.string(),
      step_id: z.string(),
      attempt: z.number().int().positive(),
      outcome: z.enum(WORKFLOW_STEP_OUTCOMES),
    })
    .optional(),
  agent_votes: z.array(z.array(submittedAgentVote).min(1)).optional(),
  harvest_artifacts: z.array(harvestArtifact).optional(),
  used_notes: z.array(submittedUsedNote).optional(),
};

export interface WorkflowStartArgs {
  phases?: string[];
  spec_slug?: string;
  steps: Array<{
    id: string;
    max_attempts: number;
    on_fail: { action: (typeof WORKFLOW_ON_FAIL_ACTIONS)[number]; to?: string };
  }>;
  max_iterations: number;
  recall_budget?: number;
  recall_anchors?: Record<string, string[]>;
  recall_domains?: Record<string, string[]>;
}

export interface SubmittedStepResult {
  phase_id: string;
  step_id: string;
  attempt: number;
  outcome: (typeof WORKFLOW_STEP_OUTCOMES)[number];
}

export type SubmittedAgentVote = Vote | { vote: Vote; remarks?: string };

export interface WorkflowStepArgs {
  run_id?: string;
  step_result?: SubmittedStepResult;
  agent_votes?: SubmittedAgentVote[][];
  harvest_artifacts?: PhaseArtifact[];
  used_notes?: UsedNoteRef[];
}

export interface WorkflowMigrateArgs {
  spec_path: string;
  apply?: boolean;
}

export interface WorkflowAbandonArgs {
  run_id: string;
  reason: string;
}

// Abandonment targets a run WHEREVER its branch lives: the current checkout is irrelevant, so the
// tool never touches git — the event names the branch the run itself was anchored to. Idempotency
// mirrors the submission gates: a repeated abandon changes nothing and appends nothing.
export function workflowAbandonTool(deps: StagingDeps, args: WorkflowAbandonArgs): CallToolResult {
  requireCleanSingleLine(args.reason, "abandon reason");
  const events = readEvents(deps.corpus.eventsDir);
  if (abandonedRunIds(events).has(args.run_id)) {
    return textResult(`Run ${args.run_id} is already abandoned; nothing was appended.`);
  }
  const target = restoreRuns(events).find((run) => run.runId === args.run_id);
  if (target === undefined) {
    throw new WorkflowToolError(`no workflow run "${args.run_id}" exists in the event log`);
  }
  if (target.kind === "unreadable") {
    throw new WorkflowToolError(
      `run ${args.run_id} is unreadable (${target.problem}); an unreadable run cannot be abandoned`,
    );
  }
  if (target.run.status !== "running") {
    throw new WorkflowToolError(
      `run ${args.run_id} already reached a terminal (${target.run.status}); only unfinished runs can be abandoned`,
    );
  }
  deps.eventWriter.append({
    ...runAbandonedPayload(target.runId, target.branch, args.reason),
    type: "workflow_run_abandoned",
  });
  return textResult(
    [
      `Run ${target.runId} [branch "${target.branch}"] is abandoned: ${args.reason}`,
      "Abandoned is terminal — the run leaves the survey and can never be resumed. " +
        "Start a new run with workflow_start when the work still matters.",
    ].join("\n"),
  );
}

// The read-only twin of the run-driving tools' survey: inspectRuns instead of surveyRuns, so proven
// orphans are reported as candidates rather than marked. Off a branch the answer is informational —
// a throw here would be logged as tool_error by dispatch, which would make the tool a writer.
export async function workflowSurveyTool(deps: StagingDeps, args: WorkflowSurveyArgs): Promise<CallToolResult> {
  const resolution = await resolveCurrentBranch(deps.projectRoot);
  if (resolution.kind !== "branch") {
    return textResult(renderSurveyOffBranch(resolution.kind));
  }
  const survey = await inspectRuns(deps, resolution.name);
  const stagedNoteCount = countStagedNotes(deps.corpus);
  return textResult(
    args.brief === true ? renderSurveyLine(survey, stagedNoteCount) : renderSurveyMap(survey, stagedNoteCount),
  );
}

// A thin entry over the phase-file persistence library: read the spec, generate its phase documents,
// plan the writes into this project's corpus, and either render the plan (dry-run, the safe default)
// or apply it. A replacement is refused while an unfinished run holds the spec; all classification,
// atomicity and archive policy stay in migration.ts.
export async function workflowMigrateTool(deps: StagingDeps, args: WorkflowMigrateArgs): Promise<CallToolResult> {
  const specPath = resolve(deps.projectRoot, args.spec_path);
  const documents = phaseDocumentsFromSpec(readSpec(specPath));
  const plan = planMigration(documents, deps.corpus.corpusDir, specSlug(specPath), deps.clock());
  const holders = await findReplacementHolders(deps, plan);
  if (args.apply !== true) {
    return textResult(renderMigrationDryRun(plan, documents, holders));
  }
  if (holders.holding.length > 0) {
    throw new WorkflowToolError(renderHoldersRefusal(plan, holders));
  }
  const report = await applyMigration(plan, { specPath, corpus: deps.corpus });
  return textResult(renderMigrationApplied(plan, report, documents, holders));
}

function readSpec(specPath: string): string {
  try {
    return readFileSync(specPath, "utf8");
  } catch {
    throw new WorkflowToolError(`cannot read the spec at ${specPath}`);
  }
}

function renderMigrationDryRun(plan: MigrationPlan, documents: PhaseDocument[], holders: SpecHolders): string {
  const closing =
    holders.holding.length > 0
      ? renderRefusalForecast(holders)
      : "Nothing was written. Call workflow_migrate again with apply: true to write these files.";
  return joinSections([
    renderMigrationManifest(plan),
    renderReplacement(plan),
    renderSpecHolders(holders),
    renderPathList("Full paths (dry-run):", plan.writes.map((write) => write.absolutePath)),
    renderPhaseGraph(documents),
    closing,
  ]);
}

function renderMigrationApplied(
  plan: MigrationPlan,
  report: MigrationReport,
  documents: PhaseDocument[],
  holders: SpecHolders,
): string {
  const written = writtenAbsolutePaths(plan, report);
  return joinSections([
    renderMigrated(plan, report),
    renderKeptFolder(report),
    renderSpecHolders(holders),
    written.length > 0 ? renderPathList("Written:", written) : "",
    renderPhaseGraph(documents),
    renderRunCommand(plan),
  ]);
}

export async function workflowStartTool(deps: StagingDeps, args: WorkflowStartArgs): Promise<CallToolResult> {
  const sourceArgument = phaseSourceOf(args);
  const resolution = await resolveCurrentBranch(deps.projectRoot);
  if (resolution.kind === "git-error") {
    throw new WorkflowToolError("cannot start a workflow run: git failed to resolve the current branch");
  }
  if (resolution.kind === "detached") {
    throw new WorkflowToolError("cannot start a workflow run on a detached HEAD: runs anchor to a branch");
  }
  const survey = await surveyRuns(deps, resolution.name);
  if (survey.activeRun !== null) {
    return textResult(joinSections([renderExistingRunNotice(survey.activeRun.runId), ...surveySections(survey)]));
  }
  const source = readPhaseSource(deps, sourceArgument);
  const baseCommit = await resolveRunBaseCommit(deps.projectRoot);
  const definition = buildDefinition(source.documents, args);
  const retrieval: RunRetrievalConfig = {
    recallBudget: args.recall_budget ?? deps.config.recall.budget,
    recallAnchors: args.recall_anchors ?? {},
    recallDomains: args.recall_domains ?? {},
  };
  requireValidRecallAnchors(definition, retrieval.recallAnchors);
  requireValidRecallDomains(deps, definition, retrieval.recallDomains);
  initialRun(definition); // re-validates the step policy before anything is persisted
  const runId = deps.idFactory();
  deps.eventWriter.append({
    ...runStartedPayload(runId, resolution.name, definition, retrieval, { spec: source.origin, baseCommit }),
    type: "workflow_run_started",
  });
  return textResult(joinSections([renderRunStarted(runId, resolution.name), ...surveySections(survey)]));
}

export async function workflowStepTool(deps: StagingDeps, args: WorkflowStepArgs): Promise<CallToolResult> {
  validateStepArguments(args);
  const submitting = args.step_result !== undefined || args.harvest_artifacts !== undefined;
  const resolution = await resolveCurrentBranch(deps.projectRoot);
  if (resolution.kind !== "branch") {
    return respondOffBranch(resolution.kind, submitting);
  }
  const survey = await surveyRuns(deps, resolution.name);
  if (survey.activeRun === null) {
    if (submitting) {
      throw new WorkflowToolError(`no unfinished workflow run on branch "${resolution.name}" accepts a submission`);
    }
    return textResult(renderNoActiveRun(survey));
  }
  const active = survey.activeRun;
  requireMatchingRunId(args, active, submitting);
  const sections: string[] = [];
  // Lazy recall: pending recalls are compiled ONLY here, at the START of a call, so a phase's bundle
  // is built when the phase BEGINS — after any human accept made at the preceding boundary — never
  // eagerly when the previous phase closed. This drains a recall left pending by start, resume, or a
  // prior phase boundary.
  sections.push(...(await runEngineSteps(deps, active)));
  if (args.step_result !== undefined) {
    sections.push(...(await applyIncomingStepResult(deps, active, args.step_result, args.agent_votes)));
  } else if (args.harvest_artifacts !== undefined) {
    sections.push(...(await applyIncomingHarvest(deps, active, args.harvest_artifacts, args.used_notes)));
  }
  // A harvest that opens the next phase leaves its recall PENDING here, NOT executed: renderCurrentDirective
  // renders that pending recall as a phase boundary, so the caller loops with another workflow_step to
  // begin the next phase — the call break where a human can accept staged notes into the next bundle.
  return textResult(
    joinSections([
      renderRunHeader(active),
      ...sections,
      renderCurrentDirective(active, countStagedNotes(deps.corpus)),
      ...surveySections(survey),
    ]),
  );
}

// Echo idempotency: a submission that does not exactly restate the pending execute_step directive
// (phase, step, attempt) changes nothing and re-issues the directive; only a matching final-step
// success reaches the gates.
async function applyIncomingStepResult(
  deps: StagingDeps,
  active: ReadableRun,
  submitted: SubmittedStepResult,
  agentVotes: SubmittedAgentVote[][] | undefined,
): Promise<string[]> {
  const pending = pendingDirectiveOf(active);
  if (pending.kind !== "execute_step" || !echoMatches(pending, submitted)) {
    return [renderReissueNotice(describePending(pending))];
  }
  if (submitted.outcome === "success" && isFinalStep(active.definition, active.run)) {
    return applyGatedFinalStep(deps, active, pending, normalizeAgentVotes(agentVotes ?? []));
  }
  if (agentVotes !== undefined) {
    throw new WorkflowToolError("agent_votes are only accepted with a success submission of the phase's final step");
  }
  const result: StepResult = {
    kind: "execute_step",
    phaseId: pending.phaseId,
    stepId: pending.stepId,
    outcome: submitted.outcome,
  };
  recordStep(deps, active, {
    result,
    attempt: pending.attempt,
    gates: null,
    harvestedCount: null,
    dedupRejected: null,
    bundleNotes: null,
    usedNotes: null,
    gap: null,
    stagedNotes: null,
  });
  return [`Applied ${submitted.outcome} for ${pending.phaseId}/${pending.stepId} (attempt ${pending.attempt}); gates were not run.`];
}

// The single validation point for remarks, at the boundary where both submitted shapes converge:
// what the one-line-per-remark directive frame cannot carry (line breaks, the invisible-character
// class every sibling channel already refuses) and what carries no information (blank text) is
// rejected HERE, never silently dropped downstream.
function normalizeAgentVotes(votes: SubmittedAgentVote[][]): AgentVote[][] {
  return votes.map((voteArray) =>
    voteArray.map((submitted) => {
      if (typeof submitted === "string") {
        return { vote: submitted };
      }
      if (submitted.remarks !== undefined) {
        requireCleanSingleLine(submitted.remarks, "vote remarks");
      }
      return submitted;
    }),
  );
}

// The one-line contract shared by every free-text field that travels into directive frames and log
// events: blank text carries no information, and line breaks or invisible characters would break
// the one-line-per-entry render downstream.
function requireCleanSingleLine(text: string, subject: string): void {
  const problem = singleLineProblem(subject, text);
  if (problem !== null) {
    throw new WorkflowToolError(problem);
  }
}

// Harvest idempotency mirrors the step-result echo gate: a harvest submission arriving while no
// harvest directive is pending changes nothing and re-issues the current directive.
async function applyIncomingHarvest(
  deps: StagingDeps,
  active: ReadableRun,
  artifacts: PhaseArtifact[],
  usedNotes: UsedNoteRef[] | undefined,
): Promise<string[]> {
  const pending = pendingDirectiveOf(active);
  if (pending.kind !== "harvest") {
    return [renderReissueNotice(describePending(pending))];
  }
  return applyHarvest(deps, active, pending, artifacts, usedNotes);
}

function validateStepArguments(args: WorkflowStepArgs): void {
  if (args.step_result !== undefined && args.harvest_artifacts !== undefined) {
    throw new WorkflowToolError("step_result and harvest_artifacts are mutually exclusive");
  }
  if (args.agent_votes !== undefined && args.step_result === undefined) {
    throw new WorkflowToolError("agent_votes are only valid alongside step_result");
  }
  if (args.used_notes !== undefined && args.harvest_artifacts === undefined) {
    throw new WorkflowToolError(USED_NOTES_WITHOUT_HARVEST);
  }
  const submitting = args.step_result !== undefined || args.harvest_artifacts !== undefined;
  if (submitting && args.run_id === undefined) {
    throw new WorkflowToolError("a submission requires run_id");
  }
}

// Off a branch there is no run scope: a sync stays purely informational and touches NOTHING (no
// orphan marking, no log write), while a submission fails fast.
function respondOffBranch(kind: "detached" | "git-error", submitting: boolean): CallToolResult {
  if (kind === "detached") {
    if (submitting) {
      throw new WorkflowToolError("cannot submit on a detached HEAD: workflow runs are branch-scoped");
    }
    return textResult(
      "HEAD is detached: workflow runs are branch-scoped, so there is nothing to sync. " +
        "No run state was read or changed. Check out a branch and call workflow_step again.",
    );
  }
  if (submitting) {
    throw new WorkflowToolError("cannot submit: git failed to resolve the current branch");
  }
  return textResult(
    "git failed to resolve the current branch; no run state was read or changed. " +
      "Fix the repository and call workflow_step again.",
  );
}

function requireMatchingRunId(args: WorkflowStepArgs, active: ReadableRun, submitting: boolean): void {
  if (!submitting) return;
  if (args.run_id !== active.runId) {
    throw new WorkflowToolError(
      `run_id "${String(args.run_id)}" does not name this branch's unfinished run ${active.runId}`,
    );
  }
}

type PhaseSourceArgument = { kind: "slug"; slug: string } | { kind: "texts"; texts: string[] };

// Checked before git, the log or the corpus is touched: a start names its phases exactly one way.
function phaseSourceOf(args: WorkflowStartArgs): PhaseSourceArgument {
  if (args.phases !== undefined && args.spec_slug !== undefined) {
    throw new WorkflowToolError(START_BOTH_SOURCES_TEXT);
  }
  if (args.spec_slug !== undefined) return { kind: "slug", slug: args.spec_slug };
  if (args.phases !== undefined) return { kind: "texts", texts: args.phases };
  throw new WorkflowToolError(START_NO_SOURCE_TEXT);
}

interface PhaseSource {
  documents: PhaseDocument[];
  origin: RunSpecOrigin;
}

// A slug is read through the engine's own corpus directory, whatever the corpus is named; texts are
// parsed as given and record no spec — the engine never infers a slug from them.
function readPhaseSource(deps: StagingDeps, argument: PhaseSourceArgument): PhaseSource {
  if (argument.kind === "slug") {
    const spec = readMigratedSpec(deps.corpus.corpusDir, argument.slug);
    return { documents: spec.documents, origin: { kind: "spec", slug: spec.slug, knowledge: spec.knowledge } };
  }
  return { documents: argument.texts.map(parsePhaseDocument), origin: { kind: "inline" } };
}

async function resolveRunBaseCommit(projectRoot: string): Promise<RunBaseCommit> {
  const resolution = await resolveBaseCommit(projectRoot);
  if (resolution.kind === "git-error") {
    throw new WorkflowToolError("cannot start a workflow run: git failed to resolve the project HEAD");
  }
  return resolution;
}

function buildDefinition(documents: PhaseDocument[], args: WorkflowStartArgs): RunDefinition {
  return {
    graph: buildPhaseGraph(documents),
    steps: args.steps.map(stepDefinitionFromArgs),
    maxIterations: args.max_iterations,
  };
}

function stepDefinitionFromArgs(step: WorkflowStartArgs["steps"][number]): StepDefinition {
  if (step.on_fail.action === "rewind") {
    if (step.on_fail.to === undefined) {
      throw new WorkflowToolError(`step "${step.id}": a rewind on_fail requires "to"`);
    }
    return { id: step.id, maxAttempts: step.max_attempts, onFail: { action: "rewind", to: step.on_fail.to } };
  }
  if (step.on_fail.to !== undefined) {
    throw new WorkflowToolError(`step "${step.id}": "to" is only valid with a rewind on_fail`);
  }
  return { id: step.id, maxAttempts: step.max_attempts, onFail: { action: step.on_fail.action } };
}

function requireValidRecallAnchors(definition: RunDefinition, recallAnchors: Record<string, string[]>): void {
  for (const [phaseId, anchors] of Object.entries(recallAnchors)) {
    if (!(phaseId in definition.graph.phases)) {
      throw new WorkflowToolError(`recall_anchors names unknown phase "${phaseId}"`);
    }
    for (const anchor of anchors) {
      requireValidRecallAnchor(phaseId, anchor);
    }
  }
}

// The response rule goes before validateAnchor, whose refusals echo the value: a refused anchor is
// never repeated raw in the error text.
function requireValidRecallAnchor(phaseId: string, anchor: string): void {
  const lineProblem = singleLineProblem("anchor", anchor);
  if (lineProblem !== null) {
    throw new WorkflowToolError(`recall_anchors for phase "${phaseId}": ${lineProblem}`);
  }
  try {
    validateAnchor(anchor);
  } catch (error) {
    const problem = error instanceof Error ? error.message : String(error);
    throw new WorkflowToolError(`recall_anchors for phase "${phaseId}": ${problem}`);
  }
}

// Domains are checked against map/ itself, not the index: the definition is persisted at start and
// the index may not exist yet. A domain deleted AFTER the start is caught when the phase's bundle is
// compiled (MemoryStepError), so a stale scope never silently widens to the whole corpus.
function requireValidRecallDomains(
  deps: StagingDeps,
  definition: RunDefinition,
  recallDomains: Record<string, string[]>,
): void {
  const entries = Object.entries(recallDomains);
  if (entries.length === 0) return;
  const knownDomainIds: ReadonlySet<string> = new Set(
    readMapSections(deps.corpus)
      .filter((section) => section.frontmatter.kind === "domain")
      .map((section) => section.frontmatter.id),
  );
  for (const [phaseId, domains] of entries) {
    if (!(phaseId in definition.graph.phases)) {
      throw new WorkflowToolError(`recall_domains names unknown phase "${phaseId}"`);
    }
    for (const domain of domains) {
      requireKnownDomain(phaseId, domain, knownDomainIds);
    }
  }
}

function requireKnownDomain(phaseId: string, domain: string, knownDomainIds: ReadonlySet<string>): void {
  if (!isMapSectionId(domain)) {
    throw new WorkflowToolError(
      `recall_domains for phase "${phaseId}": ${JSON.stringify(domain)} is not a map section slug`,
    );
  }
  if (!knownDomainIds.has(domain)) {
    throw new WorkflowToolError(`recall_domains for phase "${phaseId}": no map domain ${JSON.stringify(domain)}`);
  }
}
