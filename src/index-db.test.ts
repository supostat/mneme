import { test, expect, describe } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGit, initRepo } from "./git";
import { parseNote, serializeNote } from "./note";
import type { Note, NoteFrontmatter } from "./note";
import { FTS_DOCUMENT_VERSION, rebuild, dumpIndex, dumpMapIndex, dumpVectors, indexNeedsRebuild, nearestNeighbor, openReadOnlyDatabase } from "./index-db";
import type { RebuildDeps } from "./index-db";
import { mapLayoutOf } from "./corpus";
import { writeMapSection } from "./map/map-store";
import type { MapSection, MapSectionFrontmatter } from "./map/map-section";
import {
  HttpEmbeddingsClient,
  EMBEDDING_DIMENSION,
  EMBEDDING_MODEL,
  OLLAMA_BASE_URL,
  REBUILD_EMBED_ATTEMPTS,
  REBUILD_EMBED_TIMEOUT_MS,
} from "./embeddings";
import type { EmbedOptions, EmbeddingsClient } from "./embeddings";
import { EventWriter, readEvents } from "./events";
import { KNOWN_ELSEWHERE_PENALTY } from "./staleness";
import { readLiveCommitIdentities } from "./commit-identity";
import { isIndexMarkedStale, markIndexStale, readIndexStaleToken } from "./index-stale-marker";
import { isAppleSqlite } from "../tests/sqlite-build";

const fixedClock = () => new Date("2026-07-06T10:00:00.000Z");

interface RebuildBase {
  indexPath: string;
  notesDir: string;
  mapDir: string;
  commitIdentitiesDir: string;
  projectRoot: string;
  embeddings: EmbeddingsClient;
}

// Every rebuild() call needs an EventWriter (rebuild now emits a rebuild event) and a clock. This
// factory pairs a base with a fresh temp-dir writer + the fixed clock; a reused deps object keeps a
// stable writer across repeated rebuilds.
function rebuildDeps(base: RebuildBase): RebuildDeps {
  const eventsDir = mkdtempSync(join(tmpdir(), "mneme-index-events-"));
  const eventWriter = new EventWriter(eventsDir, { sessionId: "s-index", mnemeVersion: "0.1.0", clock: fixedClock });
  return { ...base, eventWriter, clock: fixedClock };
}

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

function ulid(n: number): string {
  const base = "01ARZ3NDEKTSV4RRFFQ69G5F";
  return base + CROCKFORD[Math.floor(n / 32) % 32]! + CROCKFORD[n % 32]!;
}

const baseFrontmatter: NoteFrontmatter = {
  id: ulid(0),
  type: "pattern",
  anchors: ["src/a.ts"],
  commit: "abc1234",
  created: "2026-07-06T10:00:00.000Z",
};

function note(overrides: Partial<NoteFrontmatter>, body: string): Note {
  return { frontmatter: { ...baseFrontmatter, ...overrides }, body };
}

function writeNote(notesDir: string, value: Note): void {
  writeFileSync(join(notesDir, `${value.frontmatter.id}.md`), serializeNote(value));
}

function makeCorpus(): { notesDir: string; mapDir: string; commitIdentitiesDir: string; indexPath: string } {
  const corpusDir = mkdtempSync(join(tmpdir(), "mneme-index-"));
  const notesDir = join(corpusDir, "notes");
  const mapDir = join(corpusDir, "map");
  mkdirSync(notesDir);
  mkdirSync(join(mapDir, "domains"), { recursive: true });
  mkdirSync(join(mapDir, "flows"));
  return { notesDir, mapDir, commitIdentitiesDir: join(corpusDir, "commit-identities"), indexPath: join(corpusDir, "index.db") };
}

async function buildProjectRepo(fileNames: string[]): Promise<{ projectRoot: string; commit: string }> {
  const projectRoot = mkdtempSync(join(tmpdir(), "mneme-proj-"));
  await initRepo(projectRoot);
  mkdirSync(join(projectRoot, "src"), { recursive: true });
  for (const name of fileNames) writeFileSync(join(projectRoot, name), `content of ${name}\n`);
  await runGit(projectRoot, ["add", "."]);
  const committed = await runGit(projectRoot, [
    "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "init",
  ]);
  if (committed.exitCode !== 0) throw new Error(committed.stderr);
  const commit = (await runGit(projectRoot, ["rev-parse", "HEAD"])).stdout.trim();
  return { projectRoot, commit };
}

interface EmbedLog {
  calls: string[][];
}

function offlineClient(): EmbeddingsClient {
  return {
    model: EMBEDDING_MODEL,
    embed: async (inputs) =>
      inputs.length === 0
        ? { available: true, embeddings: [], retries: 0 }
        : { available: false, embeddings: [], retries: 0 },
  };
}

function jitterClient(log: EmbedLog, model: string = EMBEDDING_MODEL): EmbeddingsClient {
  let generation = 0;
  return {
    model,
    embed: async (inputs) => {
      log.calls.push(inputs);
      if (inputs.length === 0) return { available: true, embeddings: [], retries: 0 };
      generation++;
      const embeddings = inputs.map((_text, index) => {
        const vector = new Float32Array(EMBEDDING_DIMENSION);
        for (let dimension = 0; dimension < EMBEDDING_DIMENSION; dimension++) {
          vector[dimension] = Math.sin(generation * 131 + index * 7 + dimension) * 0.01;
        }
        return vector;
      });
      return { available: true, embeddings, retries: 0 };
    },
  };
}

function configCount(indexPath: string): number {
  const db = new Database(indexPath, { readonly: true });
  try {
    const row = db.query("SELECT COUNT(*) AS count FROM index_config").get() as { count: number };
    return row.count;
  } finally {
    db.close();
  }
}

function stampedModel(indexPath: string): string | null {
  const db = new Database(indexPath, { readonly: true });
  try {
    const row = db.query("SELECT embedding_model FROM index_config").get() as { embedding_model: string } | null;
    return row === null ? null : row.embedding_model;
  } finally {
    db.close();
  }
}

async function probeOllama(): Promise<boolean> {
  try {
    const response = await fetch(`${OLLAMA_BASE_URL}/api/tags`, { signal: AbortSignal.timeout(1000) });
    return response.ok;
  } catch {
    return false;
  }
}

const OLLAMA_REACHABLE = await probeOllama();

describe("rebuild FTS and meta determinism", () => {
  test("two consecutive offline rebuilds produce byte-identical FTS and meta", async () => {
    const { projectRoot, commit } = await buildProjectRepo(["src/a.ts", "src/b.ts"]);
    const corpus = makeCorpus();
    writeNote(corpus.notesDir, note({ id: ulid(0), anchors: ["src/a.ts"], commit }, "payment ledger essence"));
    writeNote(corpus.notesDir, note({ id: ulid(1), anchors: ["src/b.ts"], commit }, "refund workflow essence"));
    const deps = rebuildDeps({ indexPath: corpus.indexPath, notesDir: corpus.notesDir, mapDir: corpus.mapDir, commitIdentitiesDir: corpus.commitIdentitiesDir, projectRoot, embeddings: offlineClient() });

    await rebuild(deps);
    const first = dumpIndex(corpus.indexPath);
    await rebuild(deps);
    const second = dumpIndex(corpus.indexPath);

    expect(second).toBe(first);
    expect(dumpVectors(corpus.indexPath)).toBe("[]");
    expect(configCount(corpus.indexPath)).toBe(0);
  });
});

interface NoteIndexRow {
  id: string;
  body: string;
  note_body: string;
  tags: string[];
}

function noteIndexRows(indexPath: string): NoteIndexRow[] {
  return JSON.parse(dumpIndex(indexPath)) as NoteIndexRow[];
}

