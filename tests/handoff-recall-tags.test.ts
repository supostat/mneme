import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { resolveCorpus } from "../src/corpus";
import { EMBEDDING_MODEL } from "../src/embeddings";
import { initRepo, runGit } from "../src/git";
import { TAGS_LINE_PREFIX } from "../src/mcp-rendering";
import { createServer } from "../src/mcp-server";
import { serializeNote } from "../src/note";
import type { Note } from "../src/note";
import { serializePhaseDocument } from "../src/workflow/phase-document";
import { exampleBlocks, sectionLines } from "./handoff-document";

// The handoff document tells the plugin's diary and dev skills where a recalled note's tags now
// stand: on their own line after the id in a recall answer, in the header alone in a phase bundle,
// with the body below exactly as the note file holds it. This guard pins COVERAGE — the tags-line
// prefix appears VERBATIM, in backticks — and regenerates both examples through the REAL recall and
// workflow_step tools behind the real MCP server over a corpus of the two sample notes, the
// answer's nonce read as the example's. Prose is deliberately not asserted.

setDefaultTimeout(30_000);

const REPO_ROOT = join(import.meta.dir, "..");
const HANDOFF_PATH = join(REPO_ROOT, "docs", "HANDOFF-RECALL-TAGS.md");
const GITIGNORE_PATH = join(REPO_ROOT, ".gitignore");
const SHAPE_MARKER = "<!-- HANDOFF-RECALL-TAGS-SHAPE -->";
const SKILLS_MARKER = "<!-- HANDOFF-RECALL-TAGS-SKILLS -->";
const NOTE_FENCE_BEGIN = /^----- BEGIN MNEME NOTE ([0-9a-f]{16}) -----$/;
const NOTE_FENCE_END_PREFIX = "----- END MNEME NOTE ";
const BUNDLE_HEADING_PREFIX = "Recall bundle for phase ";
const RECALL_QUERY = "handoff guard";
const temporaryDirectories: string[] = [];

const TAGGED_NOTE: Note = {
  frontmatter: {
    id: "0b5e6f1a-7c2d-4e3f-9a8b-1c2d3e4f5a6b",
    type: "pattern",
    anchors: [],
    tags: ["diary", "run:5670e94e-bfb0-47df-a1f1-77ddd075e61e", "handoff"],
    commit: "0000000",
    created: "2026-12-18T09:00:00.000Z",
  },
  body: "A guarded HANDOFF document is read through tests/handoff-document.ts.\nWhat happened: a copied section parser stopped at a heading inside an example.",
};

const UNTAGGED_NOTE: Note = {
  frontmatter: {
    id: "7d4c3b2a-1f0e-4d9c-8b7a-6f5e4d3c2b1a",
    type: "decision",
    anchors: ["src/guard.ts"],
    commit: "0000000",
    created: "2026-12-18T09:00:00.000Z",
  },
  body: "Decision: every handoff guard regenerates its examples through the real server.",
};

const PHASE = serializePhaseDocument({
  id: "write-guard",
  deps: [],
  agentRole: "coder",
  description: "write the handoff guard",
  tasks: ["write the guard"],
  doneWhen: [{ kind: "executable", description: "always green", command: "true", timeoutSeconds: null }],
  knowledge: [],
});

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

function shapeBlocks(): string[][] {
  return exampleBlocks(sectionLines(handoffDocument(), SHAPE_MARKER));
}

function nonceOf(lines: string[]): string {
  const nonce = lines.map((line) => NOTE_FENCE_BEGIN.exec(line)?.[1]).find((match) => match !== undefined);
  if (nonce === undefined) {
    throw new Error("the lines carry no note fence");
  }
  return nonce;
}

// The engine draws a fresh nonce per answer; the example carries one fixed nonce in its place.
function withNonce(lines: string[], nonce: string): string[] {
  const drawn = nonceOf(lines);
  return lines.map((line) => line.split(drawn).join(nonce));
}

// The bundle as the workflow_step answer carries it: from its heading to the last note fence.
function bundleLines(answer: string[]): string[] {
  const start = answer.findIndex((line) => line.startsWith(BUNDLE_HEADING_PREFIX));
  const ends = answer.flatMap((line, index) => (line.startsWith(NOTE_FENCE_END_PREFIX) ? [index] : []));
  const end = ends[ends.length - 1];
  if (start === -1 || end === undefined) {
    throw new Error("the workflow_step answer carries no recall bundle");
  }
  return answer.slice(start, end + 1);
}

