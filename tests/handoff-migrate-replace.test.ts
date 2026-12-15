import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { resolveCorpus } from "../src/corpus";
import type { Corpus } from "../src/corpus";
import { EMBEDDING_MODEL } from "../src/embeddings";
import { EventWriter } from "../src/events";
import { initRepo, runGit } from "../src/git";
import { createServer } from "../src/mcp-server";
import { FOLDER_CHANGED_SINCE_PLAN, REPLACED_PHASE_DIR, WORKFLOW_PHASE_DIR } from "../src/workflow/migration";
import {
  HOLDING_RUNS_HEADER,
  ORPHANED_RUNS_HEADER,
  SLUG_HOLD_REASON,
  UNANSWERED_BRANCH_TAIL,
} from "../src/workflow/migration-rendering";
import { parsePhaseDocument } from "../src/workflow/phase-document";
import { buildPhaseGraph } from "../src/workflow/phase-graph";
import { runAbandonedPayload, runStartedPayload } from "../src/workflow/run-payloads";
import type { RunProvenance } from "../src/workflow/run-payloads";

// The handoff document tells the plugin's migrate, plan and dev skills what workflow_migrate now
// answers when a re-migrated spec changes or drops a phase, so it quotes the engine's own texts.
// This guard pins COVERAGE the handoff-run-spec way — every exported text of the contract appears
// VERBATIM — and checks every example block of the shape section, in order, against the REAL tool
// behind the real MCP server over a real corpus: the clock is fixed and the corpus path reads as
// <corpus>, so a skill that copies a line parses exactly what the engine prints. Prose is
// deliberately not asserted.

setDefaultTimeout(30_000);

const REPO_ROOT = join(import.meta.dir, "..");
const HANDOFF_PATH = join(REPO_ROOT, "docs", "HANDOFF-MIGRATE-REPLACE.md");
const GITIGNORE_PATH = join(REPO_ROOT, ".gitignore");
const SHAPE_MARKER = "<!-- HANDOFF-MIGRATE-REPLACE-SHAPE -->";
const SKILLS_MARKER = "<!-- HANDOFF-MIGRATE-REPLACE-SKILLS -->";
const SECTION_HEADING_PREFIX = "## ";
const CODE_FENCE = "```";
const CORPUS_PLACEHOLDER = "<corpus>";
const EM_DASH = String.fromCharCode(0x2014);
const SPEC_FILE_NAME = "sample-spec.md";
const SLUG_HOLDER_RUN_ID = "01ARZ3NDEKTSV4RRFFQ69G5FA0";
const PHASE_HOLDER_RUN_ID = "01ARZ3NDEKTSV4RRFFQ69G5FA1";
const ORPHAN_RUN_ID = "01ARZ3NDEKTSV4RRFFQ69G5FA2";
const fixedClock = () => new Date("2026-12-15T10:15:00.000Z");
const RETRIEVAL = { recallBudget: 2000, recallAnchors: {}, recallDomains: {} };
const temporaryDirectories: string[] = [];

const SAMPLE_SPEC = [
  "# Knowledge",
  "",
  "- **Rule.** the archive holds the Knowledge.",
  "",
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
  `### Phase 2: store records ${EM_DASH} persist them`,
  "",
  "- [ ] write the records",
  "",
  "**Done when (EXECUTABLE):**",
  "```",
  "bun test src/store.test.ts",
  "```",
  "the store suite is green.",
  "",
].join("\n");

// The re-migrated spec: phase 1's task changed (replace) and phase 2 gone (drop).
const REWRITTEN_SPEC = SAMPLE_SPEC.slice(0, SAMPLE_SPEC.indexOf("### Phase 2")).replace(
  "- [ ] read the input",
  "- [ ] read every input",
);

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

function contractStrings(): string[] {
  return [HOLDING_RUNS_HEADER, ORPHANED_RUNS_HEADER, SLUG_HOLD_REASON, UNANSWERED_BRANCH_TAIL, FOLDER_CHANGED_SINCE_PLAN];
}

function sectionLines(document: string, marker: string): string[] {
  const lines = document.split("\n");
  const start = lines.findIndex((line) => line.includes(marker));
  if (start === -1) {
    throw new Error(`the handoff document has no ${marker} section`);
  }
  const end = lines.findIndex((line, index) => index > start && line.startsWith(SECTION_HEADING_PREFIX));
  return lines.slice(start + 1, end === -1 ? lines.length : end);
}

// Every code block of a section, in order, each as its lines between the fences.
function exampleBlocks(lines: string[]): string[][] {
  const blocks: string[][] = [];
  let open = -1;
  lines.forEach((line, index) => {
    if (!line.startsWith(CODE_FENCE)) return;
    if (open === -1) {
      open = index;
    } else {
      blocks.push(lines.slice(open + 1, index));
      open = -1;
    }
  });
  return blocks;
}