function rowCount(indexPath: string, table: "note_bodies" | "note_tags"): number {
  const database = openReadOnlyDatabase(indexPath);
  try {
    return (database.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  } finally {
    database.close();
  }
}

describe("rebuild FTS document with tags", () => {
  test("tags are appended to the FTS document while note_bodies keeps the plain body and note_tags the tags in file order", async () => {
    const { projectRoot, commit } = await buildProjectRepo(["src/a.ts"]);
    const corpus = makeCorpus();
    writeNote(
      corpus.notesDir,
      note({ id: ulid(0), anchors: ["src/a.ts"], tags: ["MultiSelect", "lock ordering"], commit }, "plain body text"),
    );

    await rebuild(rebuildDeps({ indexPath: corpus.indexPath, notesDir: corpus.notesDir, mapDir: corpus.mapDir, commitIdentitiesDir: corpus.commitIdentitiesDir, projectRoot, embeddings: offlineClient() }));

    const rows = noteIndexRows(corpus.indexPath);
    expect(rows[0]!.body).toBe("plain body text\nMultiSelect\nlock ordering");
    expect(rows[0]!.note_body).toBe("plain body text");
    expect(rows[0]!.tags).toEqual(["MultiSelect", "lock ordering"]);
  });

  test("a multi-line body with trailing spaces lands in note_bodies exactly as the note file parses", async () => {
    const { projectRoot, commit } = await buildProjectRepo(["src/a.ts"]);
    const corpus = makeCorpus();
    const multiLine = note({ id: ulid(0), anchors: ["src/a.ts"], tags: ["ledger"], commit }, "first line  \n\n  indented second line \nlast line");
    writeNote(corpus.notesDir, multiLine);

    await rebuild(rebuildDeps({ ...corpus, projectRoot, embeddings: offlineClient() }));

    const fromFile = parseNote(readFileSync(join(corpus.notesDir, `${ulid(0)}.md`), "utf8")).body;
    expect(noteIndexRows(corpus.indexPath)[0]!.note_body).toBe(fromFile);
  });

  test("a note without tags writes its body and no row into note_tags", async () => {
    const { projectRoot, commit } = await buildProjectRepo(["src/a.ts"]);
    const corpus = makeCorpus();
    writeNote(corpus.notesDir, note({ id: ulid(0), anchors: ["src/a.ts"], commit }, "untagged body"));

    await rebuild(rebuildDeps({ ...corpus, projectRoot, embeddings: offlineClient() }));

    const rows = noteIndexRows(corpus.indexPath);
    expect(rows[0]!.note_body).toBe("untagged body");
    expect(rows[0]!.tags).toEqual([]);
    expect(rowCount(corpus.indexPath, "note_tags")).toBe(0);
  });

  test("a tag stored with a line separator enters the FTS document as a visible label and note_tags as the file holds it", async () => {
    const { projectRoot, commit } = await buildProjectRepo(["src/a.ts"]);
    const corpus = makeCorpus();
    const dirtyTag = `alpha${String.fromCodePoint(0x2028)}beta`;
    writeNote(corpus.notesDir, note({ id: ulid(0), anchors: ["src/a.ts"], tags: [dirtyTag], commit }, "plain body text"));

    await rebuild(rebuildDeps({ ...corpus, projectRoot, embeddings: offlineClient() }));

    const rows = noteIndexRows(corpus.indexPath);
    expect(rows[0]!.body).toBe("plain body text\nalpha[U+2028]beta");
    expect(rows[0]!.note_body).toBe("plain body text");
    expect(rows[0]!.tags).toEqual([dirtyTag]);
  });

  test("a note removed from notes/ leaves neither its body nor its tags behind, and two rebuilds dump equal", async () => {
    const { projectRoot, commit } = await buildProjectRepo(["src/a.ts"]);
    const corpus = makeCorpus();
    writeNote(corpus.notesDir, note({ id: ulid(0), anchors: ["src/a.ts"], tags: ["kept"], commit }, "kept body"));
    writeNote(corpus.notesDir, note({ id: ulid(1), anchors: ["src/a.ts"], tags: ["gone", "too"], commit }, "removed body"));
    const deps = rebuildDeps({ ...corpus, projectRoot, embeddings: offlineClient() });
    await rebuild(deps);
    expect(rowCount(corpus.indexPath, "note_bodies")).toBe(2);
    expect(rowCount(corpus.indexPath, "note_tags")).toBe(3);

    rmSync(join(corpus.notesDir, `${ulid(1)}.md`));
    await rebuild(deps);
    const first = dumpIndex(corpus.indexPath);
    await rebuild(deps);

    expect(dumpIndex(corpus.indexPath)).toBe(first);
    expect(noteIndexRows(corpus.indexPath).map((row) => row.id)).toEqual([ulid(0)]);
    expect(rowCount(corpus.indexPath, "note_bodies")).toBe(1);
    expect(rowCount(corpus.indexPath, "note_tags")).toBe(1);
  });
});

describe("rebuild supersede exclusion", () => {
  test("a superseded note is dropped, keeping only its successor", async () => {
    const corpus = makeCorpus();
    const projectRoot = mkdtempSync(join(tmpdir(), "mneme-norepo-"));
    writeNote(corpus.notesDir, note({ id: ulid(0) }, "original insight"));
    writeNote(corpus.notesDir, note({ id: ulid(1), supersedes: ulid(0) }, "revised insight"));
    await rebuild(rebuildDeps({ indexPath: corpus.indexPath, notesDir: corpus.notesDir, mapDir: corpus.mapDir, commitIdentitiesDir: corpus.commitIdentitiesDir, projectRoot, embeddings: offlineClient() }));

    const ids = (JSON.parse(dumpIndex(corpus.indexPath)) as Array<{ id: string }>).map((row) => row.id);
    expect(ids).toEqual([ulid(1)]);
  });

  test("a three-link supersede chain keeps only the final tip", async () => {
    const corpus = makeCorpus();
    const projectRoot = mkdtempSync(join(tmpdir(), "mneme-norepo-"));
    writeNote(corpus.notesDir, note({ id: ulid(0) }, "v1"));
    writeNote(corpus.notesDir, note({ id: ulid(1), supersedes: ulid(0) }, "v2"));
    writeNote(corpus.notesDir, note({ id: ulid(2), supersedes: ulid(1) }, "v3"));
    await rebuild(rebuildDeps({ indexPath: corpus.indexPath, notesDir: corpus.notesDir, mapDir: corpus.mapDir, commitIdentitiesDir: corpus.commitIdentitiesDir, projectRoot, embeddings: offlineClient() }));

    const ids = (JSON.parse(dumpIndex(corpus.indexPath)) as Array<{ id: string }>).map((row) => row.id);
    expect(ids).toEqual([ulid(2)]);
  });
});

describe("rebuild non-markdown filter", () => {
  test("non-markdown directory entries are ignored and only the .md note is indexed", async () => {
    const corpus = makeCorpus();
    const projectRoot = mkdtempSync(join(tmpdir(), "mneme-norepo-"));
    writeNote(corpus.notesDir, note({ id: ulid(0) }, "the only real note"));
    writeFileSync(join(corpus.notesDir, ".DS_Store"), "\0\0 binary junk not a note");
    writeFileSync(join(corpus.notesDir, "notes.txt"), "plain text that is not a note");

    await rebuild(rebuildDeps({ indexPath: corpus.indexPath, notesDir: corpus.notesDir, mapDir: corpus.mapDir, commitIdentitiesDir: corpus.commitIdentitiesDir, projectRoot, embeddings: offlineClient() }));

    const ids = (JSON.parse(dumpIndex(corpus.indexPath)) as Array<{ id: string }>).map((row) => row.id);
    expect(ids).toEqual([ulid(0)]);
  });
});

describe("rebuild empty corpus", () => {
  test("an empty notes directory yields empty dumps and exercises embed([]) without crashing", async () => {
    const corpus = makeCorpus();
    const projectRoot = mkdtempSync(join(tmpdir(), "mneme-norepo-"));
    const log: EmbedLog = { calls: [] };

    await rebuild(rebuildDeps({ indexPath: corpus.indexPath, notesDir: corpus.notesDir, mapDir: corpus.mapDir, commitIdentitiesDir: corpus.commitIdentitiesDir, projectRoot, embeddings: jitterClient(log) }));

    expect(dumpIndex(corpus.indexPath)).toBe("[]");
    expect(dumpVectors(corpus.indexPath)).toBe("[]");
    expect(configCount(corpus.indexPath)).toBe(0);
    expect(log.calls).toEqual([]);
  });
});

describe("rebuild corrupt index recovery", () => {
  test("a corrupt index.db is discarded and rebuild degrades to a clean from-scratch build", async () => {
    const corpus = makeCorpus();
    const projectRoot = mkdtempSync(join(tmpdir(), "mneme-norepo-"));
    writeNote(corpus.notesDir, note({ id: ulid(0) }, "durable note body"));
    const deps = rebuildDeps({ indexPath: corpus.indexPath, notesDir: corpus.notesDir, mapDir: corpus.mapDir, commitIdentitiesDir: corpus.commitIdentitiesDir, projectRoot, embeddings: offlineClient() });

    await rebuild(deps);
    const healthy = dumpIndex(corpus.indexPath);

    writeFileSync(corpus.indexPath, "not a sqlite database at all");
    // Sidecars left behind by whatever wrote the garbage go with it: a fresh file must not inherit
    // a stranger's -wal/-shm.
    const junk = "junk sidecar";
    for (const sidecar of sidecarPaths(corpus.indexPath)) writeFileSync(sidecar, junk);
    await expect(rebuild(deps)).resolves.toBeUndefined();

    expect(dumpIndex(corpus.indexPath)).toBe(healthy);
    const ids = (JSON.parse(dumpIndex(corpus.indexPath)) as Array<{ id: string }>).map((row) => row.id);
    expect(ids).toEqual([ulid(0)]);
    for (const sidecar of sidecarPaths(corpus.indexPath)) {
      expect(existsSync(sidecar) && statSync(sidecar).size === junk.length).toBe(false);
    }
  });

  test("an index with only half its tables is healed in place and rebuilt, not recreated", async () => {
    const corpus = makeCorpus();
    const projectRoot = mkdtempSync(join(tmpdir(), "mneme-norepo-"));
    writeNote(corpus.notesDir, note({ id: ulid(0) }, "durable note body"));
    const halfSchema = new Database(corpus.indexPath, { create: true });
    halfSchema.run("PRAGMA journal_mode = WAL");
    halfSchema.run("CREATE VIRTUAL TABLE fts USING fts5(id UNINDEXED, body, tokenize = 'porter unicode61')");
    halfSchema.run("CREATE TABLE meta (id TEXT PRIMARY KEY, type TEXT NOT NULL, staleness_boost REAL NOT NULL)");
    halfSchema.run("INSERT INTO meta(id, type, staleness_boost) VALUES ('stale-row', 'pattern', 0)");
    halfSchema.close();
    const inodeBefore = statSync(corpus.indexPath).ino;

    await rebuild(rebuildDeps({ indexPath: corpus.indexPath, notesDir: corpus.notesDir, mapDir: corpus.mapDir, commitIdentitiesDir: corpus.commitIdentitiesDir, projectRoot, embeddings: offlineClient() }));

    expect(statSync(corpus.indexPath).ino).toBe(inodeBefore);
    const ids = (JSON.parse(dumpIndex(corpus.indexPath)) as Array<{ id: string }>).map((row) => row.id);
    expect(ids).toEqual([ulid(0)]);
    expect(dumpVectors(corpus.indexPath)).toBe("[]");
    expect(configCount(corpus.indexPath)).toBe(0);
  });
});

describe("rebuild keeps the index file and its readers alive", () => {
  test("two rebuilds leave the inode untouched — the file is rewritten, never replaced", async () => {
    const corpus = makeCorpus();
    const projectRoot = mkdtempSync(join(tmpdir(), "mneme-norepo-"));
    writeNote(corpus.notesDir, note({ id: ulid(0) }, "first body"));
    const deps = rebuildDeps({ indexPath: corpus.indexPath, notesDir: corpus.notesDir, mapDir: corpus.mapDir, commitIdentitiesDir: corpus.commitIdentitiesDir, projectRoot, embeddings: offlineClient() });

    await rebuild(deps);
    const inode = statSync(corpus.indexPath).ino;
    writeNote(corpus.notesDir, note({ id: ulid(1) }, "second body"));
    await rebuild(deps);

    expect(statSync(corpus.indexPath).ino).toBe(inode);
    expect((JSON.parse(dumpIndex(corpus.indexPath)) as Array<{ id: string }>).length).toBe(2);
  });

  test("a reader connection opened before a rebuild keeps working and sees the new contents after it", async () => {
    const corpus = makeCorpus();
    const projectRoot = mkdtempSync(join(tmpdir(), "mneme-norepo-"));
    writeNote(corpus.notesDir, note({ id: ulid(0) }, "first body"));
    const deps = rebuildDeps({ indexPath: corpus.indexPath, notesDir: corpus.notesDir, mapDir: corpus.mapDir, commitIdentitiesDir: corpus.commitIdentitiesDir, projectRoot, embeddings: offlineClient() });
    await rebuild(deps);
    const reader = openReadOnlyDatabase(corpus.indexPath);
    const countNotes = () => (reader.query("SELECT COUNT(*) AS count FROM meta").get() as { count: number }).count;
    try {
      expect(countNotes()).toBe(1);
      writeNote(corpus.notesDir, note({ id: ulid(1) }, "second body"));

      await rebuild(deps);

      expect(countNotes()).toBe(2);
      expect((reader.query("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check).toBe("ok");
    } finally {
      reader.close();
    }
  });

  test("a reader inside an open transaction keeps its snapshot across a rebuild and moves on after commit", async () => {
    const corpus = makeCorpus();
    const projectRoot = mkdtempSync(join(tmpdir(), "mneme-norepo-"));
    writeNote(corpus.notesDir, note({ id: ulid(0) }, "first body"));
    const deps = rebuildDeps({ indexPath: corpus.indexPath, notesDir: corpus.notesDir, mapDir: corpus.mapDir, commitIdentitiesDir: corpus.commitIdentitiesDir, projectRoot, embeddings: offlineClient() });
    await rebuild(deps);
    const reader = openReadOnlyDatabase(corpus.indexPath);
    const countNotes = () => (reader.query("SELECT COUNT(*) AS count FROM meta").get() as { count: number }).count;
    try {
      reader.run("BEGIN");
      expect(countNotes()).toBe(1);
      writeNote(corpus.notesDir, note({ id: ulid(1) }, "second body"));

      await rebuild(deps);

      expect(countNotes()).toBe(1);
      reader.run("COMMIT");
      expect(countNotes()).toBe(2);
    } finally {
      reader.close();
    }
  });
});

describe("rebuild content-hash embedding cache", () => {
  test("a re-run without deletion reuses cached vectors byte-for-byte and re-embeds nothing", async () => {
    const { projectRoot, commit } = await buildProjectRepo(["src/a.ts", "src/b.ts"]);
    const corpus = makeCorpus();
    writeNote(corpus.notesDir, note({ id: ulid(0), anchors: ["src/a.ts"], commit }, "alpha body"));
    writeNote(corpus.notesDir, note({ id: ulid(1), anchors: ["src/b.ts"], commit }, "beta body"));
    const log: EmbedLog = { calls: [] };
    const embeddings = jitterClient(log);
    const deps = rebuildDeps({ indexPath: corpus.indexPath, notesDir: corpus.notesDir, mapDir: corpus.mapDir, commitIdentitiesDir: corpus.commitIdentitiesDir, projectRoot, embeddings });

    await rebuild(deps);
    const first = dumpVectors(corpus.indexPath);
    log.calls = [];
    await rebuild(deps);
    const second = dumpVectors(corpus.indexPath);

    expect(second).toBe(first);
    expect(log.calls).toEqual([]);
    expect(configCount(corpus.indexPath)).toBe(1);
  });

  test("a shared body across two notes writes two vec rows with identical bytes", async () => {
    const { projectRoot, commit } = await buildProjectRepo(["src/a.ts", "src/b.ts"]);
    const corpus = makeCorpus();
    writeNote(corpus.notesDir, note({ id: ulid(0), anchors: ["src/a.ts"], commit }, "shared body text"));
    writeNote(corpus.notesDir, note({ id: ulid(1), anchors: ["src/b.ts"], commit }, "shared body text"));
    const log: EmbedLog = { calls: [] };

    await rebuild(rebuildDeps({ indexPath: corpus.indexPath, notesDir: corpus.notesDir, mapDir: corpus.mapDir, commitIdentitiesDir: corpus.commitIdentitiesDir, projectRoot, embeddings: jitterClient(log) }));

    const rows = JSON.parse(dumpVectors(corpus.indexPath)) as Array<{ content_hash: string; embedding: string }>;
    expect(rows.length).toBe(2);
    expect(rows[0]!.content_hash).toBe(rows[1]!.content_hash);
    expect(rows[0]!.embedding).toBe(rows[1]!.embedding);
    expect(log.calls[0]).toEqual(["shared body text"]);
  });

  test("adding tags to an unchanged body re-embeds nothing and keeps vector bytes identical", async () => {
    const { projectRoot, commit } = await buildProjectRepo(["src/a.ts"]);
    const corpus = makeCorpus();
    writeNote(corpus.notesDir, note({ id: ulid(0), anchors: ["src/a.ts"], commit }, "alpha body"));
    const log: EmbedLog = { calls: [] };
    const deps = rebuildDeps({ indexPath: corpus.indexPath, notesDir: corpus.notesDir, mapDir: corpus.mapDir, commitIdentitiesDir: corpus.commitIdentitiesDir, projectRoot, embeddings: jitterClient(log) });

    await rebuild(deps);
    const first = dumpVectors(corpus.indexPath);
    writeNote(corpus.notesDir, note({ id: ulid(0), anchors: ["src/a.ts"], tags: ["soft-delete"], commit }, "alpha body"));
    log.calls = [];
    await rebuild(deps);

    // The vector/dedup key is the pure body: tags change the FTS document, never the embedding.
    expect(dumpVectors(corpus.indexPath)).toBe(first);
    expect(log.calls).toEqual([]);
  });

  test("a changed embedding model forces a full re-embed", async () => {
    const { projectRoot, commit } = await buildProjectRepo(["src/a.ts", "src/b.ts"]);
    const corpus = makeCorpus();
    writeNote(corpus.notesDir, note({ id: ulid(0), anchors: ["src/a.ts"], commit }, "alpha body"));
    writeNote(corpus.notesDir, note({ id: ulid(1), anchors: ["src/b.ts"], commit }, "beta body"));
    const log: EmbedLog = { calls: [] };
    const deps = rebuildDeps({ indexPath: corpus.indexPath, notesDir: corpus.notesDir, mapDir: corpus.mapDir, commitIdentitiesDir: corpus.commitIdentitiesDir, projectRoot, embeddings: jitterClient(log) });

    await rebuild(deps);
    const tamper = new Database(corpus.indexPath);
    tamper.run("UPDATE index_config SET embedding_model = 'a-different-model'");
    tamper.close();
    log.calls = [];
    await rebuild(deps);

    expect(log.calls.flat().sort()).toEqual(["alpha body", "beta body"]);
  });

  test("a client announcing a different model than the index stamp forces a full re-embed and restamps", async () => {
    const { projectRoot, commit } = await buildProjectRepo(["src/a.ts", "src/b.ts"]);
    const corpus = makeCorpus();
    writeNote(corpus.notesDir, note({ id: ulid(0), anchors: ["src/a.ts"], commit }, "alpha body"));
    writeNote(corpus.notesDir, note({ id: ulid(1), anchors: ["src/b.ts"], commit }, "beta body"));
    const log: EmbedLog = { calls: [] };
    const base = { indexPath: corpus.indexPath, notesDir: corpus.notesDir, mapDir: corpus.mapDir, commitIdentitiesDir: corpus.commitIdentitiesDir, projectRoot };

    await rebuild(rebuildDeps({ ...base, embeddings: jitterClient(log, "model-a") }));
    expect(stampedModel(corpus.indexPath)).toBe("model-a");
    log.calls = [];
    await rebuild(rebuildDeps({ ...base, embeddings: jitterClient(log, "model-b") }));

    expect(log.calls.flat().sort()).toEqual(["alpha body", "beta body"]);
    expect(stampedModel(corpus.indexPath)).toBe("model-b");
  });
});

// A client that answers every chunk until the Nth call, which it reports unavailable — the shape of
// an embedder that dies (or times out) mid-rebuild.
function failingOnCallClient(log: EmbedLog, failingCall: number): EmbeddingsClient {
  const healthy = jitterClient(log);
  let calls = 0;
  return {
    model: EMBEDDING_MODEL,
    embed: async (inputs, options) => {
      calls += 1;
      if (calls === failingCall) {
        log.calls.push(inputs);
        return { available: false, embeddings: [], retries: 1 };
      }
      return healthy.embed(inputs, options);
    },
  };
}

function bodyOf(index: number): string {
  return `distinct note body number ${index}`;
}

async function fortyNoteCorpus(): Promise<{ corpus: ReturnType<typeof makeCorpus>; projectRoot: string }> {
  const { projectRoot, commit } = await buildProjectRepo(["src/a.ts"]);
  const corpus = makeCorpus();
  for (let index = 0; index < 40; index++) {
    writeNote(corpus.notesDir, note({ id: ulid(index), anchors: ["src/a.ts"], commit }, bodyOf(index)));
  }
  return { corpus, projectRoot };
}

describe("rebuild embeds in chunks and keeps what it got", () => {
  test("bodies go to the embedder in chunks of REBUILD_EMBED_CHUNK_SIZE with the rebuild timeout and attempts", async () => {
    const { corpus, projectRoot } = await fortyNoteCorpus();
    const seen: Array<{ inputs: string[]; options: EmbedOptions | undefined }> = [];
    const healthy = jitterClient({ calls: [] });
    const recording: EmbeddingsClient = {
      model: EMBEDDING_MODEL,
      embed: async (inputs, options) => {
        seen.push({ inputs, options });
        return healthy.embed(inputs, options);
      },
    };

    await rebuild(rebuildDeps({ indexPath: corpus.indexPath, notesDir: corpus.notesDir, mapDir: corpus.mapDir, commitIdentitiesDir: corpus.commitIdentitiesDir, projectRoot, embeddings: recording }));

    expect(seen.map((call) => call.inputs.length)).toEqual([16, 16, 8]);
    expect(seen.map((call) => call.options)).toEqual(
      seen.map(() => ({ timeoutMs: REBUILD_EMBED_TIMEOUT_MS, attempts: REBUILD_EMBED_ATTEMPTS })),
    );
    expect(seen.flatMap((call) => call.inputs)).toEqual(Array.from({ length: 40 }, (_, index) => bodyOf(index)));
    expect(JSON.parse(dumpVectors(corpus.indexPath))).toHaveLength(40);
  });

  test("a chunk the embedder cannot answer ends the pass: the first chunk is kept, later chunks are never asked for", async () => {
    const { corpus, projectRoot } = await fortyNoteCorpus();
    const log: EmbedLog = { calls: [] };

    await rebuild(rebuildDeps({ indexPath: corpus.indexPath, notesDir: corpus.notesDir, mapDir: corpus.mapDir, commitIdentitiesDir: corpus.commitIdentitiesDir, projectRoot, embeddings: failingOnCallClient(log, 2) }));

    expect(log.calls.map((call) => call.length)).toEqual([16, 16]);
    const rows = JSON.parse(dumpVectors(corpus.indexPath)) as Array<{ id: string }>;
    expect(rows.map((row) => row.id)).toEqual(Array.from({ length: 16 }, (_, index) => ulid(index)));
    expect(configCount(corpus.indexPath)).toBe(1);
  });

  test("the next rebuild after a partial one only asks for the bodies that still lack a vector", async () => {
    const { corpus, projectRoot } = await fortyNoteCorpus();
    const base = { indexPath: corpus.indexPath, notesDir: corpus.notesDir, mapDir: corpus.mapDir, commitIdentitiesDir: corpus.commitIdentitiesDir, projectRoot };
    await rebuild(rebuildDeps({ ...base, embeddings: failingOnCallClient({ calls: [] }, 2) }));
    const firstSixteen = (JSON.parse(dumpVectors(corpus.indexPath)) as Array<{ id: string; embedding: string }>).map(
      (row) => row.embedding,
    );
    const log: EmbedLog = { calls: [] };

    await rebuild(rebuildDeps({ ...base, embeddings: jitterClient(log) }));

    expect(log.calls.map((call) => call.length)).toEqual([16, 8]);
    expect(log.calls.flat()).toEqual(Array.from({ length: 24 }, (_, index) => bodyOf(index + 16)));
    const rows = JSON.parse(dumpVectors(corpus.indexPath)) as Array<{ id: string; embedding: string }>;
    expect(rows).toHaveLength(40);
    // The sixteen vectors from the partial pass survive byte for byte — they came from the cache.
    expect(rows.slice(0, 16).map((row) => row.embedding)).toEqual(firstSixteen);
  });

  test("an embedder that fails on the very first chunk writes no vectors and no model stamp", async () => {
    const { corpus, projectRoot } = await fortyNoteCorpus();
    const log: EmbedLog = { calls: [] };

    await rebuild(rebuildDeps({ indexPath: corpus.indexPath, notesDir: corpus.notesDir, mapDir: corpus.mapDir, commitIdentitiesDir: corpus.commitIdentitiesDir, projectRoot, embeddings: failingOnCallClient(log, 1) }));

    expect(log.calls.map((call) => call.length)).toEqual([16]);
    expect(dumpVectors(corpus.indexPath)).toBe("[]");
    expect(configCount(corpus.indexPath)).toBe(0);
  });
});

function vectorFrom(components: number[]): Float32Array {
  const vector = new Float32Array(EMBEDDING_DIMENSION);
  components.forEach((value, index) => {
    vector[index] = value;
  });
  return vector;
}

function keyedVectorClient(byBody: Map<string, number[]>): EmbeddingsClient {
  return {
    model: EMBEDDING_MODEL,
    embed: async (inputs) => {
      if (inputs.length === 0) return { available: true, embeddings: [], retries: 0 };
      return {
        available: true,
        embeddings: inputs.map((body) => {
          const components = byBody.get(body);
          if (components === undefined) throw new Error(`no vector for body: ${body}`);
          return vectorFrom(components);
        }),
        retries: 0,
      };
    },
  };
}

describe("rebuild telemetry event", () => {
  test("emits a rebuild event with per-note staleness, dead anchors, and ollama availability", async () => {
    const { projectRoot, commit } = await buildProjectRepo(["src/a.ts"]);
    const corpus = makeCorpus();
    // bugfix notes so the dead anchor still sinks: pattern staleness is now pinned to 0 and would
    // erase the -1 this test exercises.
    writeNote(corpus.notesDir, note({ id: ulid(0), type: "bugfix", anchors: ["src/a.ts"], commit }, "alpha body"));
    writeNote(corpus.notesDir, note({ id: ulid(1), type: "bugfix", anchors: ["src/gone.ts"], commit }, "beta body"));
    const eventsDir = mkdtempSync(join(tmpdir(), "mneme-index-events-"));
    const eventWriter = new EventWriter(eventsDir, { sessionId: "s-index", mnemeVersion: "0.1.0", clock: fixedClock });
    const embeddings = keyedVectorClient(new Map([["alpha body", [1, 0]], ["beta body", [0, 1]]]));

    await rebuild({ indexPath: corpus.indexPath, notesDir: corpus.notesDir, mapDir: corpus.mapDir, commitIdentitiesDir: corpus.commitIdentitiesDir, projectRoot, embeddings, eventWriter, clock: fixedClock });

    const events = readEvents(eventsDir).filter((event) => event.type === "rebuild");
    expect(events.length).toBe(1);
    const emitted = events[0]!;
    expect(emitted.notes_n).toBe(2);
    expect(emitted.dead_anchors_n).toBe(1);
    expect(emitted.staleness).toEqual([0, -1]);
    expect(emitted.embedded_n).toBe(2);
    expect(emitted.duration_ms).toBe(0);
    const ollama = emitted.ollama as { available: boolean; retries: number };
    expect(ollama.available).toBe(true);
    expect(ollama.retries).toBe(0);
  });

  test("a pattern note is pinned to staleness 0 on a dead anchor while a bugfix twin still sinks to -1", async () => {
    const { projectRoot, commit } = await buildProjectRepo(["src/a.ts"]);
    const corpus = makeCorpus();
    // Both notes carry the SAME dead anchor (src/gone.ts is untracked). The pattern must read 0 and
    // stay out of dead_anchors_n; the bugfix must read -1 and be counted — the whole point of the gate.
    writeNote(corpus.notesDir, note({ id: ulid(0), type: "pattern", anchors: ["src/gone.ts"], commit }, "pattern body"));
    writeNote(corpus.notesDir, note({ id: ulid(1), type: "bugfix", anchors: ["src/gone.ts"], commit }, "bugfix body"));
    const eventsDir = mkdtempSync(join(tmpdir(), "mneme-index-pattern-events-"));
    const eventWriter = new EventWriter(eventsDir, { sessionId: "s-index-pattern", mnemeVersion: "0.1.0", clock: fixedClock });
    const embeddings = keyedVectorClient(new Map([["pattern body", [1, 0]], ["bugfix body", [0, 1]]]));

    await rebuild({ indexPath: corpus.indexPath, notesDir: corpus.notesDir, mapDir: corpus.mapDir, commitIdentitiesDir: corpus.commitIdentitiesDir, projectRoot, embeddings, eventWriter, clock: fixedClock });

    const emitted = readEvents(eventsDir).filter((event) => event.type === "rebuild")[0]!;
    // staleness[] follows note (id-sorted) order: pattern ulid(0) first, bugfix ulid(1) second.
    expect(emitted.staleness).toEqual([0, -1]);
    expect(emitted.dead_anchors_n).toBe(1);
  });

  test("an antipattern is pinned to staleness 0 on a dead anchor while a bugfix twin still sinks to -1", async () => {
    const { projectRoot, commit } = await buildProjectRepo(["src/a.ts"]);
    const corpus = makeCorpus();
    // The same discriminating pair as the pattern gate: both notes carry the SAME dead anchor. The
    // antipattern must read 0 and stay out of dead_anchors_n (example rot is not decay for a
    // generalized "don't do this"); the bugfix must read -1 and be counted.
    writeNote(corpus.notesDir, note({ id: ulid(0), type: "antipattern", anchors: ["src/gone.ts"], commit }, "antipattern body"));
    writeNote(corpus.notesDir, note({ id: ulid(1), type: "bugfix", anchors: ["src/gone.ts"], commit }, "bugfix body"));
    const eventsDir = mkdtempSync(join(tmpdir(), "mneme-index-antipattern-events-"));
    const eventWriter = new EventWriter(eventsDir, { sessionId: "s-index-antipattern", mnemeVersion: "0.1.0", clock: fixedClock });
    const embeddings = keyedVectorClient(new Map([["antipattern body", [1, 0]], ["bugfix body", [0, 1]]]));

    await rebuild({ indexPath: corpus.indexPath, notesDir: corpus.notesDir, mapDir: corpus.mapDir, commitIdentitiesDir: corpus.commitIdentitiesDir, projectRoot, embeddings, eventWriter, clock: fixedClock });

    const emitted = readEvents(eventsDir).filter((event) => event.type === "rebuild")[0]!;
    expect(emitted.staleness).toEqual([0, -1]);
    expect(emitted.dead_anchors_n).toBe(1);
  });

  test("a tags-only decision is pinned to staleness 0 while a concept-anchor bugfix twin sinks to -1", async () => {
    const { projectRoot, commit } = await buildProjectRepo(["src/a.ts"]);
    const corpus = makeCorpus();
    // Same knowledge, two spellings: the tags-only note has no code address to go stale (and an
    // empty anchors array must never reach Math.min()); the concept-in-anchors twin keeps the sink.
    writeNote(corpus.notesDir, note({ id: ulid(0), type: "decision", anchors: [], tags: ["soft-delete"], commit }, "tagged concept body"));
    writeNote(corpus.notesDir, note({ id: ulid(1), type: "bugfix", anchors: ["soft-delete"], commit }, "concept anchor body"));
    const eventsDir = mkdtempSync(join(tmpdir(), "mneme-index-tags-events-"));
    const eventWriter = new EventWriter(eventsDir, { sessionId: "s-index-tags", mnemeVersion: "0.1.0", clock: fixedClock });
    const embeddings = keyedVectorClient(new Map([["tagged concept body", [1, 0]], ["concept anchor body", [0, 1]]]));

    await rebuild({ indexPath: corpus.indexPath, notesDir: corpus.notesDir, mapDir: corpus.mapDir, commitIdentitiesDir: corpus.commitIdentitiesDir, projectRoot, embeddings, eventWriter, clock: fixedClock });

    const emitted = readEvents(eventsDir).filter((event) => event.type === "rebuild")[0]!;
    expect(emitted.staleness).toEqual([0, -1]);
    expect(emitted.dead_anchors_n).toBe(1);
  });

  test("an offline embeddings client yields zero embedded notes and unavailable ollama", async () => {
    const corpus = makeCorpus();
    const projectRoot = mkdtempSync(join(tmpdir(), "mneme-norepo-"));
    writeNote(corpus.notesDir, note({ id: ulid(0) }, "alpha body"));
    writeNote(corpus.notesDir, note({ id: ulid(1) }, "beta body"));
    const eventsDir = mkdtempSync(join(tmpdir(), "mneme-index-events-"));
    const eventWriter = new EventWriter(eventsDir, { sessionId: "s-index", mnemeVersion: "0.1.0", clock: fixedClock });

    await rebuild({ indexPath: corpus.indexPath, notesDir: corpus.notesDir, mapDir: corpus.mapDir, commitIdentitiesDir: corpus.commitIdentitiesDir, projectRoot, embeddings: offlineClient(), eventWriter, clock: fixedClock });

    const events = readEvents(eventsDir).filter((event) => event.type === "rebuild");
    expect(events.length).toBe(1);
    const emitted = events[0]!;
    expect(emitted.notes_n).toBe(2);
    expect(emitted.embedded_n).toBe(0);
    expect(emitted.bodies_n).toBe(2);
    expect(emitted.chunks_n).toBe(1);
    expect(emitted.chunks_ok_n).toBe(0);
    expect((emitted.ollama as { available: boolean; retries: number }).available).toBe(false);
  });

  test("a partial rebuild records how many chunks were asked for and answered; the completing rebuild records the remainder", async () => {
    const { corpus, projectRoot } = await fortyNoteCorpus();
    const eventsDir = mkdtempSync(join(tmpdir(), "mneme-index-events-"));
    const eventWriter = new EventWriter(eventsDir, { sessionId: "s-index", mnemeVersion: "0.1.0", clock: fixedClock });
    const base = { indexPath: corpus.indexPath, notesDir: corpus.notesDir, mapDir: corpus.mapDir, commitIdentitiesDir: corpus.commitIdentitiesDir, projectRoot, eventWriter, clock: fixedClock };

    await rebuild({ ...base, embeddings: failingOnCallClient({ calls: [] }, 2) });
    await rebuild({ ...base, embeddings: jitterClient({ calls: [] }) });

    const [partial, completing] = readEvents(eventsDir).filter((event) => event.type === "rebuild");
    expect(partial).toMatchObject({ notes_n: 40, bodies_n: 40, chunks_n: 3, chunks_ok_n: 1, embedded_n: 16 });
    expect((partial!.ollama as { available: boolean; retries: number })).toEqual({ available: false, retries: 1 });
    expect(completing).toMatchObject({ notes_n: 40, bodies_n: 24, chunks_n: 2, chunks_ok_n: 2, embedded_n: 40 });
    expect((completing!.ollama as { available: boolean; retries: number })).toEqual({ available: true, retries: 0 });
  });

  test("a rebuild with every vector cached asks for nothing and reports zero chunks as available", async () => {
    const { corpus, projectRoot } = await fortyNoteCorpus();
    const eventsDir = mkdtempSync(join(tmpdir(), "mneme-index-events-"));
    const eventWriter = new EventWriter(eventsDir, { sessionId: "s-index", mnemeVersion: "0.1.0", clock: fixedClock });
    const deps = { indexPath: corpus.indexPath, notesDir: corpus.notesDir, mapDir: corpus.mapDir, commitIdentitiesDir: corpus.commitIdentitiesDir, projectRoot, eventWriter, clock: fixedClock, embeddings: jitterClient({ calls: [] }) };

    await rebuild(deps);
    await rebuild(deps);

    const [, cached] = readEvents(eventsDir).filter((event) => event.type === "rebuild");
    expect(cached).toMatchObject({ bodies_n: 0, chunks_n: 0, chunks_ok_n: 0, embedded_n: 40 });
    expect((cached!.ollama as { available: boolean; retries: number }).available).toBe(true);
  });
});

describe("nearestNeighbor", () => {
  test("returns the note whose stored vector is closest by cosine", async () => {
    const corpus = makeCorpus();
    const projectRoot = mkdtempSync(join(tmpdir(), "mneme-norepo-"));
    writeNote(corpus.notesDir, note({ id: ulid(0) }, "alpha body"));
    writeNote(corpus.notesDir, note({ id: ulid(1) }, "beta body"));
    const client = keyedVectorClient(new Map([["alpha body", [1, 0]], ["beta body", [0, 1]]]));
    await rebuild(rebuildDeps({ indexPath: corpus.indexPath, notesDir: corpus.notesDir, mapDir: corpus.mapDir, commitIdentitiesDir: corpus.commitIdentitiesDir, projectRoot, embeddings: client }));

    const result = nearestNeighbor(corpus.indexPath, vectorFrom([0.9, 0.1]));

    expect(result?.id).toBe(ulid(0));
    expect(result!.similarity).toBeGreaterThan(0.9);
  });

  test("breaks ties on equal similarity by ascending id", async () => {
    const corpus = makeCorpus();
    const projectRoot = mkdtempSync(join(tmpdir(), "mneme-norepo-"));
    writeNote(corpus.notesDir, note({ id: ulid(1) }, "shared body"));
    writeNote(corpus.notesDir, note({ id: ulid(0) }, "shared body"));
    const client = keyedVectorClient(new Map([["shared body", [1, 1]]]));
    await rebuild(rebuildDeps({ indexPath: corpus.indexPath, notesDir: corpus.notesDir, mapDir: corpus.mapDir, commitIdentitiesDir: corpus.commitIdentitiesDir, projectRoot, embeddings: client }));

    const result = nearestNeighbor(corpus.indexPath, vectorFrom([1, 1]));

    expect(result?.id).toBe(ulid(0));
  });

  test("returns undefined for a missing index path", () => {
    expect(nearestNeighbor(join(tmpdir(), "mneme-absent-index.db"), vectorFrom([1, 0]))).toBeUndefined();
  });

  test("returns undefined when the vector table holds zero rows", async () => {
    const corpus = makeCorpus();
    const projectRoot = mkdtempSync(join(tmpdir(), "mneme-norepo-"));
    writeNote(corpus.notesDir, note({ id: ulid(0) }, "no vectors stored offline"));
    await rebuild(rebuildDeps({ indexPath: corpus.indexPath, notesDir: corpus.notesDir, mapDir: corpus.mapDir, commitIdentitiesDir: corpus.commitIdentitiesDir, projectRoot, embeddings: offlineClient() }));

    expect(nearestNeighbor(corpus.indexPath, vectorFrom([1, 0]))).toBeUndefined();
  });
});

describe("rebuild with real Ollama", () => {
  test.skipIf(!OLLAMA_REACHABLE)(
    "cache reuse across a re-run is byte-identical with the live model",
    async () => {
      const { projectRoot, commit } = await buildProjectRepo(["src/a.ts"]);
      const corpus = makeCorpus();
      writeNote(corpus.notesDir, note({ id: ulid(0), anchors: ["src/a.ts"], commit }, "durable ollama vector body"));
      const deps = rebuildDeps({
        indexPath: corpus.indexPath,
        notesDir: corpus.notesDir, mapDir: corpus.mapDir, commitIdentitiesDir: corpus.commitIdentitiesDir,
        projectRoot,
        embeddings: new HttpEmbeddingsClient(),
      });

      await rebuild(deps);
      const first = dumpVectors(corpus.indexPath);
      await rebuild(deps);
      const second = dumpVectors(corpus.indexPath);

      expect(first).not.toBe("[]");
      expect(second).toBe(first);
    },
  );
});

// Apple SQLite keeps a WAL database's -wal/-shm sidecars on close AND refuses a readonly open
// without them; the upstream build (CI's ubuntu bun) lets a readonly reader recreate them, so the
// sidecar scenario below passes there WITHOUT the fix — it is skipped by name rather than left green
// for the wrong reason.
const APPLE_SQLITE = isAppleSqlite();

function sidecarPaths(indexPath: string): string[] {
  return [`${indexPath}-wal`, `${indexPath}-shm`];
}

function metaCount(db: Database): number {
  const row = db.query("SELECT COUNT(*) AS count FROM meta").get() as { count: number };
  return row.count;
}

function sqliteErrorCode(action: () => void): string | undefined {
  try {
    action();
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

describe("openReadOnlyDatabase", () => {
  test("a missing index throws and is NOT created (the absent file stays the rebuild signal)", () => {
    const corpus = makeCorpus();

    expect(() => openReadOnlyDatabase(corpus.indexPath)).toThrow();
    expect(existsSync(corpus.indexPath)).toBe(false);
  });

  test("a write through the reader connection is refused with SQLITE_READONLY", async () => {
    const { projectRoot } = await buildProjectRepo(["src/a.ts"]);
    const corpus = makeCorpus();
    writeNote(corpus.notesDir, note({ id: ulid(0) }, "reader must not write"));
    await rebuild(rebuildDeps({ indexPath: corpus.indexPath, notesDir: corpus.notesDir, mapDir: corpus.mapDir, commitIdentitiesDir: corpus.commitIdentitiesDir, projectRoot, embeddings: offlineClient() }));

    const db = openReadOnlyDatabase(corpus.indexPath);
    try {
      const rowsBefore = metaCount(db);
      expect(sqliteErrorCode(() => db.run("INSERT INTO meta (id, type, staleness_boost) VALUES ('rogue', 'pattern', 0)"))).toBe("SQLITE_READONLY");
      expect(sqliteErrorCode(() => db.run("CREATE TABLE rogue (id INTEGER)"))).toBe("SQLITE_READONLY");
      expect(metaCount(db)).toBe(rowsBefore);
      expect(rowsBefore).toBe(1);
    } finally {
      db.close();
    }
  });

  test.skipIf(!APPLE_SQLITE)(
    "opens a WAL index whose -wal/-shm sidecars were removed (Apple SQLite only: the upstream build recreates them for readonly readers, so this passes there without the fix)",
    async () => {
      const { projectRoot } = await buildProjectRepo(["src/a.ts"]);
      const corpus = makeCorpus();
      writeNote(corpus.notesDir, note({ id: ulid(0) }, "survives a sidecar wipe"));
      await rebuild(rebuildDeps({ indexPath: corpus.indexPath, notesDir: corpus.notesDir, mapDir: corpus.mapDir, commitIdentitiesDir: corpus.commitIdentitiesDir, projectRoot, embeddings: offlineClient() }));
      for (const sidecar of sidecarPaths(corpus.indexPath)) rmSync(sidecar, { force: true });
      expect(sidecarPaths(corpus.indexPath).some((path) => existsSync(path))).toBe(false);

      // Control: the readonly flag the readers used to pass cannot read this file. The constructor
      // itself succeeds (SQLite opens lazily); the refusal lands on the first statement.
      const legacyReader = new Database(corpus.indexPath, { readonly: true });
      try {
        expect(sqliteErrorCode(() => legacyReader.query("SELECT COUNT(*) AS count FROM meta").get())).toBe(
          "SQLITE_CANTOPEN",
        );
      } finally {
        legacyReader.close();
      }

      const db = openReadOnlyDatabase(corpus.indexPath);
      try {
        const row = db.query("SELECT COUNT(*) AS count FROM meta").get() as { count: number };
        expect(row.count).toBe(1);
      } finally {
        db.close();
      }
    },
  );
});

describe("rebuild indexes map sections beside the notes", () => {
  const sectionBase: MapSectionFrontmatter = {
    id: "alpha",
    kind: "domain",
    anchors: [],
    depends_on: [],
    terms: [],
    commit: "abc1234",
  };

  function section(overrides: Partial<MapSectionFrontmatter>, body: string): MapSection {
    return { frontmatter: { ...sectionBase, ...overrides }, body };
  }

  function writeSection(mapDir: string, value: MapSection): void {
    writeMapSection(mapLayoutOf(mapDir), value);
  }

  function countRows(indexPath: string, table: string): number {
    const db = openReadOnlyDatabase(indexPath);
    try {
      return (db.query(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count;
    } finally {
      db.close();
    }
  }

  test("two rebuilds give byte-identical map tables; links follow the shared anchor across note types but never a retired note", async () => {
    const { projectRoot, commit } = await buildProjectRepo(["src/a.ts", "src/b.ts"]);
    const corpus = makeCorpus();
    writeNote(corpus.notesDir, note({ id: ulid(0), type: "pattern", anchors: ["src/a.ts"], commit }, "pattern on a"));
    writeNote(corpus.notesDir, note({ id: ulid(1), type: "bugfix", anchors: ["src/b.ts"], commit }, "bugfix on b"));
    writeNote(corpus.notesDir, note({ id: ulid(2), type: "bugfix", anchors: ["src/a.ts"], commit, retired: true }, "retired on a"));
    writeSection(corpus.mapDir, section({ id: "alpha", anchors: ["src/a.ts"], terms: ["ledger"], commit }, "Alpha domain.\nIt owns a."));
    writeSection(corpus.mapDir, section({ id: "alpha-flow", kind: "flow", depends_on: ["alpha"], commit }, "Alpha flow."));
    const deps = rebuildDeps({ ...corpus, projectRoot, embeddings: offlineClient() });

    await rebuild(deps);
    const first = dumpMapIndex(corpus.indexPath);
    await rebuild(deps);

    expect(dumpMapIndex(corpus.indexPath)).toBe(first);
    expect(JSON.parse(first)).toEqual({
      sections: [
        { id: "alpha", kind: "domain", staleness_boost: 0, body: "Alpha domain.\nIt owns a.\nledger" },
        { id: "alpha-flow", kind: "flow", staleness_boost: 0, body: "Alpha flow." },
      ],
      links: [{ section_id: "alpha", note_id: ulid(0) }],
      deps: [{ section_id: "alpha-flow", depends_on: "alpha" }],
    });
  });

  test("a section term stored with an invisible character enters map_fts as a visible label, clean terms as they are", async () => {
    const { projectRoot, commit } = await buildProjectRepo(["src/a.ts"]);
    const corpus = makeCorpus();
    const dirtyTerm = `in${String.fromCodePoint(0x202e)}voice`;
    writeSection(corpus.mapDir, section({ id: "alpha", anchors: ["src/a.ts"], terms: ["ledger", dirtyTerm], commit }, "Alpha domain."));

    await rebuild(rebuildDeps({ ...corpus, projectRoot, embeddings: offlineClient() }));

    const dump = JSON.parse(dumpMapIndex(corpus.indexPath)) as { sections: Array<{ id: string; body: string }> };
    expect(dump.sections.map((entry) => [entry.id, entry.body])).toEqual([["alpha", "Alpha domain.\nledger\nin[U+202E]voice"]]);
  });

  test("a directory anchor links the notes anchored to it or below it; a file anchor links by equality alone", async () => {
    const { projectRoot, commit } = await buildProjectRepo(["src/a.ts"]);
    const corpus = makeCorpus();
    writeNote(corpus.notesDir, note({ id: ulid(0), anchors: ["src/billing/invoice.rb"], commit }, "invoice inside billing"));
    writeNote(corpus.notesDir, note({ id: ulid(1), anchors: ["src/billing"], commit }, "the billing directory itself"));
    writeNote(corpus.notesDir, note({ id: ulid(2), anchors: ["src/billing-old.rb"], commit }, "a sibling sharing the prefix"));
    writeNote(corpus.notesDir, note({ id: ulid(3), anchors: ["src/billingx/a.rb"], commit }, "a sibling directory sharing the prefix"));
    writeNote(corpus.notesDir, note({ id: ulid(4), anchors: ["src/orders/order.rb"], commit }, "the order file"));
    writeNote(corpus.notesDir, note({ id: ulid(5), anchors: ["src/orders/order.rb/x"], commit }, "a path below a file anchor"));
    writeSection(corpus.mapDir, section({ id: "billing", anchors: ["src/billing"], commit }, "Billing domain."));
    writeSection(corpus.mapDir, section({ id: "orders", anchors: ["src/orders/order.rb"], commit }, "Orders domain."));

    await rebuild(rebuildDeps({ ...corpus, projectRoot, embeddings: offlineClient() }));

    const dump = JSON.parse(dumpMapIndex(corpus.indexPath)) as { links: Array<{ section_id: string; note_id: string }> };
    expect(dump.links).toEqual([
      { section_id: "billing", note_id: ulid(0) },
      { section_id: "billing", note_id: ulid(1) },
      { section_id: "orders", note_id: ulid(4) },
      { section_id: "orders", note_id: ulid(5) },
    ]);
  });

  test("a note and a section pinned to a commit a rebase rewrote drift from its copy, even after gc removed it", async () => {
    const { projectRoot } = await buildProjectRepo(["src/base.ts"]);
    const gitAs = ["-c", "user.email=t@t", "-c", "user.name=t"];
    const commitLedger = async (content: string, message: string): Promise<string> => {
      writeFileSync(join(projectRoot, "src/ledger.ts"), `${content}\n`);
      await runGit(projectRoot, ["add", "src/ledger.ts"]);
      await runGit(projectRoot, [...gitAs, "commit", "-q", "-m", message]);
      return (await runGit(projectRoot, ["rev-parse", "HEAD"])).stdout.trim();
    };
    await runGit(projectRoot, ["checkout", "-q", "-b", "feature"]);
    const pinned = await commitLedger("v1", "split the ledger");
    await runGit(projectRoot, ["checkout", "-q", "main"]);
    writeFileSync(join(projectRoot, "src/main.ts"), "main\n");
    await runGit(projectRoot, ["add", "src/main.ts"]);
    await runGit(projectRoot, [...gitAs, "commit", "-q", "-m", "move main"]);
    await runGit(projectRoot, ["checkout", "-q", "feature"]);
    await runGit(projectRoot, [...gitAs, "rebase", "-q", "main"]);
    await commitLedger("v2", "ledger change after the rebase");
    const corpus = makeCorpus();
    mkdirSync(corpus.commitIdentitiesDir);
    for (const [commit, identity] of await readLiveCommitIdentities(projectRoot, [pinned])) {
      writeFileSync(join(corpus.commitIdentitiesDir, commit), `${identity}\n`);
    }
    await runGit(projectRoot, ["reflog", "expire", "--expire-unreachable=now", "--all"]);
    await runGit(projectRoot, ["gc", "-q", "--prune=now"]);
    expect((await runGit(projectRoot, ["cat-file", "-e", pinned])).exitCode).not.toBe(0);
    writeNote(corpus.notesDir, note({ type: "decision", anchors: ["src/ledger.ts"], commit: pinned }, "ledger decision"));
    writeSection(corpus.mapDir, section({ id: "ledger", anchors: ["src/ledger.ts"], commit: pinned }, "Ledger domain."));
    const eventsDir = mkdtempSync(join(tmpdir(), "mneme-index-map-events-"));
    const eventWriter = new EventWriter(eventsDir, { sessionId: "s-index-map", mnemeVersion: "0.1.0", clock: fixedClock });

    await rebuild({ ...corpus, projectRoot, embeddings: offlineClient(), eventWriter, clock: fixedClock });

    const notes = JSON.parse(dumpIndex(corpus.indexPath)) as Array<{ id: string; staleness_boost: number }>;
    expect(notes.map((row) => row.staleness_boost)).toEqual([-0.001]);
    const dump = JSON.parse(dumpMapIndex(corpus.indexPath)) as { sections: Array<{ id: string; staleness_boost: number }> };
    expect(dump.sections.map((row) => [row.id, row.staleness_boost])).toEqual([["ledger", -0.001]]);
  });

  test("a section anchored to a path that lives only on another local branch is parked, not dead", async () => {
    const { projectRoot, commit } = await buildProjectRepo(["src/a.ts"]);
    const gitAs = ["-c", "user.email=t@t", "-c", "user.name=t"];
    await runGit(projectRoot, ["checkout", "-q", "-b", "feature"]);
    writeFileSync(join(projectRoot, "src/feature-only.ts"), "feature\n");
    await runGit(projectRoot, ["add", "."]);
    await runGit(projectRoot, [...gitAs, "commit", "-q", "-m", "feature"]);
    await runGit(projectRoot, ["checkout", "-q", "-"]);
    const corpus = makeCorpus();
    writeSection(corpus.mapDir, section({ id: "parked", anchors: ["src/feature-only.ts"], commit }, "Parked domain."));
    const eventsDir = mkdtempSync(join(tmpdir(), "mneme-index-map-events-"));
    const eventWriter = new EventWriter(eventsDir, { sessionId: "s-index-map", mnemeVersion: "0.1.0", clock: fixedClock });

    await rebuild({ ...corpus, projectRoot, embeddings: offlineClient(), eventWriter, clock: fixedClock });

    const dump = JSON.parse(dumpMapIndex(corpus.indexPath)) as { sections: Array<{ id: string; staleness_boost: number }> };
    expect(dump.sections.map((row) => [row.id, row.staleness_boost])).toEqual([["parked", KNOWN_ELSEWHERE_PENALTY]]);
    const emitted = readEvents(eventsDir).filter((event) => event.type === "rebuild")[0]!;
    expect(emitted).toMatchObject({ sections_n: 1, section_dead_anchors_n: 0 });
  });

  test("a section with a dead anchor sinks and is counted; a section without anchors is pinned neutral", async () => {
    const { projectRoot, commit } = await buildProjectRepo(["src/a.ts"]);
    const corpus = makeCorpus();
    writeSection(corpus.mapDir, section({ id: "gone", anchors: ["src/gone.ts"], commit }, "Gone domain."));
    writeSection(corpus.mapDir, section({ id: "free", kind: "flow", anchors: [], commit }, "Free flow."));
    const eventsDir = mkdtempSync(join(tmpdir(), "mneme-index-map-events-"));
    const eventWriter = new EventWriter(eventsDir, { sessionId: "s-index-map", mnemeVersion: "0.1.0", clock: fixedClock });

    await rebuild({ ...corpus, projectRoot, embeddings: offlineClient(), eventWriter, clock: fixedClock });

    const dump = JSON.parse(dumpMapIndex(corpus.indexPath)) as { sections: Array<{ id: string; staleness_boost: number }> };
    expect(dump.sections.map((row) => [row.id, row.staleness_boost])).toEqual([["free", 0], ["gone", -1]]);
    const emitted = readEvents(eventsDir).filter((event) => event.type === "rebuild")[0]!;
    expect(emitted).toMatchObject({ notes_n: 0, dead_anchors_n: 0, sections_n: 2, section_links_n: 0, section_dead_anchors_n: 1 });
  });

  test("a section vector lands in map_vec, stamps the model, and is served from the cache on the next rebuild", async () => {
    const { projectRoot, commit } = await buildProjectRepo(["src/a.ts"]);
    const corpus = makeCorpus();
    writeSection(corpus.mapDir, section({ id: "cached", anchors: ["src/a.ts"], commit }, "section body text"));
    const log: EmbedLog = { calls: [] };
    const deps = rebuildDeps({ ...corpus, projectRoot, embeddings: jitterClient(log) });

    await rebuild(deps);
    expect(log.calls.filter((call) => call.length > 0)).toEqual([["section body text"]]);
    await rebuild(deps);

    expect(log.calls.filter((call) => call.length > 0)).toEqual([["section body text"]]);
    expect(countRows(corpus.indexPath, "map_vec")).toBe(1);
    expect(dumpVectors(corpus.indexPath)).toBe("[]");
    expect(configCount(corpus.indexPath)).toBe(1);
  });

  test("indexNeedsRebuild: a missing file, an index from before the map tables, and a complete index", async () => {
    const { projectRoot } = await buildProjectRepo(["src/a.ts"]);
    const corpus = makeCorpus();
    expect(indexNeedsRebuild(corpus.indexPath)).toBe(true);

    const legacy = new Database(corpus.indexPath, { create: true });
    legacy.run("CREATE VIRTUAL TABLE fts USING fts5(id UNINDEXED, body)");
    legacy.run("CREATE TABLE meta (id TEXT PRIMARY KEY, type TEXT NOT NULL, staleness_boost REAL NOT NULL)");
    legacy.run("CREATE TABLE vec (id TEXT PRIMARY KEY, content_hash TEXT NOT NULL, embedding BLOB NOT NULL)");
    legacy.run("CREATE TABLE index_config (embedding_model TEXT NOT NULL)");
    legacy.close();
    expect(indexNeedsRebuild(corpus.indexPath)).toBe(true);

    await rebuild(rebuildDeps({ ...corpus, projectRoot, embeddings: offlineClient() }));
    expect(indexNeedsRebuild(corpus.indexPath)).toBe(false);
  });

  test("indexNeedsRebuild: an index without the FTS document stamp, or stamped with another version, needs a rebuild", async () => {
    const { projectRoot } = await buildProjectRepo(["src/a.ts"]);
    const corpus = makeCorpus();
    const deps = rebuildDeps({ ...corpus, projectRoot, embeddings: offlineClient() });
    await rebuild(deps);

    const unstamped = new Database(corpus.indexPath);
    unstamped.run("DROP TABLE fts_format");
    unstamped.close();
    expect(indexNeedsRebuild(corpus.indexPath)).toBe(true);
    await rebuild(deps);
    expect(indexNeedsRebuild(corpus.indexPath)).toBe(false);

    const restamped = new Database(corpus.indexPath);
    restamped.run("UPDATE fts_format SET version = ?", [FTS_DOCUMENT_VERSION + 1]);
    restamped.close();
    expect(indexNeedsRebuild(corpus.indexPath)).toBe(true);

    const emptied = new Database(corpus.indexPath);
    emptied.run("DELETE FROM fts_format");
    emptied.close();
    expect(indexNeedsRebuild(corpus.indexPath)).toBe(true);
  });

  test("indexNeedsRebuild: an index stamped 1, by the engine that wrote section terms raw, needs a rebuild", async () => {
    const { projectRoot } = await buildProjectRepo(["src/a.ts"]);
    const corpus = makeCorpus();
    const deps = rebuildDeps({ ...corpus, projectRoot, embeddings: offlineClient() });
    await rebuild(deps);

    const previousEngineStamp = new Database(corpus.indexPath);
    previousEngineStamp.run("UPDATE fts_format SET version = 1");
    previousEngineStamp.close();
    expect(indexNeedsRebuild(corpus.indexPath)).toBe(true);

    await rebuild(deps);
    expect(indexNeedsRebuild(corpus.indexPath)).toBe(false);
  });

  test("indexNeedsRebuild: an index without note_bodies or note_tags, or a complete one stamped 2 with a foreign body, needs a rebuild that restores the file's body", async () => {
    const { projectRoot, commit } = await buildProjectRepo(["src/a.ts"]);
    const corpus = makeCorpus();
    writeNote(corpus.notesDir, note({ id: ulid(0), anchors: ["src/a.ts"], tags: ["ledger"], commit }, "the file's own body"));
    const deps = rebuildDeps({ ...corpus, projectRoot, embeddings: offlineClient() });
    await rebuild(deps);

    for (const table of ["note_bodies", "note_tags"]) {
      const withoutTable = new Database(corpus.indexPath);
      withoutTable.run(`DROP TABLE ${table}`);
      withoutTable.close();
      expect(indexNeedsRebuild(corpus.indexPath)).toBe(true);
      await rebuild(deps);
      expect(indexNeedsRebuild(corpus.indexPath)).toBe(false);
    }

    const previousEngineRebuild = new Database(corpus.indexPath);
    previousEngineRebuild.run("UPDATE note_bodies SET body = 'a body an older rebuild left'");
    previousEngineRebuild.run("UPDATE fts_format SET version = 2");
    previousEngineRebuild.close();
    expect(indexNeedsRebuild(corpus.indexPath)).toBe(true);

    await rebuild(deps);
    expect(indexNeedsRebuild(corpus.indexPath)).toBe(false);
    expect(noteIndexRows(corpus.indexPath)[0]!.note_body).toBe("the file's own body");
  });

  test("indexNeedsRebuild: a complete index marked stale by a failed refresh needs a rebuild, and the rebuild clears the mark", async () => {
    const { projectRoot } = await buildProjectRepo(["src/a.ts"]);
    const corpus = makeCorpus();
    const deps = rebuildDeps({ ...corpus, projectRoot, embeddings: offlineClient() });
    await rebuild(deps);
    markIndexStale(corpus.indexPath);

    expect(indexNeedsRebuild(corpus.indexPath)).toBe(true);
    await rebuild(deps);

    expect(isIndexMarkedStale(corpus.indexPath)).toBe(false);
    expect(indexNeedsRebuild(corpus.indexPath)).toBe(false);
  });

  test("a mark written while a rebuild is reading the sources survives that rebuild", async () => {
    const { projectRoot, commit } = await buildProjectRepo(["src/a.ts"]);
    const corpus = makeCorpus();
    writeNote(corpus.notesDir, note({ id: ulid(0), commit }, "a note the embedder is asked for"));
    markIndexStale(corpus.indexPath);
    let concurrentToken: string | null = null;
    const failingElsewhere: EmbeddingsClient = {
      model: EMBEDDING_MODEL,
      embed: async () => {
        markIndexStale(corpus.indexPath);
        concurrentToken = readIndexStaleToken(corpus.indexPath);
        return { available: false, embeddings: [], retries: 0 };
      },
    };

    await rebuild(rebuildDeps({ ...corpus, projectRoot, embeddings: failingElsewhere }));

    expect(concurrentToken).not.toBeNull();
    expect(readIndexStaleToken(corpus.indexPath)).toBe(concurrentToken);
  });

  test("dedup's nearest neighbour never sees a section vector (real-dep smoke on the vec table)", async () => {
    const { projectRoot, commit } = await buildProjectRepo(["src/a.ts"]);
    const corpus = makeCorpus();
    writeSection(corpus.mapDir, section({ id: "only", anchors: ["src/a.ts"], commit }, "section body"));
    const embeddings = keyedVectorClient(new Map([["section body", [1, 0]]]));

    await rebuild(rebuildDeps({ ...corpus, projectRoot, embeddings }));

    expect(countRows(corpus.indexPath, "map_vec")).toBe(1);
    const query = new Float32Array(EMBEDDING_DIMENSION);
    query[0] = 1;
    expect(nearestNeighbor(corpus.indexPath, query)).toBeUndefined();
  });
});