async function connect(projectRoot: string, corpusHome: string): Promise<Client> {
  const server = createServer({
    projectRoot,
    corpusHome,
    clock: () => new Date("2026-12-18T09:00:00.000Z"),
    embeddings: { model: EMBEDDING_MODEL, embed: async () => ({ available: false, embeddings: [], retries: 0 }) },
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "handoff-recall-tags", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

async function callText(client: Client, name: string, args: Record<string, unknown>): Promise<string[]> {
  const result = await client.callTool({ name, arguments: args });
  return (result.content as Array<{ text: string }>).map((part) => part.text).join("\n").split("\n");
}

describe("HANDOFF-RECALL-TAGS contract coverage", () => {
  test("the tags-line prefix appears verbatim in the handoff document", () => {
    expect(TAGS_LINE_PREFIX.length).toBeGreaterThan(0);
    expect(handoffDocument()).toContain(`\`${TAGS_LINE_PREFIX}\``);
  });

  test("both tools and both markers are named in the document", () => {
    const document = handoffDocument();

    expect(document).toContain("`recall`");
    expect(document).toContain("`workflow_step`");
    expect(document).toContain(SHAPE_MARKER);
    expect(document).toContain(SKILLS_MARKER);
  });

  test("the document is excluded from the docs/* ignore, so a fresh clone carries it", () => {
    expect(readFileSync(GITIGNORE_PATH, "utf8").split("\n")).toContain("!docs/HANDOFF-RECALL-TAGS.md");
  });
});

describe("HANDOFF-RECALL-TAGS examples print exactly what the engine prints", () => {
  let recalled: string[];
  let bundle: string[];

  beforeAll(async () => {
    const projectRoot = tempDir("mneme-handoff-recall-tags-proj-");
    await initRepo(projectRoot);
    mkdirSync(join(projectRoot, "src"));
    writeFileSync(join(projectRoot, "src", "guard.ts"), "export {};\n");
    await runGit(projectRoot, ["add", "."]);
    await runGit(projectRoot, ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "init"]);
    const head = (await runGit(projectRoot, ["rev-parse", "HEAD"])).stdout.trim();
    const corpusHome = tempDir("mneme-handoff-recall-tags-home-");
    const corpus = await resolveCorpus(projectRoot, { corpusHome });
    mkdirSync(corpus.notesDir, { recursive: true });
    const untaggedAtHead: Note = { ...UNTAGGED_NOTE, frontmatter: { ...UNTAGGED_NOTE.frontmatter, commit: head } };
    for (const note of [TAGGED_NOTE, untaggedAtHead]) {
      writeFileSync(join(corpus.notesDir, `${note.frontmatter.id}.md`), serializeNote(note));
    }
    const client = await connect(projectRoot, corpusHome);
    recalled = await callText(client, "recall", { query: RECALL_QUERY, budget: 2000 });
    await callText(client, "workflow_start", {
      phases: [PHASE],
      steps: [{ id: "implement", max_attempts: 1, on_fail: { action: "escalate" } }],
      max_iterations: 5,
    });
    bundle = bundleLines(await callText(client, "workflow_step", {}));
  });

  test("the shape section's blocks are the recall answer and the phase bundle", () => {
    const blocks = shapeBlocks();

    expect(blocks.length).toBe(2);
    expect(blocks[0]).toEqual(withNonce(recalled, nonceOf(blocks[0]!)));
    expect(blocks[1]).toEqual(withNonce(bundle, nonceOf(blocks[1]!)));
  });

  test("the story behind the examples: the tags line follows the id and the body is the file's, tags not repeated", () => {
    const tagsLine = `${TAGS_LINE_PREFIX}${TAGGED_NOTE.frontmatter.tags!.join(", ")}`;
    const tagged = recalled.indexOf(`id: ${TAGGED_NOTE.frontmatter.id}`);
    const end = recalled.findIndex((line, index) => index > tagged && line.startsWith(NOTE_FENCE_END_PREFIX));

    expect(recalled.slice(tagged + 1, end)).toEqual([tagsLine, ...TAGGED_NOTE.body.split("\n")]);
    const untagged = recalled.indexOf(`id: ${UNTAGGED_NOTE.frontmatter.id}`);
    expect(recalled[untagged + 1]).toBe(UNTAGGED_NOTE.body);
    const header = bundle.findIndex((line) => line.startsWith(`[pattern] ${TAGGED_NOTE.frontmatter.id} `));
    const headerEnd = bundle.findIndex((line, index) => index > header && line.startsWith(NOTE_FENCE_END_PREFIX));
    expect(bundle[header]!.endsWith(` — ${tagsLine}`)).toBe(true);
    expect(bundle.slice(header + 1, headerEnd)).toEqual(TAGGED_NOTE.body.split("\n"));
  });
});
