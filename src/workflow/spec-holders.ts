import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readEvents } from "../events";
import { WORKFLOW_PHASE_DIR, phaseFileNames } from "./migration";
import type { MigrationPlan } from "./migration";
import { PhaseDocumentValidationError, parsePhaseDocument, serializePhaseDocument } from "./phase-document";
import type { PhaseDocument } from "./phase-document";
import { branchExists } from "./run-branch";
import type { BranchExistence } from "./run-branch";
import { abandonedRunIds, restoreRuns, staleMarkedRunIds, unfinishedRunsOf } from "./run-events";
import type { ReadableRun } from "./run-events";
import type { RunInspectionDeps } from "./run-survey";

// Which unfinished runs hold a migrated spec, so migrate refuses to replace its phase folder under
// them. A run holds the spec when it was started from it by slug, or — its spec not recorded (phases
// passed as text, or a start before schema v25) — when one of its phases equals a phase of the
// current folder, which is what a run started from the folder's paths looks like. Only unfinished
// runs count: terminal, stale-marked and abandoned runs never hold. A matching run whose branch is
// proven missing is an orphan that holds nothing; one whose branch git cannot answer for holds,
// fail-closed. Reads the event log, git and the folder; writes nothing — not even a stale mark,
// which stays the survey's to write.

export type SpecHoldReason = { kind: "slug" } | { kind: "phase"; phaseId: string };

export interface MatchedRun {
  runId: string;
  branch: string;
  reason: SpecHoldReason;
  branchExistence: BranchExistence;
}

export interface SpecHolders {
  holding: MatchedRun[];
  orphaned: MatchedRun[];
}

export async function findSpecHolders(deps: RunInspectionDeps, slug: string): Promise<SpecHolders> {
  const events = readEvents(deps.corpus.eventsDir);
  const terminalMarkedIds = new Set([...staleMarkedRunIds(events), ...abandonedRunIds(events)]);
  const unfinished = unfinishedRunsOf(restoreRuns(events), terminalMarkedIds);
  const folderPhaseTexts = folderPhaseTextsOf(deps.corpus.corpusDir, slug);
  const holders: SpecHolders = { holding: [], orphaned: [] };
  for (const run of unfinished) {
    const reason = holdReasonOf(run, slug, folderPhaseTexts);
    if (reason === null) continue;
    const branchExistence = await branchExists(deps.projectRoot, run.branch);
    const matched: MatchedRun = { runId: run.runId, branch: run.branch, reason, branchExistence };
    (branchExistence === "missing" ? holders.orphaned : holders.holding).push(matched);
  }
  return holders;
}

// provenance is null for a start before schema v25: like a start from texts, its spec is not recorded.
// Only a replacement is refused under a holder: a plan of create and identical writes in place, and
// a running workflow keeps its own phases in its start event, so it is never asked about.
export async function findReplacementHolders(deps: RunInspectionDeps, plan: MigrationPlan): Promise<SpecHolders> {
  if (plan.replacement === null) return { holding: [], orphaned: [] };
  return findSpecHolders(deps, plan.specSlug);
}

function holdReasonOf(run: ReadableRun, slug: string, folderPhaseTexts: Set<string>): SpecHoldReason | null {
  if (run.provenance !== null && run.provenance.spec.kind === "spec") {
    return run.provenance.spec.slug === slug ? { kind: "slug" } : null;
  }
  const sharedPhase = Object.values(run.definition.graph.phases).find((phase) =>
    folderPhaseTexts.has(comparablePhaseText(phase)),
  );
  return sharedPhase === undefined ? null : { kind: "phase", phaseId: sharedPhase.id };
}

// A run's restored phases carry no Knowledge, and phase files written before the Knowledge left them
// carry a copy: both sides are compared without it.
function comparablePhaseText(phase: PhaseDocument): string {
  return serializePhaseDocument({ ...phase, knowledge: [] });
}

// A phase file that does not parse matches no run's phase: the runs' phases were parsed when they
// started, so it cannot be one of them.
function folderPhaseTextsOf(corpusDir: string, slug: string): Set<string> {
  const specDir = join(corpusDir, WORKFLOW_PHASE_DIR, slug);
  const texts = new Set<string>();
  for (const name of phaseFileNames(specDir)) {
    try {
      texts.add(comparablePhaseText(parsePhaseDocument(readFileSync(join(specDir, name), "utf8"))));
    } catch (error) {
      if (!(error instanceof PhaseDocumentValidationError)) throw error;
    }
  }
  return texts;
}
