import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, parse } from "node:path";
import type { Corpus } from "../corpus";
import { commitPaths } from "../corpus-git";
import { isPhaseId, serializePhaseDocument } from "./phase-document";
import type { PhaseDocument } from "./phase-document";

// Phase-file persistence: serialize workflow phase documents into the CORPUS home
// (<corpusDir>/workflow/<spec-slug>/phase-<id>.md), never the project tree, so the server keeps its
// verified ~/.mneme-only write invariant. Every spec owns a slug subdirectory, so the phases of one
// task live together and identical phase ids from different specs never collide. Two phases:
// planMigration READS ONLY and classifies every phase of the spec as create / identical / replace,
// and every phase file of the folder the spec no longer has as drop; applyMigration executes a plan.
// Fail-closed: serializePhaseDocument throws on any invalid document before a byte is written, and
// apply re-classifies the disk and refuses when it changed since the plan.
//
// Nothing is lost rather than nothing is overwritten. A plan of only create and identical writes in
// place, one file at a time (temp + rename), and a byte-identical target is skipped. A plan with a
// replace or a drop replaces the folder WHOLE: the new phases are built in a temporary folder, the
// current folder moves to <corpusDir>/workflow-replaced/<slug>/<stamp>/ with every file it holds, and
// the temporary folder takes its place. Whether a running workflow forbids that is the surfaces'
// question (spec-holders.ts); this library never asks it.
//
// Provenance: apply also archives the SOURCE spec byte-for-byte into <corpusDir>/specs/<slug>.md and
// records phases, the kept folder and the archive in ONE corpus commit, so the corpus history answers
// "these phases were generated from THIS text". The archive sits outside the classification: a
// re-migrated spec OVERWRITES its archive, and the commit carries the spec's diff. A refusal comes
// before any write, so neither phases nor archive land; a git failure after the writes leaves the
// files on disk and surfaces the error unswallowed.

export class MigrationError extends Error {}

export const WORKFLOW_PHASE_DIR = "workflow";
export const REPLACED_PHASE_DIR = "workflow-replaced";
export const SPEC_ARCHIVE_DIR = "specs";
export const FOLDER_CHANGED_SINCE_PLAN = "the phase folder changed since the plan; plan again";
const TEMP_SUFFIX = ".mneme-tmp";

// A slug is a single safe path component: lowercase alphanumerics separated by single dashes, no
// leading/trailing dash. specSlug produces one; planMigration re-validates against this before
// deriving any path, so a hand-built slug carrying a slash or traversal fails closed.
const SPEC_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

// Derive a spec's slug from its file name: drop the directory and extension, lowercase, map any
// character outside [a-z0-9-] to a dash, collapse dash runs, and trim edge dashes. A name that
// sanitizes to nothing (all punctuation) fails closed rather than yielding an unnamed directory.
export function specSlug(specPath: string): string {
  const slug = parse(specPath).name
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  if (slug.length === 0) {
    throw new MigrationError(`spec file name yields an empty slug: ${specPath}`);
  }
  return slug;
}

export type WriteAction = "create" | "identical" | "replace";

export interface PlannedWrite {
  phaseId: string;
  relativePath: string;
  absolutePath: string;
  action: WriteAction;
  bytes: number;
  content: string;
}

// A phase file of the folder that no phase of the new spec writes.
export interface PlannedDrop {
  relativePath: string;
  absolutePath: string;
}

// Where the current folder goes when the plan replaces it.
export interface FolderReplacement {
  stamp: string;
  keptDir: string;
  relativeKeptDir: string;
}

export interface MigrationPlan {
  workflowDir: string;
  relativeWorkflowDir: string;
  specSlug: string;
  writes: PlannedWrite[];
  drops: PlannedDrop[];
  replacement: FolderReplacement | null;
}

export interface MigrationReport {
  written: string[];
  skipped: string[];
  keptDir: string | null;
  commit: string;
}

// The spec file the phases were generated from, and the corpus whose git history records the apply.
export interface SpecArchive {
  specPath: string;
  corpus: Corpus;
}

// now is the caller's clock: it names the folder a replacement would keep, so the plan shows the
// exact path before anything moves.
export function planMigration(phases: PhaseDocument[], corpusDir: string, specSlug: string, now: Date): MigrationPlan {
  assertSafeSlug(specSlug);
  const relativeWorkflowDir = join(WORKFLOW_PHASE_DIR, specSlug);
  const workflowDir = join(corpusDir, relativeWorkflowDir);
  assertUniqueIds(phases);
  const writes = phases.map((phase) => planOne(phase, specSlug, workflowDir));
  const drops = planDrops(writes, workflowDir, relativeWorkflowDir);
  const replaces = writes.some((write) => write.action === "replace") || drops.length > 0;
  return {
    workflowDir,
    relativeWorkflowDir,
    specSlug,
    writes,
    drops,
    replacement: replaces ? folderReplacement(corpusDir, specSlug, now) : null,
  };
}

