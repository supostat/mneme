import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { resolveCorpus } from "../src/corpus";
import type { Corpus } from "../src/corpus";
import { EMBEDDING_DIMENSION, EMBEDDING_MODEL } from "../src/embeddings";
import type { EmbeddingsClient } from "../src/embeddings";
import { initRepo, runGit } from "../src/git";
import { writeMapSection } from "../src/map/map-store";
import { createServer } from "../src/mcp-server";
import { serializeNote } from "../src/note";

// The wire test of the response safety contract for free text, end to end on REAL modules behind
// the real MCP server: a retire reason, a tag, a note or map anchor and a map section term carrying
// invisible characters are refused on intake, and the same values stored before that check existed
// reach staging_list, recall, notes_list, map_list and tool errors only as visible [U+XXXX] labels —
// a section term even when the index was built by the engine that wrote it raw. The only stand-in is
// the embedder, and it is deterministic; the only seeds are the files and the index an older engine
// could have left, written straight into the corpus.

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const fixedClock = () => new Date("2026-12-18T10:00:00.000Z");
const E2E_TIMEOUT_MS = 60000;

const LINE_SEPARATOR = String.fromCodePoint(0x2028);
const NEXT_LINE = String.fromCodePoint(0x0085);
const RIGHT_TO_LEFT_OVERRIDE = String.fromCodePoint(0x202e);
const RAW_PROBE_CHARACTERS = [LINE_SEPARATOR, NEXT_LINE, RIGHT_TO_LEFT_OVERRIDE];
const PROBE_REASON = `first${LINE_SEPARATOR}second${NEXT_LINE}third${RIGHT_TO_LEFT_OVERRIDE}evil`;
const PROBE_REASON_LABELLED = "first[U+2028]second[U+0085]third[U+202E]evil";
const PROBE_TAG = `alpha${LINE_SEPARATOR}beta`;
const PROBE_TAG_LABELLED = "alpha[U+2028]beta";

function ulid(n: number): string {
  return "01ARZ3NDEKTSV4RRFFQ69G5F" + CROCKFORD[Math.floor(n / 32) % 32]! + CROCKFORD[n % 32]!;
}

