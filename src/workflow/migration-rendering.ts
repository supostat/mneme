import type { MigrationPlan, MigrationReport } from "./migration";
import type { PhaseDocument } from "./phase-document";
import type { MatchedRun, SpecHolders } from "./spec-holders";

// Renders the migration surfaces — the workflow_migrate MCP tool and scripts/migrate.ts — so both
// speak one manifest, one replacement line, one holder report, one launch line and one graph map.
// Kept apart from migration.ts, which stays a pure plan/apply library free of presentation (the
// run-directives.ts split, mirrored). Every string is plain ASCII by contract: these envelopes travel
// through stdio MCP responses where exotic separators (U+2028/U+2029/U+0085) break the frame.
// Sections carry no trailing newline, and a section with nothing to say is the empty string; the
// caller joins them.

export const HOLDING_RUNS_HEADER = "Unfinished runs holding this spec:";
export const ORPHANED_RUNS_HEADER = "Orphaned runs (branch gone, not holding):";
export const SLUG_HOLD_REASON = "started from it by slug";
export const UNANSWERED_BRANCH_TAIL = "(git could not tell whether the branch exists)";

export function renderMigrationManifest(plan: MigrationPlan): string {
  const lines = [`Phase-file plan -> ${plan.workflowDir}`];
  for (const write of plan.writes) {
    lines.push(`  ${write.action.padEnd(9)} ${write.relativePath} (${write.bytes} bytes)`);
  }
  for (const drop of plan.drops) {
    lines.push(`  ${"drop".padEnd(9)} ${drop.relativePath} (absent from the spec)`);
  }
  return lines.join("\n");
}

export function renderReplacement(plan: MigrationPlan): string {
  if (plan.replacement === null) return "";
  return (
    `Replacing ${plan.relativeWorkflowDir}/: the current folder moves to ` +
    `${plan.replacement.relativeKeptDir}/; nothing is deleted.`
  );
}

export function renderSpecHolders(holders: SpecHolders): string {
  const blocks: string[] = [];
  if (holders.holding.length > 0) {
    blocks.push([HOLDING_RUNS_HEADER, ...holders.holding.map(renderMatchedRun)].join("\n"));
  }
  if (holders.orphaned.length > 0) {
    blocks.push([ORPHANED_RUNS_HEADER, ...holders.orphaned.map(renderMatchedRun)].join("\n"));
  }
  return blocks.join("\n\n");
}

function renderMatchedRun(run: MatchedRun): string {
  return `- run ${run.runId} [branch "${run.branch}"]: ${holdReasonText(run)}`;
}

function holdReasonText(run: MatchedRun): string {
  const reason = run.reason.kind === "slug" ? SLUG_HOLD_REASON : `its phase ${run.reason.phaseId} is a phase of this folder`;
  return run.branchExistence === "indeterminate" ? `${reason} ${UNANSWERED_BRANCH_TAIL}` : reason;
}

// The dry-run's closing when apply would refuse the replacement.
export function renderRefusalForecast(holders: SpecHolders): string {
  return (
    `Nothing was written. apply would REFUSE the replacement: ${holders.holding.length} unfinished ` +
    `run(s) hold this spec.`
  );
}

export function renderHoldersRefusal(plan: MigrationPlan, holders: SpecHolders): string {
  const runs = holders.holding.map((run) => `${run.runId} [branch "${run.branch}"]`).join(", ");
  return (
    `refusing to replace ${plan.relativeWorkflowDir}/: ${holders.holding.length} unfinished run(s) hold ` +
    `this spec: ${runs}. Finish or abandon each run, then migrate again.`
  );
}

export function renderMigrated(plan: MigrationPlan, report: MigrationReport): string {
  return `Migrated into ${plan.workflowDir}: wrote ${report.written.length}, skipped ${report.skipped.length} identical.`;
}

export function renderKeptFolder(report: MigrationReport): string {
  return report.keptDir === null ? "" : `The previous folder is kept at ${report.keptDir}.`;
}

export function renderPathList(header: string, paths: string[]): string {
  return [header, ...paths.map((path) => `  ${path}`)].join("\n");
}

// The convenience launch line. A single-phase plan names the one phase file; a multi-phase plan names
// the whole spec directory, which /mneme:dev reads as one run (it assembles every phase-*.md in the
// directory into a single multi-phase start).
export function renderRunCommand(plan: MigrationPlan): string {
  const paths = plan.writes.map((write) => write.absolutePath);
  const [entry] = paths;
  if (entry === undefined) {
    return "";
  }
  if (paths.length === 1) {
    return `Run it with:\n  /mneme:dev ${entry}`;
  }
  return `Run the whole task with:\n  /mneme:dev ${plan.workflowDir}`;
}

// The graph map: what the reducer will sequence (ready-order by deps) and what each phase is gated
// on. This is the migration response's only view of the graph, so a caller planning the run never has
// to re-read and re-parse the phase files it just wrote.
export function renderPhaseGraph(documents: PhaseDocument[]): string {
  const lines = ["Phase graph:"];
  for (const document of documents) {
    lines.push(`  ${document.id} deps: [${document.deps.join(", ")}] done-when: ${criterionKinds(document)}`);
  }
  return lines.join("\n");
}

function criterionKinds(document: PhaseDocument): string {
  return document.doneWhen.map((criterion) => criterion.kind).join(", ");
}

export function writtenAbsolutePaths(plan: MigrationPlan, report: MigrationReport): string[] {
  const absoluteByRelative = new Map(plan.writes.map((write) => [write.relativePath, write.absolutePath]));
  return report.written
    .map((relativePath) => absoluteByRelative.get(relativePath))
    .filter((path): path is string => path !== undefined);
}