export async function applyMigration(plan: MigrationPlan, archive: SpecArchive): Promise<MigrationReport> {
  requireUnchangedFolder(plan);
  const written = plan.writes.filter((write) => write.action !== "identical").map((write) => write.relativePath);
  const skipped = plan.writes.filter((write) => write.action === "identical").map((write) => write.relativePath);
  if (plan.replacement === null) {
    writeInPlace(plan);
    const archiveRelativePath = writeSpecArchive(plan, archive);
    const commit = await commitPaths(
      archive.corpus,
      [...plan.writes.map((write) => write.relativePath), archiveRelativePath],
      `Migrate ${plan.specSlug}: ${plan.writes.length} phases`,
    );
    return { written, skipped, keptDir: null, commit };
  }
  replaceFolder(plan, plan.replacement);
  const archiveRelativePath = writeSpecArchive(plan, archive);
  const commit = await commitPaths(
    archive.corpus,
    [plan.relativeWorkflowDir, plan.replacement.relativeKeptDir, archiveRelativePath],
    `Migrate ${plan.specSlug}: ${plan.writes.length} phases, previous folder kept as ${plan.replacement.stamp}`,
  );
  return { written, skipped, keptDir: plan.replacement.keptDir, commit };
}

// TOCTOU narrowing: the folder may have changed since planning, so classify it again from the disk
// and refuse before a single byte is written when any action or the set of drops differs.
function requireUnchangedFolder(plan: MigrationPlan): void {
  const actionsNow = plan.writes.map((write) => classifyAction(write.absolutePath, write.content));
  const dropsNow = planDrops(plan.writes, plan.workflowDir, plan.relativeWorkflowDir).map((drop) => drop.relativePath);
  const plannedDrops = plan.drops.map((drop) => drop.relativePath);
  const actionsChanged = plan.writes.some((write, index) => write.action !== actionsNow[index]);
  const dropsChanged =
    dropsNow.length !== plannedDrops.length || dropsNow.some((path, index) => path !== plannedDrops[index]);
  if (actionsChanged || dropsChanged) {
    throw new MigrationError(FOLDER_CHANGED_SINCE_PLAN);
  }
}

function writeInPlace(plan: MigrationPlan): void {
  mkdirSync(plan.workflowDir, { recursive: true });
  const temporaryPaths: string[] = [];
  try {
    for (const write of plan.writes) {
      if (write.action === "identical") continue;
      const temporaryPath = write.absolutePath + TEMP_SUFFIX;
      temporaryPaths.push(temporaryPath);
      writeFileSync(temporaryPath, write.content);
      renameSync(temporaryPath, write.absolutePath);
    }
  } finally {
    for (const temporaryPath of temporaryPaths) {
      rmSync(temporaryPath, { force: true });
    }
  }
}

