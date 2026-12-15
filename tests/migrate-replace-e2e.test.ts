import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { resolveCorpus } from "../src/corpus";
import { EMBEDDING_MODEL } from "../src/embeddings";
import { initRepo, runGit } from "../src/git";
import { createServer } from "../src/mcp-server";
import { phaseDocumentsFromSpec } from "../src/workflow/from-spec";
import { REPLACED_PHASE_DIR, WORKFLOW_PHASE_DIR } from "../src/workflow/migration";
import { serializePhaseDocument } from "../src/workflow/phase-document";

// The wire test of the phase-folder replacement, end to end on the real modules through the MCP
// surface of a real server: a spec with Knowledge is migrated and its phase files carry none; an edit
// of the Knowledge alone rewrites only the archive; a run started by slug holds the spec, so the
// dry-run of a changed spec forecasts the refusal and apply refuses with the folder, the archive and
// the corpus history untouched; once the run is abandoned apply replaces the folder, keeps the old
// one byte for byte under workflow-replaced/ in one commit, and the slug reads the new spec; a run
// started from the live folder's phase text then holds the spec by that phase. The only stand-in is
// the embedder.

setDefaultTimeout(60_000);

const EM_DASH = String.fromCharCode(0x2014);
const SPEC_FILE = "e2e-spec.md";
const SPEC_SLUG = "e2e-spec";
const STAMP = "20261215T101500Z";
const STEPS = [{ id: "implement", max_attempts: 2, on_fail: { action: "escalate" } }];
const NOTICE = "Nothing was written: no event, no file, no stale mark.";
const fixedClock = () => new Date("2026-12-15T10:15:00.000Z");
const temporaryDirectories: string[] = [];

interface SpecShape {
  knowledgeLead: string;
  firstTask: string;
  secondTitle: string;
}

const SPEC_V1: SpecShape = { knowledgeLead: "read the archive", firstTask: "do the first thing", secondTitle: "second phase" };
const SPEC_V1_NEW_KNOWLEDGE: SpecShape = { ...SPEC_V1, knowledgeLead: "a rewritten rule" };
const SPEC_V2: SpecShape = { knowledgeLead: "the replaced rule", firstTask: "do the first thing twice", secondTitle: "final phase" };
const SPEC_V3: SpecShape = { ...SPEC_V2, firstTask: "do the first thing three times" };

