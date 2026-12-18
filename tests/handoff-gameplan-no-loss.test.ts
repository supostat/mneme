import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { resolveCorpus } from "../src/corpus";
import type { Corpus } from "../src/corpus";
import { EMBEDDING_MODEL } from "../src/embeddings";
import { initRepo, runGit } from "../src/git";
import { createServer } from "../src/mcp-server";
import { PHASE_HEADING_OUTSIDE_GAMEPLAN, PHASE_HEADING_PLACEMENT } from "../src/workflow/from-spec";
import { SPEC_ARCHIVE_DIR, WORKFLOW_PHASE_DIR } from "../src/workflow/migration";

// The handoff document tells the plugin's plan and fix skills how workflow_migrate now reads a
// spec's Gameplan, so it quotes the engine's own texts. This guard pins COVERAGE the handoff-run-spec
// way — every exported text of the contract appears VERBATIM — and takes the shape section's first
// example block as the spec it migrates through the REAL tool behind the real MCP server: the phase
// file the engine writes and the refusal it answers must be the section's next two blocks, line for
// line, with the corpus path read as <corpus>. Prose is deliberately not asserted.

setDefaultTimeout(30_000);

const REPO_ROOT = join(import.meta.dir, "..");
const HANDOFF_PATH = join(REPO_ROOT, "docs", "HANDOFF-GAMEPLAN-NO-LOSS.md");
const GITIGNORE_PATH = join(REPO_ROOT, ".gitignore");
const SHAPE_MARKER = "<!-- HANDOFF-GAMEPLAN-NO-LOSS-SHAPE -->";
const SKILLS_MARKER = "<!-- HANDOFF-GAMEPLAN-NO-LOSS-SKILLS -->";
const SECTION_HEADING_PREFIX = "## ";
const EXAMPLE_FENCE = "````";
const TASKS_HEADING = "## Tasks";
const CORPUS_PLACEHOLDER = "<corpus>";
const EM_DASH = String.fromCharCode(0x2014);
const SAMPLE_SPEC_FILE = "sample-spec.md";
const BROKEN_SPEC_FILE = "broken-spec.md";
const temporaryDirectories: string[] = [];

// The same first phase as the sample, with one criterion and one task, then a second phase whose
// heading is a # line: the Gameplan section ends on it.
const BROKEN_SPEC = [
  "# Gameplan",
  "",
  `### Phase 1: parse input ${EM_DASH} read the raw text`,
  "",
  "- [ ] read the input",
  "",
  "**Done when (EXECUTABLE):**",
  "```",
  "bun test src/parse.test.ts",
  "```",
  "the parse suite is green.",
  "",
  `# Phase 2: store records ${EM_DASH} persist them`,
  "",
  "- [ ] write the records",
  "",
].join("\n");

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

function handoffDocument(): string {
  return readFileSync(HANDOFF_PATH, "utf8");
}

// A section runs to the next "## " heading of the document; the phase-file example carries "## Tasks"
// itself, so a heading inside an example block does not end the section.
function sectionLines(document: string, marker: string): string[] {
  const lines = document.split("\n");
  const start = lines.findIndex((line) => line.includes(marker));
  if (start === -1) {
    throw new Error(`the handoff document has no ${marker} section`);
  }
  let insideExample = false;
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (line === EXAMPLE_FENCE) {
      insideExample = !insideExample;
    } else if (!insideExample && line.startsWith(SECTION_HEADING_PREFIX)) {
      return lines.slice(start + 1, index);
    }
  }
  return lines.slice(start + 1);
}

// The examples hold fenced commands themselves, so they are fenced with four backticks; every block
// is its lines between two such fences, in order.
function exampleBlocks(lines: string[]): string[][] {
  const blocks: string[][] = [];
  let open = -1;
  lines.forEach((line, index) => {
    if (line !== EXAMPLE_FENCE) return;
    if (open === -1) {
      open = index;
    } else {
      blocks.push(lines.slice(open + 1, index));
      open = -1;
    }
  });
  return blocks;
}

function shapeBlocks(): string[][] {
  return exampleBlocks(sectionLines(handoffDocument(), SHAPE_MARKER));
}

// From "## Tasks" to the end of the Done-when section, trailing blank lines dropped.
function tasksAndDoneWhen(phaseFile: string): string[] {
  const lines = phaseFile.split("\n");
  const excerpt = lines.slice(lines.indexOf(TASKS_HEADING));
  while (excerpt.length > 0 && excerpt[excerpt.length - 1] === "") {
    excerpt.pop();
  }
  return excerpt;
}

