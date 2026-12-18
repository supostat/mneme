import { describe, expect, test } from "bun:test";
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
import { createServer } from "../src/mcp-server";
import { serializeNote } from "../src/note";

// The wire test of the response safety contract for free text, end to end on REAL modules behind
// the real MCP server: a retire reason and a tag carrying invisible characters are refused on
// intake, and a reason and a tag stored before that check existed reach staging_list and recall
// only as visible [U+XXXX] labels. The only stand-in is the embedder, and it is deterministic; the
// only seeds are the files an older engine could have left, written straight into the corpus.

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
      expect(recalledLines).toContain(PROBE_TAG_LABELLED);
      expectNoRawProbeCharacter(recalled.text);
    },
    E2E_TIMEOUT_MS,
  );
});