afterAll(() => {
  for (const directory of temporaryDirectories) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function tempDir(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

// A two-phase spec gated on `true`; the second phase's title is its id, so renaming it drops the old
// file and creates a new one.
function specText(shape: SpecShape): string {
  return [
    "# Knowledge",
    "",
    `- **Rule.** ${shape.knowledgeLead}`,
    "  across two lines.",
    "",
    "# Gameplan",
    "",
    `### Phase 1: first phase ${EM_DASH} do the first thing`,
    "",
    `- [ ] ${shape.firstTask}`,
    "",
    "**Done when (EXECUTABLE):**",
    "```",
    "true",
    "```",
    "the first gate is green.",
    "",
    `### Phase 2: ${shape.secondTitle} ${EM_DASH} do the second thing (order-only после фазы 1)`,
    "",
    "- [ ] do the second thing",
    "",
    "**Done when (EXECUTABLE):**",
    "```",
    "true",
    "```",
    "the second gate is green.",
    "",
  ].join("\n");
}

// The bytes the migration writes for each phase of a spec, by file name.
function phaseFilesOf(shape: SpecShape): Record<string, string> {
  const files: Record<string, string> = {};
  for (const document of phaseDocumentsFromSpec(specText(shape))) {
    files[`phase-${document.id}.md`] = serializePhaseDocument(document);
  }
  return files;
}

async function buildProject(): Promise<string> {
  const projectRoot = tempDir("mneme-migrate-replace-e2e-proj-");
  await initRepo(projectRoot);
  const committed = await runGit(projectRoot, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"]);
  if (committed.exitCode !== 0) throw new Error(committed.stderr);
  return projectRoot;
}

async function connect(projectRoot: string, corpusHome: string): Promise<Client> {
  const server = createServer({
    projectRoot,
    corpusHome,
    clock: fixedClock,
    embeddings: { model: EMBEDDING_MODEL, embed: async () => ({ available: false, embeddings: [], retries: 0 }) },
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

async function callResult(client: Client, name: string, args: Record<string, unknown>): Promise<{ isError: boolean; lines: string[] }> {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as Array<{ type: string; text: string }>).map((part) => part.text).join("\n");
  return { isError: result.isError === true, lines: text.split("\n") };
}

async function callLines(client: Client, name: string, args: Record<string, unknown>): Promise<string[]> {
  const { isError, lines } = await callResult(client, name, args);
  expect(isError).toBe(false);
  return lines;
}

function runIdOf(startLines: string[]): string {
  const match = /Started workflow run (\S+) on branch/.exec(startLines[0]!);
  if (match === null) throw new Error(`workflow_start did not report a run id:\n${startLines.join("\n")}`);
  return match[1]!;
}

// Every file of a folder by its name, with its text: a folder moved whole compares equal.
function folderFiles(directory: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const name of readdirSync(directory).sort()) {
    files[name] = readFileSync(join(directory, name), "utf8");
  }
  return files;
}

async function corpusHead(corpusDir: string): Promise<string> {
  return (await runGit(corpusDir, ["rev-parse", "HEAD"])).stdout.trim();
}

async function lastCommitChanges(corpusDir: string): Promise<string[]> {
  const shown = await runGit(corpusDir, ["show", "--name-status", "--no-renames", "--format=", "HEAD"]);
  return shown.stdout
    .trim()
    .split("\n")
    .map((line) => line.replace("\t", " "))
    .sort();
}

// The lines of the block a header opens, up to the blank line that closes it.
function blockAfter(lines: string[], header: string): string[] {
  const start = lines.indexOf(header);
  if (start === -1) throw new Error(`no "${header}" block in:\n${lines.join("\n")}`);
  const end = lines.indexOf("", start);
  return lines.slice(start + 1, end === -1 ? lines.length : end);
}

describe("a re-migrated spec, end to end", () => {
  test("Knowledge stays in the archive, holders refuse the replacement, and after abandon the folder is replaced and kept", async () => {
    const projectRoot = await buildProject();
    const corpusHome = tempDir("mneme-migrate-replace-e2e-home-");
    const corpusDir = (await resolveCorpus(projectRoot, { corpusHome })).corpusDir;
    const client = await connect(projectRoot, corpusHome);
    const specDir = join(corpusDir, WORKFLOW_PHASE_DIR, SPEC_SLUG);
    const archivePath = join(corpusDir, "specs", `${SPEC_SLUG}.md`);
    const keptDir = join(corpusDir, REPLACED_PHASE_DIR, SPEC_SLUG, STAMP);
    const migrate = (shape: SpecShape, apply: boolean) => {
      writeFileSync(join(projectRoot, SPEC_FILE), specText(shape));
      return callResult(client, "workflow_migrate", { spec_path: SPEC_FILE, apply });
    };

    // 1. The first migration writes phase files without Knowledge; the archive holds it.
    expect((await migrate(SPEC_V1, true)).lines[0]).toBe(`Migrated into ${specDir}: wrote 2, skipped 0 identical.`);
    expect(folderFiles(specDir)).toEqual(phaseFilesOf(SPEC_V1));
    expect(Object.values(folderFiles(specDir)).filter((text) => text.includes("## Knowledge"))).toEqual([]);
    expect(readFileSync(archivePath, "utf8")).toBe(specText(SPEC_V1));

    // 2. An edit of the Knowledge alone leaves every phase identical and commits only the archive.
    const editedKnowledge = await migrate(SPEC_V1_NEW_KNOWLEDGE, true);
    expect(editedKnowledge.lines[0]).toBe(`Migrated into ${specDir}: wrote 0, skipped 2 identical.`);
    expect(await lastCommitChanges(corpusDir)).toEqual([`M specs/${SPEC_SLUG}.md`]);

    // 3. A run started by slug reads that Knowledge from the archive.
    const slugRunId = runIdOf(await callLines(client, "workflow_start", { spec_slug: SPEC_SLUG, steps: STEPS, max_iterations: 20 }));
    expect((await callLines(client, "workflow_spec", { run_id: slugRunId })).slice(2, 4)).toEqual([
      "knowledge:",
      "- **Rule.** a rewritten rule across two lines.",
    ]);

    // 4. A spec whose first phase changed and whose second was renamed: the dry-run forecasts the
    // replacement and its refusal, and writes nothing.
    const v1Folder = folderFiles(specDir);
    const v1Archive = readFileSync(archivePath, "utf8");
    const headBeforeRefusal = await corpusHead(corpusDir);
    const v2Files = phaseFilesOf(SPEC_V2);
    const dryRun = await migrate(SPEC_V2, false);
    expect(dryRun.isError).toBe(false);
    expect(dryRun.lines.slice(0, 4)).toEqual([
      `Phase-file plan -> ${specDir}`,
      `  replace   ${WORKFLOW_PHASE_DIR}/${SPEC_SLUG}/phase-first-phase.md (${Buffer.byteLength(v2Files["phase-first-phase.md"]!)} bytes)`,
      `  create    ${WORKFLOW_PHASE_DIR}/${SPEC_SLUG}/phase-final-phase.md (${Buffer.byteLength(v2Files["phase-final-phase.md"]!)} bytes)`,
      `  drop      ${WORKFLOW_PHASE_DIR}/${SPEC_SLUG}/phase-second-phase.md (absent from the spec)`,
    ]);
    expect(dryRun.lines).toContain(
      `Replacing ${WORKFLOW_PHASE_DIR}/${SPEC_SLUG}/: the current folder moves to ${REPLACED_PHASE_DIR}/${SPEC_SLUG}/${STAMP}/; nothing is deleted.`,
    );
    expect(blockAfter(dryRun.lines, "Unfinished runs holding this spec:")).toEqual([
      `- run ${slugRunId} [branch "main"]: started from it by slug`,
    ]);
    expect(dryRun.lines.at(-1)).toBe("Nothing was written. apply would REFUSE the replacement: 1 unfinished run(s) hold this spec.");

    // 5. apply refuses under the slug holder: folder, archive and corpus history stay as they were.
    const refused = await migrate(SPEC_V2, true);
    expect(refused).toEqual({
      isError: true,
      lines: [
        `Error: refusing to replace ${WORKFLOW_PHASE_DIR}/${SPEC_SLUG}/: 1 unfinished run(s) hold this spec: ${slugRunId} [branch "main"]. Finish or abandon each run, then migrate again.`,
      ],
    });
    expect(folderFiles(specDir)).toEqual(v1Folder);
    expect(readFileSync(archivePath, "utf8")).toBe(v1Archive);
    expect(await corpusHead(corpusDir)).toBe(headBeforeRefusal);

    // 6. Abandoned, the run no longer holds: apply replaces the folder and keeps the old one whole.
    expect((await callLines(client, "workflow_abandon", { run_id: slugRunId, reason: "spec rescoped" }))[0]).toBe(
      `Run ${slugRunId} [branch "main"] is abandoned: spec rescoped`,
    );
    const replaced = await callLines(client, "workflow_migrate", { spec_path: SPEC_FILE, apply: true });
    expect(replaced.slice(0, 3)).toEqual([
      `Migrated into ${specDir}: wrote 2, skipped 0 identical.`,
      "",
      `The previous folder is kept at ${keptDir}.`,
    ]);
    expect(folderFiles(keptDir)).toEqual(v1Folder);
    expect(folderFiles(specDir)).toEqual(v2Files);
    expect(readFileSync(archivePath, "utf8")).toBe(specText(SPEC_V2));
    expect((await runGit(corpusDir, ["log", "-1", "--format=%s"])).stdout.trim()).toBe(
      `Migrate ${SPEC_SLUG}: 2 phases, previous folder kept as ${STAMP}`,
    );
    expect(await lastCommitChanges(corpusDir)).toEqual(
      [
        `A ${REPLACED_PHASE_DIR}/${SPEC_SLUG}/${STAMP}/phase-first-phase.md`,
        `A ${REPLACED_PHASE_DIR}/${SPEC_SLUG}/${STAMP}/phase-second-phase.md`,
        `A ${WORKFLOW_PHASE_DIR}/${SPEC_SLUG}/phase-final-phase.md`,
        `D ${WORKFLOW_PHASE_DIR}/${SPEC_SLUG}/phase-second-phase.md`,
        `M ${WORKFLOW_PHASE_DIR}/${SPEC_SLUG}/phase-first-phase.md`,
        `M specs/${SPEC_SLUG}.md`,
      ].sort(),
    );

    // 7. The slug now reads the new graph and its Knowledge.
    expect(await callLines(client, "workflow_spec", { spec_slug: SPEC_SLUG })).toEqual([
      `Migrated spec "${SPEC_SLUG}" as it is in this corpus now. ${NOTICE}`,
      "knowledge:",
      "- **Rule.** the replaced rule across two lines.",
      "phase first-phase · deps none",
      "- executable: true — the first gate is green.",
      "phase final-phase · deps first-phase",
      "- executable: true — the second gate is green.",
    ]);

    // 8. A run started from the live folder's phase text holds the spec by that phase: the next
    // replacement refuses again, and the abandoned slug run is no longer named.
    const firstPhaseText = readFileSync(join(specDir, "phase-first-phase.md"), "utf8");
    const textRunId = runIdOf(await callLines(client, "workflow_start", { phases: [firstPhaseText], steps: STEPS, max_iterations: 20 }));
    const v2Folder = folderFiles(specDir);
    const headBeforePhaseRefusal = await corpusHead(corpusDir);
    const phaseDryRun = await migrate(SPEC_V3, false);
    expect(blockAfter(phaseDryRun.lines, "Unfinished runs holding this spec:")).toEqual([
      `- run ${textRunId} [branch "main"]: its phase first-phase is a phase of this folder`,
    ]);
    expect(phaseDryRun.lines.at(-1)).toBe("Nothing was written. apply would REFUSE the replacement: 1 unfinished run(s) hold this spec.");
    expect((await migrate(SPEC_V3, true)).lines).toEqual([
      `Error: refusing to replace ${WORKFLOW_PHASE_DIR}/${SPEC_SLUG}/: 1 unfinished run(s) hold this spec: ${textRunId} [branch "main"]. Finish or abandon each run, then migrate again.`,
    ]);
    expect(folderFiles(specDir)).toEqual(v2Folder);
    expect(await corpusHead(corpusDir)).toBe(headBeforePhaseRefusal);
  });
});