// A project repository with one commit on main and a second branch "texts"; "feature" never exists,
// so a run anchored there is an orphan.
async function projectRepository(): Promise<string> {
  const projectRoot = tempDir("mneme-handoff-migrate-proj-");
  await initRepo(projectRoot);
  await runGit(projectRoot, ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "init"]);
  await runGit(projectRoot, ["branch", "texts"]);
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
  const client = new Client({ name: "handoff-migrate-replace", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

async function migrateText(client: Client, corpus: Corpus, apply: boolean): Promise<string[]> {
  const result = await client.callTool({ name: "workflow_migrate", arguments: { spec_path: SPEC_FILE_NAME, apply } });
  const text = (result.content as Array<{ text: string }>).map((part) => part.text).join("\n");
  return text.split(corpus.corpusDir).join(CORPUS_PLACEHOLDER).split("\n");
}

function appendStart(writer: EventWriter, runId: string, branch: string, phaseText: string, provenance: RunProvenance): void {
  const definition = {
    graph: buildPhaseGraph([parsePhaseDocument(phaseText)]),
    steps: [{ id: "implement", maxAttempts: 2, onFail: { action: "escalate" as const } }],
    maxIterations: 20,
  };
  writer.append({ ...runStartedPayload(runId, branch, definition, RETRIEVAL, provenance), type: "workflow_run_started" });
}

describe("HANDOFF-MIGRATE-REPLACE contract coverage", () => {
  test("every exported text of the contract appears verbatim in the handoff document", () => {
    const document = handoffDocument();

    expect(contractStrings().every((value) => value.length > 0)).toBe(true);
    expect(contractStrings().filter((value) => !document.includes(value))).toEqual([]);
  });

  test("the tools, the kept-folder root and both markers are named in the document", () => {
    const document = handoffDocument();

    for (const name of ["workflow_migrate", "workflow_abandon", "workflow_spec", `${REPLACED_PHASE_DIR}/<slug>/<stamp>/`]) {
      expect(document).toContain(`\`${name}\``);
    }
    expect(document).toContain(SHAPE_MARKER);
    expect(document).toContain(SKILLS_MARKER);
  });

  test("the document is excluded from the docs/* ignore, so a fresh clone carries it", () => {
    expect(readFileSync(GITIGNORE_PATH, "utf8").split("\n")).toContain("!docs/HANDOFF-MIGRATE-REPLACE.md");
  });
});

describe("HANDOFF-MIGRATE-REPLACE examples print exactly what the engine prints", () => {
  let dryRun: string[];
  let refused: string[];
  let replaced: string[];

  // One corpus walks the whole story: migrate, three runs start (by slug on main, from a phase text
  // on texts, by slug on a branch that never existed), the spec is rewritten, the dry-run and the
  // refused apply are taken, both holders are abandoned, and the apply replaces the folder.
  beforeAll(async () => {
    const projectRoot = await projectRepository();
    const corpusHome = tempDir("mneme-handoff-migrate-home-");
    const corpus = await resolveCorpus(projectRoot, { corpusHome });
    const client = await connect(projectRoot, corpusHome);
    writeFileSync(join(projectRoot, SPEC_FILE_NAME), SAMPLE_SPEC);
    await migrateText(client, corpus, true);
    const folder = join(corpus.corpusDir, WORKFLOW_PHASE_DIR, "sample-spec");
    const parsePhase = readFileSync(join(folder, "phase-parse-input.md"), "utf8");
    const bySlug: RunProvenance = { spec: { kind: "spec", slug: "sample-spec", knowledge: null }, baseCommit: { kind: "no-commits" } };
    const fromTexts: RunProvenance = { spec: { kind: "inline" }, baseCommit: { kind: "no-commits" } };
    const writer = new EventWriter(corpus.eventsDir, { sessionId: "s-handoff-migrate", mnemeVersion: "0.1.0", clock: fixedClock });
    appendStart(writer, SLUG_HOLDER_RUN_ID, "main", parsePhase, bySlug);
    appendStart(writer, PHASE_HOLDER_RUN_ID, "texts", parsePhase, fromTexts);
    appendStart(writer, ORPHAN_RUN_ID, "feature", parsePhase, bySlug);
    writeFileSync(join(projectRoot, SPEC_FILE_NAME), REWRITTEN_SPEC);

    dryRun = await migrateText(client, corpus, false);
    refused = await migrateText(client, corpus, true);
    writer.append({ ...runAbandonedPayload(SLUG_HOLDER_RUN_ID, "main", "spec rescoped"), type: "workflow_run_abandoned" });
    writer.append({ ...runAbandonedPayload(PHASE_HOLDER_RUN_ID, "texts", "spec rescoped"), type: "workflow_run_abandoned" });
    replaced = await migrateText(client, corpus, true);
  });

  test("the shape section's three blocks are the dry-run, the refused apply and the replacing apply", () => {
    const blocks = exampleBlocks(sectionLines(handoffDocument(), SHAPE_MARKER));

    expect(blocks.length).toBe(3);
    expect(blocks[0]).toEqual(dryRun);
    expect(blocks[1]).toEqual(refused);
    expect(blocks[2]).toEqual(replaced);
  });

  test("the story behind the examples: two holders refuse, the orphan does not, the kept folder is named", () => {
    expect(dryRun).toContain(`- run ${SLUG_HOLDER_RUN_ID} [branch "main"]: ${SLUG_HOLD_REASON}`);
    expect(dryRun).toContain(`- run ${PHASE_HOLDER_RUN_ID} [branch "texts"]: its phase parse-input is a phase of this folder`);
    expect(dryRun).toContain(`- run ${ORPHAN_RUN_ID} [branch "feature"]: ${SLUG_HOLD_REASON}`);
    expect(refused[0]).toStartWith("Error: refusing to replace workflow/sample-spec/: 2 unfinished run(s)");
    expect(replaced).toContain(`The previous folder is kept at ${CORPUS_PLACEHOLDER}/${REPLACED_PHASE_DIR}/sample-spec/20261215T101500Z.`);
  });
});