async function connect(projectRoot: string, corpusHome: string): Promise<Client> {
  const server = createServer({
    projectRoot,
    corpusHome,
    clock: () => new Date("2026-12-18T09:00:00.000Z"),
    embeddings: { model: EMBEDDING_MODEL, embed: async () => ({ available: false, embeddings: [], retries: 0 }) },
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "handoff-gameplan-no-loss", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

async function migrateText(client: Client, corpus: Corpus, specFile: string, apply: boolean): Promise<string[]> {
  const result = await client.callTool({ name: "workflow_migrate", arguments: { spec_path: specFile, apply } });
  const text = (result.content as Array<{ text: string }>).map((part) => part.text).join("\n");
  return text.split(corpus.corpusDir).join(CORPUS_PLACEHOLDER).split("\n");
}

describe("HANDOFF-GAMEPLAN-NO-LOSS contract coverage", () => {
  test("every exported text of the contract appears verbatim in the handoff document", () => {
    const document = handoffDocument();

    for (const value of [PHASE_HEADING_OUTSIDE_GAMEPLAN, PHASE_HEADING_PLACEMENT]) {
      expect(value.length).toBeGreaterThan(0);
      expect(document).toContain(`\`${value}\``);
    }
  });

  test("the tool and both markers are named in the document", () => {
    const document = handoffDocument();

    expect(document).toContain("`workflow_migrate`");
    expect(document).toContain(SHAPE_MARKER);
    expect(document).toContain(SKILLS_MARKER);
  });

  test("the document is excluded from the docs/* ignore, so a fresh clone carries it", () => {
    expect(readFileSync(GITIGNORE_PATH, "utf8").split("\n")).toContain("!docs/HANDOFF-GAMEPLAN-NO-LOSS.md");
  });
});

describe("HANDOFF-GAMEPLAN-NO-LOSS examples print exactly what the engine prints", () => {
  let corpus: Corpus;
  let phaseFile: string;
  let refusedDryRun: string[];
  let refusedApply: string[];

  // The sample spec is the document's own first block: it is migrated as written, then the broken
  // spec is tried both ways.
  beforeAll(async () => {
    const projectRoot = tempDir("mneme-handoff-no-loss-proj-");
    await initRepo(projectRoot);
    await runGit(projectRoot, ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "init"]);
    const corpusHome = tempDir("mneme-handoff-no-loss-home-");
    corpus = await resolveCorpus(projectRoot, { corpusHome });
    const client = await connect(projectRoot, corpusHome);
    const [sampleSpecLines] = shapeBlocks();
    if (sampleSpecLines === undefined) {
      throw new Error("the shape section has no sample spec block");
    }
    writeFileSync(join(projectRoot, SAMPLE_SPEC_FILE), `${sampleSpecLines.join("\n")}\n`);
    writeFileSync(join(projectRoot, BROKEN_SPEC_FILE), BROKEN_SPEC);
    await migrateText(client, corpus, SAMPLE_SPEC_FILE, true);
    phaseFile = readFileSync(join(corpus.corpusDir, WORKFLOW_PHASE_DIR, "sample-spec", "phase-parse-input.md"), "utf8");
    refusedDryRun = await migrateText(client, corpus, BROKEN_SPEC_FILE, false);
    refusedApply = await migrateText(client, corpus, BROKEN_SPEC_FILE, true);
  });

  test("the shape section's blocks are the sample spec, its phase file and the refusal", () => {
    const blocks = shapeBlocks();

    expect(blocks.length).toBe(3);
    expect(blocks[1]).toEqual(tasksAndDoneWhen(phaseFile));
    expect(blocks[2]).toEqual(refusedApply);
  });

  test("the story behind the examples: nothing under a description is lost", () => {
    expect(tasksAndDoneWhen(phaseFile)).toEqual([
      TASKS_HEADING,
      "- read the input",
      "- reject an empty input",
      "",
      "## Done-when",
      "- the parse suite is green.",
      "```",
      "bun test src/parse.test.ts",
      "```",
      "- the empty-input suite is green.",
      "```",
      "bun test src/empty.test.ts",
      "```",
    ]);
  });

  test("the refusal comes before any write, on the dry-run and on apply alike", () => {
    expect(refusedApply).toEqual([
      `Error: ${PHASE_HEADING_OUTSIDE_GAMEPLAN}: "# Phase 2: store records ${EM_DASH} persist them". ${PHASE_HEADING_PLACEMENT}`,
    ]);
    expect(refusedDryRun).toEqual(refusedApply);
    expect(existsSync(join(corpus.corpusDir, WORKFLOW_PHASE_DIR, "broken-spec"))).toBe(false);
    expect(existsSync(join(corpus.corpusDir, SPEC_ARCHIVE_DIR, "broken-spec.md"))).toBe(false);
  });
});
