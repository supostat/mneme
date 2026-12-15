import { test, expect, describe, afterAll, setDefaultTimeout } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalize, corpusPaths, mungePath } from "../corpus";
import type { Corpus } from "../corpus";
import { CorpusGitError } from "../corpus-git";
import { EventWriter } from "../events";
import { initRepo, runGit } from "../git";
import { phaseDocumentsFromSpec } from "./from-spec";
import { migratedSpecSlugs, readMigratedSpec } from "./migrated-spec";
import { serializePhaseDocument } from "./phase-document";
import type { PhaseDocument } from "./phase-document";
import { buildPhaseGraph } from "./phase-graph";
import {
  FOLDER_CHANGED_SINCE_PLAN,
  REPLACED_PHASE_DIR,
  SPEC_ARCHIVE_DIR,
  WORKFLOW_PHASE_DIR,
  MigrationError,
  planMigration,
  applyMigration,
  replacementStamp,
  specSlug,
} from "./migration";
import { SLUG_HOLD_REASON, UNANSWERED_BRANCH_TAIL } from "./migration-rendering";
import { runAbandonedPayload, runStartedPayload } from "./run-payloads";

// These tests spawn real git repositories plus end-to-end bun subprocesses; under machine load the
// slowest cases exceed bun's 5s default per-test timeout and fail the suite spuriously.
setDefaultTimeout(30_000);

const SPEC_SLUG = "sample-spec";
// The caller's clock for every plan here: a replacement keeps the current folder under its stamp.
const NOW = new Date("2026-12-15T10:15:00.000Z");
const STAMP = "20261215T101500Z";

const temporaryDirectories: string[] = [];