function bagVector(text: string): Float32Array {
  const vector = new Float32Array(EMBEDDING_DIMENSION);
  for (const term of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    let hash = 2166136261;
    for (let index = 0; index < term.length; index++) {
      hash ^= term.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    const dimension = (hash >>> 0) % EMBEDDING_DIMENSION;
    vector[dimension] = vector[dimension]! + 1;
  }
  return vector;
}

function bagClient(): EmbeddingsClient {
  return {
    model: EMBEDDING_MODEL,
    embed: async (inputs) => ({ available: true, embeddings: inputs.map(bagVector), retries: 0 }),
  };
}

interface Session {
  client: Client;
  corpus: Corpus;
  headCommit: string;
}

async function openSession(): Promise<Session> {
  const projectRoot = mkdtempSync(join(tmpdir(), "mneme-response-safety-e2e-proj-"));
  await initRepo(projectRoot);
  mkdirSync(join(projectRoot, "src"), { recursive: true });
  writeFileSync(join(projectRoot, "src", "a.ts"), "export const a = 1;\n");
  await runGit(projectRoot, ["add", "."]);
  const committed = await runGit(projectRoot, [
    "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "init",
  ]);
  if (committed.exitCode !== 0) throw new Error(committed.stderr);
  const headCommit = (await runGit(projectRoot, ["rev-parse", "HEAD"])).stdout.trim();
  const corpusHome = mkdtempSync(join(tmpdir(), "mneme-response-safety-e2e-home-"));
  let counter = 1;
  const server = createServer({
    projectRoot,
    corpusHome,
    embeddings: bagClient(),
    idFactory: () => ulid(counter++),
    clock: fixedClock,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, corpus: await resolveCorpus(projectRoot, { corpusHome }), headCommit };
}

async function call(session: Session, name: string, args: Record<string, unknown>) {
  const result = await session.client.callTool({ name, arguments: args });
  const text = (result.content as Array<{ type: string; text: string }>).map((part) => part.text).join("\n");
  return { text, isError: result.isError === true };
}

function stagingFiles(corpus: Corpus): string[] {
  return readdirSync(corpus.stagingDir);
}

function expectNoRawProbeCharacter(text: string): void {
  for (const raw of RAW_PROBE_CHARACTERS) {
    expect(text).not.toContain(raw);
  }
}

describe("free text with invisible characters is refused on intake", () => {
  test(
    "note_retire refuses the probe reason and queues no request",
    async () => {
      const session = await openSession();
      const staged = await call(session, "remember", {
        type: "decision",
        body: "ledger reconciliation runs in the nightly window",
        anchors: ["src/a.ts"],
      });
      expect(staged.isError).toBe(false);
      const noteId = ulid(2);
      expect((await call(session, "staging_resolve", { id: noteId, decision: "accept" })).isError).toBe(false);

      const refused = await call(session, "note_retire", { id: noteId, reason: PROBE_REASON });

      expect(refused).toEqual({
        text: "Error: retire reason must be a single line free of control and invisible characters",
        isError: true,
      });
      expect(stagingFiles(session.corpus).filter((name) => name.endsWith(".retire.json"))).toEqual([]);
    },
    E2E_TIMEOUT_MS,
  );

  test(
    "remember refuses the probe tag and stages nothing",
    async () => {
      const session = await openSession();

      const refused = await call(session, "remember", {
        type: "decision",
        body: "a tagged decision that must not be staged",
        anchors: ["src/a.ts"],
        tags: [PROBE_TAG],
      });

      expect(refused).toEqual({
        text: "Error: tag must be a single line free of control and invisible characters",
        isError: true,
      });
      expect(stagingFiles(session.corpus)).toEqual([]);
    },
    E2E_TIMEOUT_MS,
  );
});

describe("text stored before the intake check reaches responses only as labels", () => {
  test(
    "staging_list and recall carry the labels of a legacy reason and tag and none of their raw characters",
    async () => {
      const session = await openSession();
      const noteId = ulid(30);
      const retireRequestId = ulid(31);
      const body = "ledger reconciliation runs in the nightly window";
      writeFileSync(
        join(session.corpus.notesDir, `${noteId}.md`),
        serializeNote({
          frontmatter: {
            id: noteId,
            type: "decision",
            anchors: ["src/a.ts"],
            tags: [PROBE_TAG],
            commit: session.headCommit,
            created: "2026-12-01T10:00:00.000Z",
          },
          body,
        }),
      );
      writeFileSync(
        join(session.corpus.stagingDir, `${retireRequestId}.retire.json`),
        JSON.stringify({ request_id: retireRequestId, target_id: noteId, reason: PROBE_REASON }) + "\n",
      );

      const listed = await call(session, "staging_list", {});
      const recalled = await call(session, "recall", { query: body, budget: 2000 });

      expect(listed.isError).toBe(false);
      expect(listed.text.split("\n")).toContain(`reason: ${PROBE_REASON_LABELLED}`);
      expectNoRawProbeCharacter(listed.text);
      expect(recalled.isError).toBe(false);
      const recalledLines = recalled.text.split("\n");
      expect(recalledLines).toContain(`id: ${noteId}`);
      expect(recalledLines).toContain(`tags: ${PROBE_TAG_LABELLED}`);
      expectNoRawProbeCharacter(recalled.text);
    },
    E2E_TIMEOUT_MS,
  );
});

describe("an anchor with invisible characters is refused on intake and labelled on the way out", () => {
  const ANCHOR_PROBLEM = "Error: anchor must be a single line free of control and invisible characters";
  const PROBE_ANCHOR = `src/a${LINE_SEPARATOR}b.ts`;
  const PROBE_ANCHOR_LABELLED = "src/a[U+2028]b.ts";

  function legacyNote(noteId: string, anchors: string[], headCommit: string): string {
    return serializeNote({
      frontmatter: { id: noteId, type: "decision", anchors, commit: headCommit, created: "2026-12-01T10:00:00.000Z" },
      body: `a decision ${noteId} anchored before anchors were checked`,
    });
  }

  test(
    "remember refuses the probe anchor and stages nothing",
    async () => {
      const session = await openSession();

      const refused = await call(session, "remember", {
        type: "decision",
        body: "an anchored decision that must not be staged",
        anchors: ["src/a.ts", PROBE_ANCHOR],
      });

      expect(refused).toEqual({ text: ANCHOR_PROBLEM, isError: true });
      expect(stagingFiles(session.corpus)).toEqual([]);
    },
    E2E_TIMEOUT_MS,
  );

  test(
    "map_put refuses an anchor with a direction override and the map stays empty",
    async () => {
      const session = await openSession();

      const refused = await call(session, "map_put", {
        kind: "domain",
        id: "billing",
        body: "Billing issues invoices.",
        anchors: [`src/a${RIGHT_TO_LEFT_OVERRIDE}b.ts`],
      });

      expect(refused).toEqual({ text: ANCHOR_PROBLEM, isError: true });
      expect(await call(session, "map_list", {})).toEqual({ text: "The project map is empty.", isError: false });
    },
    E2E_TIMEOUT_MS,
  );

  test(
    "staging_list, notes_list and map_list carry a legacy anchor as a label and none of its raw characters",
    async () => {
      const session = await openSession();
      const stagedId = ulid(40);
      const acceptedId = ulid(41);
      writeFileSync(join(session.corpus.stagingDir, `${stagedId}.md`), legacyNote(stagedId, [PROBE_ANCHOR], session.headCommit));
      writeFileSync(join(session.corpus.notesDir, `${acceptedId}.md`), legacyNote(acceptedId, [PROBE_ANCHOR], session.headCommit));
      writeMapSection(session.corpus, {
        frontmatter: { id: "billing", kind: "domain", anchors: [PROBE_ANCHOR], depends_on: [], terms: [], commit: "abc1234" },
        body: "Billing anchored before anchors were checked.",
      });

      const listed = await call(session, "staging_list", {});
      const shown = await call(session, "notes_list", { id: acceptedId });
      const mapped = await call(session, "map_list", { anchors: true });

      expect(listed.isError).toBe(false);
      const listedLines = listed.text.split("\n");
      expect(listedLines).toContain(`anchors: ${PROBE_ANCHOR_LABELLED} [missing]`);
      expect(listedLines.filter((line) => line.startsWith(`warning: anchor ${PROBE_ANCHOR_LABELLED} `)).length).toBe(1);
      expectNoRawProbeCharacter(listed.text);
      expect(shown.isError).toBe(false);
      expect(shown.text.split("\n")).toContain(`anchors: ${PROBE_ANCHOR_LABELLED}`);
      expectNoRawProbeCharacter(shown.text);
      expect(mapped).toEqual({ text: `billing [domain] commit abc1234 anchors: ${PROBE_ANCHOR_LABELLED}`, isError: false });
    },
    E2E_TIMEOUT_MS,
  );

  test(
    "anchor_repair echoes an old anchor the note lacks only as a label",
    async () => {
      const session = await openSession();
      const noteId = ulid(42);
      writeFileSync(join(session.corpus.notesDir, `${noteId}.md`), legacyNote(noteId, ["src/a.ts"], session.headCommit));

      const refused = await call(session, "anchor_repair", {
        id: noteId,
        old_anchor: `src/a${NEXT_LINE}b.ts`,
        new_anchor: "src/a.ts",
      });

      expect(refused).toEqual({ text: `Error: note ${noteId} does not anchor src/a[U+0085]b.ts`, isError: true });
    },
    E2E_TIMEOUT_MS,
  );
});

describe("a map section term with invisible characters is refused on intake and labelled on the way out", () => {
  const PROBE_TERM = `in${RIGHT_TO_LEFT_OVERRIDE}voice`;
  const PROBE_TERM_LABELLED = "in[U+202E]voice";
  const SECTION_BODY = "Billing issues invoices and reconciles the ledger.";

  test(
    "map_put refuses the probe term and the map stays empty",
    async () => {
      const session = await openSession();

      const refused = await call(session, "map_put", {
        kind: "domain",
        id: "billing",
        body: SECTION_BODY,
        anchors: ["src/a.ts"],
        terms: ["invoice", PROBE_TERM],
      });

      expect(refused).toEqual({
        text: "Error: term must be a single line free of control and invisible characters",
        isError: true,
      });
      expect(await call(session, "map_list", {})).toEqual({ text: "The project map is empty.", isError: false });
    },
    E2E_TIMEOUT_MS,
  );

  test(
    "map_list and recall carry a legacy term as a label, also from an index the previous engine built",
    async () => {
      const session = await openSession();
      writeMapSection(session.corpus, {
        frontmatter: {
          id: "billing",
          kind: "domain",
          anchors: ["src/a.ts"],
          depends_on: [],
          terms: [PROBE_TERM],
          commit: session.headCommit,
        },
        body: SECTION_BODY,
      });

      const shown = await call(session, "map_list", { id: "billing" });
      const recalled = await call(session, "recall", { query: SECTION_BODY, budget: 2000 });

      expect(shown.isError).toBe(false);
      expect(shown.text.split("\n")).toContain(`terms: ${PROBE_TERM_LABELLED}`);
      expectNoRawProbeCharacter(shown.text);
      expect(recalled.isError).toBe(false);
      const recalledLines = recalled.text.split("\n");
      expect(recalledLines).toContain("id: billing");
      expect(recalledLines).toContain(PROBE_TERM_LABELLED);
      expectNoRawProbeCharacter(recalled.text);

      // The index an engine before the term labels left behind: the section's FTS document carries the
      // raw term and the stamp is that engine's version.
      const previousEngineIndex = new Database(session.corpus.indexPath);
      previousEngineIndex.run("UPDATE map_fts SET body = ? WHERE id = ?", [`${SECTION_BODY}\n${PROBE_TERM}`, "billing"]);
      previousEngineIndex.run("UPDATE fts_format SET version = 1");
      previousEngineIndex.close();

      const recalledAgain = await call(session, "recall", { query: SECTION_BODY, budget: 2000 });

      expect(recalledAgain.isError).toBe(false);
      const recalledAgainLines = recalledAgain.text.split("\n");
      expect(recalledAgainLines).toContain("id: billing");
      expect(recalledAgainLines).toContain(PROBE_TERM_LABELLED);
      expectNoRawProbeCharacter(recalledAgain.text);
    },
    E2E_TIMEOUT_MS,
  );
});