// The new folder is built beside the live one under a name outside the slug grammar, so no reader of
// migrated specs lists it, and a leftover of an earlier failure is cleared first. The live folder
// then moves whole — files that are not phases included — and the new one takes its name.
function replaceFolder(plan: MigrationPlan, replacement: FolderReplacement): void {
  if (existsSync(replacement.keptDir)) {
    throw new MigrationError(
      `${replacement.relativeKeptDir}/ already exists: the current folder cannot be kept under the stamp ` +
        `${replacement.stamp}; migrate again`,
    );
  }
  const temporaryDir = join(dirname(plan.workflowDir), `.${plan.specSlug}${TEMP_SUFFIX}`);
  rmSync(temporaryDir, { recursive: true, force: true });
  mkdirSync(temporaryDir);
  for (const write of plan.writes) {
    writeFileSync(join(temporaryDir, phaseFileName(write.phaseId)), write.content);
  }
  mkdirSync(dirname(replacement.keptDir), { recursive: true });
  renameSync(plan.workflowDir, replacement.keptDir);
  try {
    renameSync(temporaryDir, plan.workflowDir);
  } catch (error) {
    renameSync(replacement.keptDir, plan.workflowDir);
    rmSync(temporaryDir, { recursive: true, force: true });
    throw new MigrationError(
      `cannot move the new phases from ${temporaryDir} to ${plan.workflowDir}: ${errorMessage(error)}; ` +
        `the previous folder is back at ${plan.workflowDir}`,
    );
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function writeSpecArchive(plan: MigrationPlan, archive: SpecArchive): string {
  const content = readSpecBytes(archive.specPath);
  const specsDir = join(archive.corpus.corpusDir, SPEC_ARCHIVE_DIR);
  mkdirSync(specsDir, { recursive: true });
  const absolutePath = join(specsDir, `${plan.specSlug}.md`);
  const temporaryPath = absolutePath + TEMP_SUFFIX;
  try {
    writeFileSync(temporaryPath, content);
    renameSync(temporaryPath, absolutePath);
  } finally {
    rmSync(temporaryPath, { force: true });
  }
  return join(SPEC_ARCHIVE_DIR, `${plan.specSlug}.md`);
}

// Bytes, never a decode/re-encode round-trip: the archive is provenance, so it must be the exact
// file the phases were generated from.
function readSpecBytes(specPath: string): Buffer {
  try {
    return readFileSync(specPath);
  } catch {
    throw new MigrationError(`cannot read the spec for archiving: ${specPath}`);
  }
}

function planOne(phase: PhaseDocument, specSlug: string, workflowDir: string): PlannedWrite {
  // serializePhaseDocument validates the whole document (including the id grammar) and throws on
  // any invalid field, so a bad phase fails closed here before any path is derived or written.
  const content = serializePhaseDocument(phase);
  if (!isPhaseId(phase.id)) {
    throw new MigrationError(`phase id is not a safe slug: ${phase.id}`);
  }
  const relativePath = join(WORKFLOW_PHASE_DIR, specSlug, phaseFileName(phase.id));
  const absolutePath = join(workflowDir, phaseFileName(phase.id));
  return {
    phaseId: phase.id,
    relativePath,
    absolutePath,
    action: classifyAction(absolutePath, content),
    bytes: Buffer.byteLength(content, "utf8"),
    content,
  };
}

function planDrops(writes: PlannedWrite[], workflowDir: string, relativeWorkflowDir: string): PlannedDrop[] {
  const written = new Set(writes.map((write) => phaseFileName(write.phaseId)));
  return phaseFileNames(workflowDir)
    .filter((name) => !written.has(name))
    .map((name) => ({ relativePath: join(relativeWorkflowDir, name), absolutePath: join(workflowDir, name) }));
}

function phaseFileName(phaseId: string): string {
  return `phase-${phaseId}.md`;
}

function classifyAction(absolutePath: string, content: string): WriteAction {
  if (!existsSync(absolutePath)) {
    return "create";
  }
  return readFileSync(absolutePath, "utf8") === content ? "identical" : "replace";
}

function folderReplacement(corpusDir: string, specSlug: string, now: Date): FolderReplacement {
  const stamp = replacementStamp(now);
  const relativeKeptDir = join(REPLACED_PHASE_DIR, specSlug, stamp);
  return { stamp, keptDir: join(corpusDir, relativeKeptDir), relativeKeptDir };
}

// UTC to the second, YYYYMMDDTHHMMSSZ: sortable by name and a single safe path component.
export function replacementStamp(now: Date): string {
  return now.toISOString().replace(/\.\d{3}Z$/, "Z").replace(/[-:]/g, "");
}

// The one slug grammar: migrate writes under it, and every reader of a migrated spec checks it before
// a path is built from the slug.
export function isSpecSlug(candidate: string): boolean {
  return SPEC_SLUG_PATTERN.test(candidate);
}

const PHASE_FILE_PATTERN = /^phase-.+\.md$/;

// The one rule of what a phase file is: a phase-*.md file directly in a spec's folder, sorted by name.
// Migration and every reader of a migrated spec see the same set; a missing folder holds none.
export function phaseFileNames(specDir: string): string[] {
  if (!existsSync(specDir)) return [];
  return readdirSync(specDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && PHASE_FILE_PATTERN.test(entry.name))
    .map((entry) => entry.name)
    .sort();
}

function assertSafeSlug(specSlug: string): void {
  if (!isSpecSlug(specSlug)) {
    throw new MigrationError(`spec slug is not a safe path component: ${specSlug}`);
  }
}

function assertUniqueIds(phases: PhaseDocument[]): void {
  const seen = new Set<string>();
  for (const phase of phases) {
    if (seen.has(phase.id)) {
      throw new MigrationError(`duplicate phase id: ${phase.id}`);
    }
    seen.add(phase.id);
  }
}