function tempDir(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

afterAll(() => {
  for (const directory of temporaryDirectories) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function phase(id: string, tasks: string[] = ["do the work"]): PhaseDocument {
  return {
    id,
    deps: [],
    agentRole: "coder",
    description: `phase ${id}`,
    tasks,
    doneWhen: [{ kind: "executable", description: "verified", command: "bun test", timeoutSeconds: null }],
    knowledge: [],
  };
}

function workflowFile(corpusDir: string, id: string, slug: string = SPEC_SLUG): string {
  return join(corpusDir, WORKFLOW_PHASE_DIR, slug, `phase-${id}.md`);
}

const relativeOf = (id: string, slug: string = SPEC_SLUG): string =>
  join(WORKFLOW_PHASE_DIR, slug, `phase-${id}.md`);

function archiveFile(corpusDir: string, slug: string = SPEC_SLUG): string {
  return join(corpusDir, SPEC_ARCHIVE_DIR, `${slug}.md`);
}

// A corpus whose directory is a real git repository, as resolveCorpus guarantees in production.
async function gitCorpus(prefix: string): Promise<Corpus> {
  const corpusDir = tempDir(prefix);
  await initRepo(corpusDir);
  return { canonicalRoot: tempDir(`${prefix}root-`), ...corpusPaths(corpusDir) };
}

// A corpus over a plain directory with NO git repository — the git-failure fixture.
function bareCorpus(prefix: string): Corpus {
  return { canonicalRoot: tempDir(`${prefix}root-`), ...corpusPaths(tempDir(prefix)) };
}

function specFile(prefix: string, content: string | Buffer): string {
  const specPath = join(tempDir(prefix), "source-spec.md");
  writeFileSync(specPath, content);
  return specPath;
}

async function commitCount(corpusDir: string): Promise<number> {
  const counted = await runGit(corpusDir, ["rev-list", "--count", "HEAD"]);
  return counted.exitCode === 0 ? Number(counted.stdout.trim()) : 0;
}

async function lastCommit(corpusDir: string): Promise<{ subject: string; files: string[] }> {
  const shown = await runGit(corpusDir, ["show", "--name-only", "--format=%s", "HEAD"]);
  const lines = shown.stdout.trim().split("\n").filter((line) => line !== "");
  return { subject: lines[0] ?? "", files: lines.slice(1) };
}

// The last commit's files as "<status> <path>", A added, D deleted, M modified.
async function lastCommitChanges(corpusDir: string): Promise<string[]> {
  const shown = await runGit(corpusDir, ["show", "--name-status", "--no-renames", "--format=", "HEAD"]);
  return shown.stdout
    .trim()
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => line.replace("\t", " "))
    .sort();
}

// Every file under a folder by its path inside it, with its bytes: a folder moved whole compares equal.
function folderBytes(directory: string): Record<string, string> {
  const bytes: Record<string, string> = {};
  for (const entry of readdirSync(directory, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    const absolutePath = join(entry.parentPath, entry.name);
    bytes[absolutePath.slice(directory.length + 1)] = readFileSync(absolutePath, "utf8");
  }
  return bytes;
}

function specDir(corpusDir: string, slug: string = SPEC_SLUG): string {
  return join(corpusDir, WORKFLOW_PHASE_DIR, slug);
}

function keptDir(corpusDir: string, stamp: string = STAMP): string {
  return join(corpusDir, REPLACED_PHASE_DIR, SPEC_SLUG, stamp);
}

function temporaryFolder(corpusDir: string): string {
  return join(corpusDir, WORKFLOW_PHASE_DIR, `.${SPEC_SLUG}.mneme-tmp`);
}

// A corpus where the spec was already migrated once with these phases, committed.
async function migratedCorpus(prefix: string, phases: PhaseDocument[]): Promise<{ corpus: Corpus; specPath: string }> {
  const corpus = await gitCorpus(prefix);
  const specPath = specFile(`${prefix}spec-`, "# source v1\n");
  await applyMigration(planMigration(phases, corpus.corpusDir, SPEC_SLUG, NOW), { specPath, corpus });
  return { corpus, specPath };
}

describe("specSlug", () => {
  test("strips the directory and extension and lowercases", () => {
    expect(specSlug("/home/u/docs/Recall-Origin.md")).toBe("recall-origin");
  });

  test("maps disallowed characters to dashes, collapsing runs and trimming edges", () => {
    expect(specSlug("!! V2 Spec (final)!!.md")).toBe("v2-spec-final");
  });

  test("throws when the name sanitizes to nothing", () => {
    expect(() => specSlug("/tmp/___.md")).toThrow(MigrationError);
  });
});

describe("planMigration", () => {
  test("classifies a new phase as create under the spec-slug subfolder and writes nothing", () => {
    const corpusDir = tempDir("mneme-mig-plan-");
    const plan = planMigration([phase("alpha")], corpusDir, SPEC_SLUG, NOW);
    expect(plan.writes.map((write) => [write.relativePath, write.action])).toEqual([[relativeOf("alpha"), "create"]]);
    expect(plan.workflowDir).toBe(join(corpusDir, WORKFLOW_PHASE_DIR, SPEC_SLUG));
    expect(plan.writes[0]!.bytes).toBeGreaterThan(0);
    expect(existsSync(join(corpusDir, WORKFLOW_PHASE_DIR))).toBe(false);
  });

  test("throws MigrationError on duplicate phase ids, writing nothing", () => {
    const corpusDir = tempDir("mneme-mig-dup-");
    expect(() => planMigration([phase("alpha"), phase("alpha")], corpusDir, SPEC_SLUG, NOW)).toThrow(MigrationError);
    expect(existsSync(join(corpusDir, WORKFLOW_PHASE_DIR))).toBe(false);
  });

  test("fails closed on an invalid phase id via serialize, writing nothing", () => {
    const corpusDir = tempDir("mneme-mig-badid-");
    const traversal = { ...phase("alpha"), id: "../evil" } as PhaseDocument;
    expect(() => planMigration([traversal], corpusDir, SPEC_SLUG, NOW)).toThrow();
    expect(existsSync(join(corpusDir, WORKFLOW_PHASE_DIR))).toBe(false);
  });

  test("fails closed on a slug that is not a safe path component, writing nothing", () => {
    const corpusDir = tempDir("mneme-mig-badslug-");
    expect(() => planMigration([phase("alpha")], corpusDir, "../escape", NOW)).toThrow(MigrationError);
    expect(existsSync(join(corpusDir, WORKFLOW_PHASE_DIR))).toBe(false);
  });

  test("classifies each phase against the folder: create when absent, identical when equal, replace when different", async () => {
    const { corpus } = await migratedCorpus("mneme-mig-actions-", [phase("beta"), phase("gamma")]);

    const plan = planMigration(
      [phase("alpha"), phase("beta"), phase("gamma", ["do other work"])],
      corpus.corpusDir,
      SPEC_SLUG,
      NOW,
    );

    expect(plan.writes.map((write) => [write.phaseId, write.action])).toEqual([
      ["alpha", "create"],
      ["beta", "identical"],
      ["gamma", "replace"],
    ]);
    expect(plan.drops).toEqual([]);
  });

  test("a phase file the spec no longer has is a drop; a non-phase file and a nested phase-named file are not", async () => {
    const { corpus } = await migratedCorpus("mneme-mig-drop-", [phase("alpha"), phase("old")]);
    const folder = specDir(corpus.corpusDir);
    writeFileSync(join(folder, "notes.txt"), "a note beside the phases\n");
    mkdirSync(join(folder, "nested"));
    writeFileSync(join(folder, "nested", "phase-x.md"), serializePhaseDocument(phase("x")));

    const plan = planMigration([phase("alpha")], corpus.corpusDir, SPEC_SLUG, NOW);

    expect(plan.drops.map((drop) => drop.relativePath)).toEqual([relativeOf("old")]);
    expect(plan.drops.map((drop) => drop.absolutePath)).toEqual([workflowFile(corpus.corpusDir, "old")]);
    // The reader of a migrated spec sees exactly the phase files migrate classifies.
    expect(readMigratedSpec(corpus.corpusDir, SPEC_SLUG).documents.map((document) => document.id)).toEqual([
      "alpha",
      "old",
    ]);
  });

  test("a replace or a drop plans the folder's replacement under the caller's clock; create and identical do not", async () => {
    const { corpus } = await migratedCorpus("mneme-mig-replplan-", [phase("alpha")]);

    const inPlace = planMigration([phase("alpha"), phase("beta")], corpus.corpusDir, SPEC_SLUG, NOW);
    const replacing = planMigration([phase("beta")], corpus.corpusDir, SPEC_SLUG, NOW);

    expect(inPlace.replacement).toBeNull();
    expect(replacing.replacement).toEqual({
      stamp: STAMP,
      keptDir: keptDir(corpus.corpusDir),
      relativeKeptDir: join(REPLACED_PHASE_DIR, SPEC_SLUG, STAMP),
    });
  });

  test("the stamp is UTC to the second in the form YYYYMMDDTHHMMSSZ", () => {
    expect(replacementStamp(new Date("2026-12-15T10:15:00Z"))).toBe("20261215T101500Z");
    expect(replacementStamp(new Date("2026-12-15T23:59:59.987+00:00"))).toBe("20261215T235959Z");
    expect(replacementStamp(new Date("2026-12-16T01:02:03+03:00"))).toBe("20261215T220203Z");
  });

  test("a plan with a replacement writes nothing: no temporary folder, no workflow-replaced, no commit", async () => {
    const { corpus } = await migratedCorpus("mneme-mig-planclean-", [phase("alpha")]);
    const before = folderBytes(specDir(corpus.corpusDir));

    const plan = planMigration([phase("alpha", ["changed"])], corpus.corpusDir, SPEC_SLUG, NOW);

    expect(plan.replacement).not.toBeNull();
    expect(existsSync(temporaryFolder(corpus.corpusDir))).toBe(false);
    expect(existsSync(join(corpus.corpusDir, REPLACED_PHASE_DIR))).toBe(false);
    expect(folderBytes(specDir(corpus.corpusDir))).toEqual(before);
    expect(await commitCount(corpus.corpusDir)).toBe(1);
  });
});

describe("applyMigration", () => {
  test("creates the phase file, keeps every path inside the spec-slug dir, leaves no temp files", async () => {
    const corpus = await gitCorpus("mneme-mig-apply-");
    const specPath = specFile("mneme-mig-apply-spec-", "# source\n");
    const plan = planMigration([phase("alpha"), phase("beta")], corpus.corpusDir, SPEC_SLUG, NOW);

    const report = await applyMigration(plan, { specPath, corpus });

    expect(report.written.sort()).toEqual([relativeOf("alpha"), relativeOf("beta")]);
    expect(report.keptDir).toBeNull();
    const workflowDir = join(corpus.corpusDir, WORKFLOW_PHASE_DIR, SPEC_SLUG);
    for (const write of plan.writes) {
      expect(write.absolutePath.startsWith(workflowDir + "/")).toBe(true);
    }
    expect(readFileSync(workflowFile(corpus.corpusDir, "alpha"), "utf8")).toBe(serializePhaseDocument(phase("alpha")));
    expect(readdirSync(workflowDir).some((name) => name.endsWith(".mneme-tmp"))).toBe(false);
  });

  test("the same phase id from two different specs lands in separate subfolders without colliding", async () => {
    const corpus = await gitCorpus("mneme-mig-collide-");
    const specPath = specFile("mneme-mig-collide-spec-", "# source\n");

    const first = await applyMigration(planMigration([phase("shared")], corpus.corpusDir, "spec-a", NOW), { specPath, corpus });
    const second = await applyMigration(planMigration([phase("shared")], corpus.corpusDir, "spec-b", NOW), { specPath, corpus });

    expect(first.written).toEqual([relativeOf("shared", "spec-a")]);
    expect(second.written).toEqual([relativeOf("shared", "spec-b")]);
    expect(existsSync(workflowFile(corpus.corpusDir, "shared", "spec-a"))).toBe(true);
    expect(existsSync(workflowFile(corpus.corpusDir, "shared", "spec-b"))).toBe(true);
    expect(existsSync(archiveFile(corpus.corpusDir, "spec-a"))).toBe(true);
    expect(existsSync(archiveFile(corpus.corpusDir, "spec-b"))).toBe(true);
  });

  test("a byte-identical re-run skips idempotently and writes nothing new", async () => {
    const corpus = await gitCorpus("mneme-mig-idem-");
    const specPath = specFile("mneme-mig-idem-spec-", "# source\n");
    await applyMigration(planMigration([phase("alpha")], corpus.corpusDir, SPEC_SLUG, NOW), { specPath, corpus });

    const secondPlan = planMigration([phase("alpha")], corpus.corpusDir, SPEC_SLUG, NOW);
    expect(secondPlan.writes[0]!.action).toBe("identical");
    const report = await applyMigration(secondPlan, { specPath, corpus });

    expect(report.written).toEqual([]);
    expect(report.skipped).toEqual([relativeOf("alpha")]);
  });

  test("a hand-edited phase file is replaced, and the edit is kept byte-for-byte in the previous folder", async () => {
    const { corpus, specPath } = await migratedCorpus("mneme-mig-handedit-", [phase("alpha")]);
    const humanEdit = "--- human edit, never lost ---\n";
    writeFileSync(workflowFile(corpus.corpusDir, "alpha"), humanEdit);

    const plan = planMigration([phase("alpha")], corpus.corpusDir, SPEC_SLUG, NOW);
    expect(plan.writes[0]!.action).toBe("replace");
    const report = await applyMigration(plan, { specPath, corpus });

    expect(readFileSync(workflowFile(corpus.corpusDir, "alpha"), "utf8")).toBe(serializePhaseDocument(phase("alpha")));
    expect(readFileSync(join(keptDir(corpus.corpusDir), "phase-alpha.md"), "utf8")).toBe(humanEdit);
    expect(report).toMatchObject({ written: [relativeOf("alpha")], skipped: [], keptDir: keptDir(corpus.corpusDir) });
  });
});

describe("applyMigration replacing the folder", () => {
  test("identical plus drop moves the whole folder, notes.txt included, and the live folder holds exactly the spec's phases", async () => {
    const { corpus, specPath } = await migratedCorpus("mneme-mig-whole-", [phase("alpha"), phase("old")]);
    writeFileSync(join(specDir(corpus.corpusDir), "notes.txt"), "a note beside the phases\n");
    const before = folderBytes(specDir(corpus.corpusDir));

    const report = await applyMigration(planMigration([phase("alpha")], corpus.corpusDir, SPEC_SLUG, NOW), {
      specPath,
      corpus,
    });

    expect(folderBytes(keptDir(corpus.corpusDir))).toEqual(before);
    expect(folderBytes(specDir(corpus.corpusDir))).toEqual({ "phase-alpha.md": serializePhaseDocument(phase("alpha")) });
    expect(report).toMatchObject({ written: [], skipped: [relativeOf("alpha")], keptDir: keptDir(corpus.corpusDir) });
    expect(existsSync(temporaryFolder(corpus.corpusDir))).toBe(false);
  });

  test("only create and identical write in place: no workflow-replaced folder is made", async () => {
    const { corpus, specPath } = await migratedCorpus("mneme-mig-inplace-", [phase("alpha")]);
    writeFileSync(join(specDir(corpus.corpusDir), "notes.txt"), "stays where it is\n");

    const report = await applyMigration(planMigration([phase("alpha"), phase("beta")], corpus.corpusDir, SPEC_SLUG, NOW), {
      specPath,
      corpus,
    });

    expect(existsSync(join(corpus.corpusDir, REPLACED_PHASE_DIR))).toBe(false);
    expect(Object.keys(folderBytes(specDir(corpus.corpusDir))).sort()).toEqual(["notes.txt", "phase-alpha.md", "phase-beta.md"]);
    expect(report).toEqual({ written: [relativeOf("beta")], skipped: [relativeOf("alpha")], keptDir: null, commit: report.commit });
  });

  test("an occupied stamp refuses before any write: the folder, the archive and git stay as they were", async () => {
    const { corpus, specPath } = await migratedCorpus("mneme-mig-stamp-", [phase("alpha")]);
    mkdirSync(keptDir(corpus.corpusDir), { recursive: true });
    const folderBefore = folderBytes(specDir(corpus.corpusDir));
    const archiveBefore = readFileSync(archiveFile(corpus.corpusDir), "utf8");
    writeFileSync(specPath, "# source v2\n");

    const plan = planMigration([phase("alpha", ["changed"])], corpus.corpusDir, SPEC_SLUG, NOW);
    await expect(applyMigration(plan, { specPath, corpus })).rejects.toThrow(
      `${join(REPLACED_PHASE_DIR, SPEC_SLUG, STAMP)}/ already exists`,
    );

    expect(folderBytes(specDir(corpus.corpusDir))).toEqual(folderBefore);
    expect(readFileSync(archiveFile(corpus.corpusDir), "utf8")).toBe(archiveBefore);
    expect(readdirSync(keptDir(corpus.corpusDir))).toEqual([]);
    expect(existsSync(temporaryFolder(corpus.corpusDir))).toBe(false);
    expect(await commitCount(corpus.corpusDir)).toBe(1);
  });

  test("a phase file edited between the plan and apply refuses: nothing moves and nothing is committed", async () => {
    const { corpus, specPath } = await migratedCorpus("mneme-mig-toctou-", [phase("alpha"), phase("beta")]);
    const plan = planMigration([phase("alpha"), phase("beta", ["changed"])], corpus.corpusDir, SPEC_SLUG, NOW);
    const humanEdit = "--- edited after the plan ---\n";
    writeFileSync(workflowFile(corpus.corpusDir, "alpha"), humanEdit);

    await expect(applyMigration(plan, { specPath, corpus })).rejects.toThrow(FOLDER_CHANGED_SINCE_PLAN);

    expect(readFileSync(workflowFile(corpus.corpusDir, "alpha"), "utf8")).toBe(humanEdit);
    expect(existsSync(join(corpus.corpusDir, REPLACED_PHASE_DIR))).toBe(false);
    expect(await commitCount(corpus.corpusDir)).toBe(1);
  });

  test("a phase file added between the plan and apply changes the drops and refuses the same way", async () => {
    const { corpus, specPath } = await migratedCorpus("mneme-mig-newdrop-", [phase("alpha")]);
    const plan = planMigration([phase("alpha"), phase("beta")], corpus.corpusDir, SPEC_SLUG, NOW);
    writeFileSync(workflowFile(corpus.corpusDir, "late"), serializePhaseDocument(phase("late")));

    await expect(applyMigration(plan, { specPath, corpus })).rejects.toThrow(FOLDER_CHANGED_SINCE_PLAN);

    expect(existsSync(workflowFile(corpus.corpusDir, "beta"))).toBe(false);
    expect(await commitCount(corpus.corpusDir)).toBe(1);
  });

  test("a leftover temporary folder is no migrated spec and is cleared before the new folder is built", async () => {
    const { corpus, specPath } = await migratedCorpus("mneme-mig-leftover-", [phase("alpha")]);
    mkdirSync(temporaryFolder(corpus.corpusDir));
    writeFileSync(join(temporaryFolder(corpus.corpusDir), "phase-stale.md"), serializePhaseDocument(phase("stale")));

    expect(migratedSpecSlugs(corpus.corpusDir).map((summary) => summary.slug)).toEqual([SPEC_SLUG]);
    await applyMigration(planMigration([phase("beta")], corpus.corpusDir, SPEC_SLUG, NOW), { specPath, corpus });

    expect(existsSync(temporaryFolder(corpus.corpusDir))).toBe(false);
    expect(Object.keys(folderBytes(specDir(corpus.corpusDir)))).toEqual(["phase-beta.md"]);
  });
});

describe("applyMigration spec archive and commit", () => {
  test("apply archives the spec byte-for-byte and commits phases plus archive in ONE commit", async () => {
    const corpus = await gitCorpus("mneme-mig-arch-");
    const specBytes = Buffer.from(`# spec ${EM_DASH} source\r\nsecond line, no trailing newline`, "utf8");
    const specPath = specFile("mneme-mig-arch-spec-", specBytes);
    const plan = planMigration([phase("alpha"), phase("beta")], corpus.corpusDir, SPEC_SLUG, NOW);

    const report = await applyMigration(plan, { specPath, corpus });

    expect(readFileSync(archiveFile(corpus.corpusDir)).equals(specBytes)).toBe(true);
    expect(await commitCount(corpus.corpusDir)).toBe(1);
    const committed = await lastCommit(corpus.corpusDir);
    expect(committed.subject).toBe(`Migrate ${SPEC_SLUG}: 2 phases`);
    expect(committed.files.sort()).toEqual([
      join(SPEC_ARCHIVE_DIR, `${SPEC_SLUG}.md`),
      relativeOf("alpha"),
      relativeOf("beta"),
    ]);
    expect(report.commit).toMatch(/^[0-9a-f]{40}$/);
  });

  test("a byte-identical re-apply mints no new commit and returns the same sha", async () => {
    const corpus = await gitCorpus("mneme-mig-samesha-");
    const specPath = specFile("mneme-mig-samesha-spec-", "# stable source\n");
    const first = await applyMigration(planMigration([phase("alpha")], corpus.corpusDir, SPEC_SLUG, NOW), { specPath, corpus });

    const second = await applyMigration(planMigration([phase("alpha")], corpus.corpusDir, SPEC_SLUG, NOW), { specPath, corpus });

    expect(second.commit).toBe(first.commit);
    expect(await commitCount(corpus.corpusDir)).toBe(1);
  });

  test("a changed spec re-apply overwrites the archive and the new commit carries its diff", async () => {
    const corpus = await gitCorpus("mneme-mig-respec-");
    const specPath = specFile("mneme-mig-respec-spec-", "# source v1\n");
    const first = await applyMigration(planMigration([phase("alpha")], corpus.corpusDir, SPEC_SLUG, NOW), { specPath, corpus });

    writeFileSync(specPath, "# source v1\nan appended clarification\n");
    const second = await applyMigration(planMigration([phase("alpha")], corpus.corpusDir, SPEC_SLUG, NOW), { specPath, corpus });

    expect(second.commit).not.toBe(first.commit);
    expect(await commitCount(corpus.corpusDir)).toBe(2);
    expect(readFileSync(archiveFile(corpus.corpusDir), "utf8")).toBe("# source v1\nan appended clarification\n");
    const committed = await lastCommit(corpus.corpusDir);
    expect(committed.files).toEqual([join(SPEC_ARCHIVE_DIR, `${SPEC_SLUG}.md`)]);
  });

  test("planMigration alone touches neither the archive nor git — the dry-run stays clean", async () => {
    const corpus = await gitCorpus("mneme-mig-dryclean-");
    planMigration([phase("alpha")], corpus.corpusDir, SPEC_SLUG, NOW);

    expect(existsSync(join(corpus.corpusDir, WORKFLOW_PHASE_DIR))).toBe(false);
    expect(existsSync(join(corpus.corpusDir, SPEC_ARCHIVE_DIR))).toBe(false);
    expect(await commitCount(corpus.corpusDir)).toBe(0);
  });

  test("a replacement lands in ONE commit: old paths removed, new phases, the kept folder and the archive", async () => {
    const { corpus, specPath } = await migratedCorpus("mneme-mig-onecommit-", [phase("alpha"), phase("old")]);
    writeFileSync(join(specDir(corpus.corpusDir), "notes.txt"), "never committed before\n");
    writeFileSync(specPath, "# source v2\n");

    const report = await applyMigration(planMigration([phase("alpha", ["changed"])], corpus.corpusDir, SPEC_SLUG, NOW), {
      specPath,
      corpus,
    });

    expect(await commitCount(corpus.corpusDir)).toBe(2);
    expect((await lastCommit(corpus.corpusDir)).subject).toBe(
      `Migrate ${SPEC_SLUG}: 1 phases, previous folder kept as ${STAMP}`,
    );
    const kept = join(REPLACED_PHASE_DIR, SPEC_SLUG, STAMP);
    expect(await lastCommitChanges(corpus.corpusDir)).toEqual(
      [
        `M ${join(SPEC_ARCHIVE_DIR, `${SPEC_SLUG}.md`)}`,
        `M ${relativeOf("alpha")}`,
        `D ${relativeOf("old")}`,
        `A ${join(kept, "notes.txt")}`,
        `A ${join(kept, "phase-alpha.md")}`,
        `A ${join(kept, "phase-old.md")}`,
      ].sort(),
    );
    expect(report.commit).toMatch(/^[0-9a-f]{40}$/);
  });

  test("a git failure leaves the written files on disk and surfaces a clear error", async () => {
    const corpus = bareCorpus("mneme-mig-gitfail-");
    const specPath = specFile("mneme-mig-gitfail-spec-", "# source\n");
    const plan = planMigration([phase("alpha")], corpus.corpusDir, SPEC_SLUG, NOW);

    await expect(applyMigration(plan, { specPath, corpus })).rejects.toThrow(CorpusGitError);

    expect(existsSync(workflowFile(corpus.corpusDir, "alpha"))).toBe(true);
    expect(existsSync(archiveFile(corpus.corpusDir))).toBe(true);
  });
});

const EM_DASH = String.fromCharCode(0x2014);

// A synthetic multi-phase spec built at runtime for the migrate end-to-end test only. It is
// deliberately unrelated to the project's gitignored docs/V2-SPEC.md so the test runs on a clean
// clone (CI, dogfood in a bare environment) -- reading the live spec made this test pass only on
// machines that happen to carry docs/. The from-spec test was cut over for the same reason; this
// mirrors it. Every phase carries an executable done-when block (Policy A: from-spec requires an
// explicit fenced "**Done when (EXECUTABLE):**" criterion per phase) alongside its prose done-when
// line, which remains the phase-description source. Kept inline per the repo convention that
// fixtures are built at runtime, never read from the tree; the em-dash is composed via EM_DASH so
// this source file stays pure ASCII.
const MIGRATION_SAMPLE_SPEC = [
  "# Gameplan",
  "",
  "A sequential build plan that exists only for the migrate end-to-end test.",
  "",
  `### Phase 1: ingest source ${EM_DASH} read the raw input`,
  "",
  "- [ ] open the input",
  "",
  "**Done when:** the raw input parses.",
  "",
  "**Done when (EXECUTABLE):**",
  "```",
  "bun test src/ingest.test.ts",
  "```",
  "the ingest suite is green.",
  "",
  `### Phase 2: normalize records ${EM_DASH} canonical form`,
  "",
  "- [ ] map the fields",
  "",
  "**Done when:** records reach canonical form.",
  "",
  "**Done when (EXECUTABLE):**",
  "```",
  "bun test src/normalize.test.ts",
  "```",
  "the normalize suite is green.",
  "",
  `### Phase 3: index store ${EM_DASH} build the searchable index`,
  "",
  "- [ ] write the index",
  "",
  "**Done when:** the index round-trips.",
  "",
  "**Done when (EXECUTABLE):**",
  "```",
  "bun test src/index-store.test.ts",
  "```",
  "the index suite is green.",
  "",
].join("\n");

describe("scripts/migrate.ts end-to-end", () => {
  const scriptPath = join(import.meta.dir, "..", "..", "scripts", "migrate.ts");

  async function runMigrate(
    args: string[],
    tempHome: string,
    projectCwd: string,
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    const child = Bun.spawn({
      cmd: ["bun", scriptPath, ...args],
      cwd: projectCwd,
      env: { ...process.env, HOME: tempHome },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { code, stdout, stderr };
  }

  test("dry-run writes nothing, --apply lands phase files under the spec slug, and a re-run is idempotent", async () => {
    const tempHome = tempDir("mneme-mig-home-");
    const projectCwd = tempDir("mneme-mig-cwd-");
    const specPath = join(tempDir("mneme-mig-spec-"), "sample-spec.md");
    writeFileSync(specPath, MIGRATION_SAMPLE_SPEC);
    // The three-phase spec lands under its own slug subfolder, not the flat workflow root.
    const workflowDir = join(
      tempHome,
      ".mneme",
      mungePath(canonicalize(projectCwd)),
      WORKFLOW_PHASE_DIR,
      "sample-spec",
    );

    const dry = await runMigrate([specPath], tempHome, projectCwd);
    expect(dry.code).toBe(0);
    expect(existsSync(workflowDir)).toBe(false);
    // Dry-run prints the full absolute destination path so it is copy-pasteable before any write.
    expect(dry.stdout).toContain(join(workflowDir, "phase-ingest-source.md"));

    const applied = await runMigrate([specPath, "--apply"], tempHome, projectCwd);
    expect(applied.code).toBe(0);
    const written = readdirSync(workflowDir).filter((name) => name.endsWith(".md"));
    expect(written.length).toBe(3);
    // The applied spec is archived byte-for-byte into the corpus beside the phases it generated.
    const archivedSpec = join(tempHome, ".mneme", mungePath(canonicalize(projectCwd)), SPEC_ARCHIVE_DIR, "sample-spec.md");
    expect(readFileSync(archivedSpec, "utf8")).toBe(MIGRATION_SAMPLE_SPEC);
    // --apply prints each created file's absolute path plus, for a multi-phase plan, the whole spec
    // DIRECTORY as the /mneme:dev launch target. The launch line is matched exactly: a substring
    // check would also accept a phase-file path, which carries the directory as a prefix.
    expect(applied.stdout).toContain(join(workflowDir, "phase-ingest-source.md"));
    expect(applied.stdout.split("\n")).toContain(`  /mneme:dev ${workflowDir}`);
    expect(applied.stdout).not.toContain("multi-phase support");

    const reapplied = await runMigrate([specPath, "--apply"], tempHome, projectCwd);
    expect(reapplied.code).toBe(0);
    expect(reapplied.stdout).toContain("wrote 0");
  }, 30_000);

  // projectCwd is no git repository, so git cannot tell whether the run's branch exists: the run
  // holds the spec fail-closed and its line carries the tail that says so.
  test("exit 1 on a dry-run and an apply a holder refuses, exit 0 on the replacement once the run is abandoned", async () => {
    const tempHome = tempDir("mneme-mig-hold-home-");
    const projectCwd = tempDir("mneme-mig-hold-cwd-");
    const specPath = join(tempDir("mneme-mig-hold-spec-"), "sample-spec.md");
    writeFileSync(specPath, MIGRATION_SAMPLE_SPEC);
    const corpusDir = join(tempHome, ".mneme", mungePath(canonicalize(projectCwd)));
    const workflowDir = join(corpusDir, WORKFLOW_PHASE_DIR, "sample-spec");
    expect((await runMigrate([specPath, "--apply"], tempHome, projectCwd)).code).toBe(0);
    const runId = "01ARZ3NDEKTSV4RRFFQ69G5FA0";
    const writer = new EventWriter(corpusPaths(corpusDir).eventsDir, { sessionId: "s-cli", clock: () => NOW, mnemeVersion: "0.0.0" });
    const definition = {
      graph: buildPhaseGraph([phase("alpha")]),
      steps: [{ id: "implement", maxAttempts: 1, onFail: { action: "escalate" as const } }],
      maxIterations: 10,
    };
    writer.append({
      ...runStartedPayload(runId, "main", definition, { recallBudget: 2000, recallAnchors: {}, recallDomains: {} }, {
        spec: { kind: "spec", slug: "sample-spec", knowledge: null },
        baseCommit: { kind: "no-commits" },
      }),
      type: "workflow_run_started",
    });
    const changedSpec = MIGRATION_SAMPLE_SPEC.replace("- [ ] map the fields", "- [ ] map every field");
    writeFileSync(specPath, changedSpec);
    const changedPhase = phaseDocumentsFromSpec(changedSpec).find((document) => document.id === "normalize-records");
    const folderBefore = folderBytes(workflowDir);
    const holderLine = `- run ${runId} [branch "main"]: ${SLUG_HOLD_REASON} ${UNANSWERED_BRANCH_TAIL}`;

    const dry = await runMigrate([specPath], tempHome, projectCwd);
    const refused = await runMigrate([specPath, "--apply"], tempHome, projectCwd);

    expect(dry.code).toBe(1);
    const dryLines = dry.stdout.split("\n");
    expect(dryLines).toContain(
      `  replace   ${join(WORKFLOW_PHASE_DIR, "sample-spec", "phase-normalize-records.md")} ` +
        `(${Buffer.byteLength(serializePhaseDocument(changedPhase!), "utf8")} bytes)`,
    );
    expect(dryLines.some((line) => line.startsWith(`Replacing ${join(WORKFLOW_PHASE_DIR, "sample-spec")}/: the current folder moves to ${REPLACED_PHASE_DIR}/sample-spec/`))).toBe(true);
    expect(dryLines).toContain(holderLine);
    expect(dryLines).toContain("Nothing was written. apply would REFUSE the replacement: 1 unfinished run(s) hold this spec.");
    expect(refused.code).toBe(1);
    expect(refused.stderr).toBe(
      `refusing to replace ${join(WORKFLOW_PHASE_DIR, "sample-spec")}/: 1 unfinished run(s) hold this spec: ` +
        `${runId} [branch "main"]. Finish or abandon each run, then migrate again.\n`,
    );
    expect(refused.stdout.split("\n")).toContain(holderLine);
    expect(folderBytes(workflowDir)).toEqual(folderBefore);
    expect(existsSync(join(corpusDir, REPLACED_PHASE_DIR))).toBe(false);

    writer.append({ ...runAbandonedPayload(runId, "main", "spec rescoped"), type: "workflow_run_abandoned" });
    const replaced = await runMigrate([specPath, "--apply"], tempHome, projectCwd);

    expect(replaced.code).toBe(0);
    const [stamp] = readdirSync(join(corpusDir, REPLACED_PHASE_DIR, "sample-spec"));
    const kept = join(corpusDir, REPLACED_PHASE_DIR, "sample-spec", stamp!);
    expect(replaced.stdout.split("\n")).toContain(`Migrated into ${workflowDir}: wrote 1, skipped 2 identical.`);
    expect(replaced.stdout.split("\n")).toContain(`The previous folder is kept at ${kept}.`);
    expect(replaced.stdout).not.toContain(SLUG_HOLD_REASON);
    expect(folderBytes(kept)).toEqual(folderBefore);
  }, 60_000);

  test("a spec whose done-when carries a shell construction fails the whole migration before any write", async () => {
    const tempHome = tempDir("mneme-mig-shell-home-");
    const projectCwd = tempDir("mneme-mig-shell-cwd-");
    const specPath = join(tempDir("mneme-mig-shell-spec-"), "shell-spec.md");
    writeFileSync(specPath, MIGRATION_SAMPLE_SPEC.replace(
      "bun test src/normalize.test.ts",
      "bun run typecheck && bun test src/normalize.test.ts",
    ));

    const applied = await runMigrate([specPath, "--apply"], tempHome, projectCwd);

    expect(applied.code).toBe(2);
    expect(existsSync(join(tempHome, ".mneme", mungePath(canonicalize(projectCwd)), WORKFLOW_PHASE_DIR))).toBe(false);
  }, 30_000);
});
