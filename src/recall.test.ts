import { test, expect, describe } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runGit, initRepo } from "./git";
import { serializeNote } from "./note";
import type { Note, NoteFrontmatter, NoteType } from "./note";
import { rebuild } from "./index-db";
import { RECALL_MAP_SECTIONS_MAX, RecallDomainError, recall } from "./recall";
import { mapLayoutOf } from "./corpus";
import { writeMapSection } from "./map/map-store";
import type { MapSection, MapSectionFrontmatter } from "./map/map-section";
import type { RecallDeps } from "./recall";
import { EMBEDDING_DIMENSION, EMBEDDING_MODEL } from "./embeddings";
import type { EmbeddingsClient } from "./embeddings";
import { EventWriter, readEvents } from "./events";
import type { StoredEvent } from "./events";
import { estimateTokens } from "./fusion";
import { DEAD_ANCHOR_SINK, DRIFT_PENALTY_CAP, DRIFT_PENALTY_PER_COMMIT } from "./staleness";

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

interface NoteSpec {
  id: string;
  body: string;
  anchor: string;
  dead?: boolean;
  type?: NoteType;
  retired?: boolean;
  // Concept tags; an empty-string anchor means a tags-only note with zero path anchors.
  tags?: string[];
}

function hashTerm(term: string): number {
  let hash = 2166136261;
  for (let index = 0; index < term.length; index++) {
    hash ^= term.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function bagVector(text: string): Float32Array {
  const vector = new Float32Array(EMBEDDING_DIMENSION);
  for (const term of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    const dimension = hashTerm(term) % EMBEDDING_DIMENSION;
    vector[dimension] = vector[dimension]! + 1;
  }
  return vector;
}

function bagOfWordsClient(): EmbeddingsClient {
  return {
    model: EMBEDDING_MODEL,
    embed: async (inputs) => ({ available: true, embeddings: inputs.map(bagVector), retries: 0 }),
  };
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

async function buildProjectRepo(fileNames: string[]): Promise<{ projectRoot: string; commit: string }> {
  const projectRoot = mkdtempSync(join(tmpdir(), "mneme-recall-proj-"));
  await initRepo(projectRoot);
  mkdirSync(join(projectRoot, "src"), { recursive: true });
  for (const name of fileNames) {
    mkdirSync(dirname(join(projectRoot, name)), { recursive: true });
    writeFileSync(join(projectRoot, name), `content of ${name}\n`);
  }
  await runGit(projectRoot, ["add", "."]);
  const committed = await runGit(projectRoot, [
    "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "init",
  ]);
  if (committed.exitCode !== 0) throw new Error(committed.stderr);
  const commit = (await runGit(projectRoot, ["rev-parse", "HEAD"])).stdout.trim();
  return { projectRoot, commit };
}

async function setupIndex(
  specs: NoteSpec[],
  embeddings: EmbeddingsClient,
  sections: MapSection[] = [],
): Promise<{ indexPath: string; eventsDir: string }> {
  const liveFiles = specs.filter((spec) => !spec.dead && spec.anchor !== "").map((spec) => spec.anchor);
  const { projectRoot, commit } = await buildProjectRepo(liveFiles);
  const corpusDir = mkdtempSync(join(tmpdir(), "mneme-recall-"));
  const notesDir = join(corpusDir, "notes");
  const eventsDir = join(corpusDir, "events");
  mkdirSync(notesDir);
  mkdirSync(eventsDir);
  for (const spec of specs) {
    const frontmatter: NoteFrontmatter = {
      ...baseFrontmatter,
      id: spec.id,
      type: spec.type ?? baseFrontmatter.type,
      anchors: spec.anchor === "" ? [] : [spec.anchor],
      commit,
    };
    if (spec.tags !== undefined) frontmatter.tags = spec.tags;
    if (spec.retired === true) frontmatter.retired = true;
    const note: Note = { frontmatter, body: spec.body };
    writeFileSync(join(notesDir, `${spec.id}.md`), serializeNote(note));
  }
  const mapDir = join(corpusDir, "map");
  mkdirSync(join(mapDir, "domains"), { recursive: true });
  mkdirSync(join(mapDir, "flows"));
  for (const section of sections) writeMapSection(mapLayoutOf(mapDir), section);
  const indexPath = join(corpusDir, "index.db");
  // The rebuild event goes to a throwaway dir, keeping the returned eventsDir holding only the events
  // the recall tests assert on.
  const buildEventsDir = mkdtempSync(join(tmpdir(), "mneme-recall-build-events-"));
  const eventWriter = new EventWriter(buildEventsDir, {
    sessionId: "s-recall-build",
    mnemeVersion: "0.1.0",
    clock: () => new Date("2026-07-06T10:00:00.000Z"),
  });
  await rebuild({ indexPath, notesDir, mapDir: join(corpusDir, "map"), commitIdentitiesDir: join(corpusDir, "commit-identities"), projectRoot, embeddings, eventWriter, clock: () => new Date("2026-07-06T10:00:00.000Z") });
  return { indexPath, eventsDir };
}

const RECALL_CLOCK = (): Date => new Date("2026-07-06T10:00:00.000Z");

function openRecall(
  indexPath: string,
  eventsDir: string,
  embeddings: EmbeddingsClient,
): RecallDeps & { db: Database } {
  const db = new Database(indexPath, { readonly: true });
  const eventWriter = new EventWriter(eventsDir, {
    sessionId: "session-recall",
    mnemeVersion: "0.1.0",
    clock: RECALL_CLOCK,
  });
  return { db, embeddings, eventWriter, clock: RECALL_CLOCK };
}

function tokenEstimate(body: string): number {
  return Math.ceil(Buffer.byteLength(body, "utf8") / 4);
}

const FILLER_BODIES = [
  "caching strategy for read heavy endpoints",
  "database migration rollback procedure",
  "structured logging conventions across services",
  "retry policy with exponential backoff",
  "connection pool sizing guidance",
  "graceful shutdown sequence for workers",
  "feature flag rollout mechanics",
  "timezone handling in scheduled jobs",
  "idempotency keys for external calls",
  "circuit breaker thresholds tuning",
  "pagination cursor encoding scheme",
  "rate limiter token bucket design",
  "background queue draining approach",
  "secret rotation without downtime",
  "health probe endpoint semantics",
  "audit trail append only storage",
  "schema versioning strategy notes",
  "deadlock avoidance ordering rule",
  "memory profiling under load spikes",
  "graceful degradation of optional features",
];

describe("recall FTS regression", () => {
  test("an inflected query stems to its plural via porter", async () => {
    const specs: NoteSpec[] = [
      { id: ulid(0), body: "payments are reconciled nightly", anchor: "src/pay.ts" },
      { id: ulid(1), body: "unrelated caching guidance here", anchor: "src/cache.ts" },
    ];
    const { indexPath, eventsDir } = await setupIndex(specs, offlineClient());
    const deps = openRecall(indexPath, eventsDir, offlineClient());

    const result = await recall(deps, "payment", 10000, "tool-call", []);

    expect(result.returnedIds).toEqual([ulid(0)]);
  });

  test("a compound identifier is split into prefixed terms", async () => {
    const specs: NoteSpec[] = [
      { id: ulid(0), body: "migrate the react-hook-form resolver to zod", anchor: "src/forms.ts" },
      { id: ulid(1), body: "unrelated caching guidance here", anchor: "src/cache.ts" },
    ];
    const { indexPath, eventsDir } = await setupIndex(specs, offlineClient());
    const deps = openRecall(indexPath, eventsDir, offlineClient());

    const result = await recall(deps, "react-hook-form", 10000, "tool-call", []);

    expect(result.returnedIds).toContain(ulid(0));
  });

  test("a retired note never reaches recall, even as the best textual match", async () => {
    const specs: NoteSpec[] = [
      { id: ulid(0), body: "payments are reconciled nightly", anchor: "src/pay.ts", retired: true },
      { id: ulid(1), body: "payments ledger is append only", anchor: "src/pay.ts" },
    ];
    const { indexPath, eventsDir } = await setupIndex(specs, offlineClient());
    const deps = openRecall(indexPath, eventsDir, offlineClient());

    const result = await recall(deps, "payment", 10000, "tool-call", []);

    expect(result.returnedIds).toEqual([ulid(1)]);
  });

  test("a tag term finds a tags-only note through FTS while an unrelated query stays empty", async () => {
    const specs: NoteSpec[] = [
      { id: ulid(0), body: "disabled means zero memberships", anchor: "", tags: ["MultiSelect", "soft-delete"] },
      { id: ulid(1), body: "unrelated caching guidance here", anchor: "src/cache.ts" },
    ];
    const { indexPath, eventsDir } = await setupIndex(specs, offlineClient());
    const deps = openRecall(indexPath, eventsDir, offlineClient());

    const byTag = await recall(deps, "MultiSelect", 10000, "tool-call", []);
    expect(byTag.returnedIds).toEqual([ulid(0)]);

    const unrelated = await recall(deps, "grpc streaming", 10000, "tool-call", []);
    expect(unrelated.returnedIds).toEqual([]);
  });

  test("a note found by a tag term returns its file body and its tags in file order apart; an untagged note returns no tags", async () => {
    const specs: NoteSpec[] = [
      { id: ulid(0), body: "disabled means zero memberships", anchor: "", tags: ["soft-delete", "MultiSelect"] },
      { id: ulid(1), body: "MultiSelect keeps disabled options visible", anchor: "src/select.ts" },
    ];
    const { indexPath, eventsDir } = await setupIndex(specs, offlineClient());

    const result = await recall(openRecall(indexPath, eventsDir, offlineClient()), "MultiSelect", 10000, "tool-call", []);

    const tagged = result.notes.find((note) => note.id === ulid(0))!;
    expect(tagged.body).toBe("disabled means zero memberships");
    expect(tagged.tags).toEqual(["soft-delete", "MultiSelect"]);
    const untagged = result.notes.find((note) => note.id === ulid(1))!;
    expect(untagged.body).toBe("MultiSelect keeps disabled options visible");
    expect(untagged.tags).toEqual([]);
  });

  test("fts operator characters in the query do not throw and still match", async () => {
    const specs: NoteSpec[] = [
      { id: ulid(0), body: "payments are reconciled nightly", anchor: "src/pay.ts" },
    ];
    const { indexPath, eventsDir } = await setupIndex(specs, offlineClient());
    const deps = openRecall(indexPath, eventsDir, offlineClient());

    const result = await recall(deps, 'payment "NEAR" (foo*) OR', 10000, "tool-call", []);

    expect(result.returnedIds).toContain(ulid(0));
  });
});

describe("recall budget", () => {
  const specs: NoteSpec[] = [
    {
      id: ulid(0),
      body: "widget widget widget widget widget alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron",
      anchor: "src/big.ts",
    },
    { id: ulid(1), body: "widget one small", anchor: "src/s1.ts" },
    { id: ulid(2), body: "widget two small", anchor: "src/s2.ts" },
  ];
  const bodyById = new Map(specs.map((spec) => [spec.id, spec.body]));

  test("the summed token estimate never exceeds the budget across budgets", async () => {
    const { indexPath, eventsDir } = await setupIndex(specs, offlineClient());
    const deps = openRecall(indexPath, eventsDir, offlineClient());

    for (const budget of [3, 10, 50, 100000]) {
      const result = await recall(deps, "widget", budget, "tool-call", []);
      const used = result.returnedIds.reduce((sum, id) => sum + tokenEstimate(bodyById.get(id)!), 0);
      expect(used).toBeLessThanOrEqual(budget);
    }
  });

  test("a budget below the top note skips it and continues filling smaller notes", async () => {
    const { indexPath, eventsDir } = await setupIndex(specs, offlineClient());
    const deps = openRecall(indexPath, eventsDir, offlineClient());

    const roomy = await recall(deps, "widget", 100000, "tool-call", []);
    expect(roomy.returnedIds[0]).toBe(ulid(0));

    const result = await recall(deps, "widget", 10, "tool-call", []);

    expect(result.returnedIds).not.toContain(ulid(0));
    expect(result.returnedIds).toContain(ulid(1));
    expect(result.returnedIds).toContain(ulid(2));
  });
});

describe("recall degraded mode", () => {
  test("an unavailable embedder degrades to FTS-and-staleness ordering without emptying results", async () => {
    const specs: NoteSpec[] = [
      { id: ulid(0), body: "payment refund ledger reconciliation", anchor: "src/pay.ts" },
      { id: ulid(1), body: "caching guidance for reads", anchor: "src/cache.ts" },
    ];
    const { indexPath, eventsDir } = await setupIndex(specs, bagOfWordsClient());
    const deps = openRecall(indexPath, eventsDir, offlineClient());

    const result = await recall(deps, "payment refund ledger", 10000, "tool-call", []);

    expect(result.degraded).toBe(true);
    expect(result.returnedIds[0]).toBe(ulid(0));
  });
});

describe("recall on a corpus that holds only map sections", () => {
  test("section vectors keep the cosine channel live: not degraded, fused, while no note is indexed", async () => {
    // A retired note keeps the project repository non-empty and stays out of the index, so the
    // index holds sections and no note — the order the plugin's setup writes in.
    const retired: NoteSpec = { id: ulid(0), body: "a retired note", anchor: "src/a.ts", retired: true };
    const billing: MapSection = {
      frontmatter: { id: "billing", kind: "domain", anchors: [], depends_on: [], terms: [], commit: "abc1234" },
      body: "Billing issues invoices.",
    };
    const { indexPath, eventsDir } = await setupIndex([retired], bagOfWordsClient(), [billing]);

    const result = await recall(openRecall(indexPath, eventsDir, bagOfWordsClient()), "invoices", 10000, "tool-call", []);

    expect(result.notes).toEqual([]);
    expect(result.sections.map((section) => section.id)).toEqual(["billing"]);
    expect(result.degraded).toBe(false);
    expect(readEvents(eventsDir)[0]).toMatchObject({ degraded: false, mode: "fused", corpus_size: 0 });
  });
});

describe("recall degraded on empty vector table", () => {
  test("an available embedder still degrades when the index holds zero vectors, yet FTS returns results", async () => {
    const specs: NoteSpec[] = [
      { id: ulid(0), body: "payment refund ledger reconciliation", anchor: "src/pay.ts" },
      { id: ulid(1), body: "caching guidance for reads", anchor: "src/cache.ts" },
    ];
    const { indexPath, eventsDir } = await setupIndex(specs, offlineClient());
    const deps = openRecall(indexPath, eventsDir, bagOfWordsClient());

    const result = await recall(deps, "payment refund ledger", 10000, "tool-call", []);

    expect(result.degraded).toBe(true);
    expect(result.returnedIds).toContain(ulid(0));
  });
});

describe("recall relevance in both modes", () => {
  function corpusSpecs(): NoteSpec[] {
    const paymentNote: NoteSpec = {
      id: ulid(0),
      body: "payment refund ledger reconciliation nightly",
      anchor: "src/payments.ts",
    };
    const fillers: NoteSpec[] = FILLER_BODIES.map((body, index) => ({
      id: ulid(index + 1),
      body,
      anchor: `src/filler${index}.ts`,
    }));
    return [paymentNote, ...fillers];
  }

  test("the relevant note tops both the fused and the degraded ranking (>=20-note corpus)", async () => {
    const specs = corpusSpecs();
    expect(specs.length).toBeGreaterThanOrEqual(20);
    const { indexPath, eventsDir } = await setupIndex(specs, bagOfWordsClient());

    const fused = await recall(openRecall(indexPath, eventsDir, bagOfWordsClient()), "payment refund ledger", 100000, "tool-call", []);
    const degraded = await recall(openRecall(indexPath, eventsDir, offlineClient()), "payment refund ledger", 100000, "tool-call", []);

    expect(fused.degraded).toBe(false);
    expect(fused.returnedIds[0]).toBe(ulid(0));
    expect(degraded.degraded).toBe(true);
    expect(degraded.returnedIds[0]).toBe(ulid(0));
  });
});

describe("recall dead-anchor sink", () => {
  test("a dead-anchor note ranks below a live note it would otherwise tie", async () => {
    // decision notes, not pattern: pattern staleness is now pinned to 0, so a pattern dead anchor no
    // longer sinks — this test exercises the sink on a type that still honours anchor staleness.
    const specs: NoteSpec[] = [
      { id: ulid(0), body: "singleton pattern usage guide", anchor: "src/live.ts", type: "decision" },
      { id: ulid(1), body: "singleton pattern reference material", anchor: "src/ghost.ts", dead: true, type: "decision" },
    ];
    const { indexPath, eventsDir } = await setupIndex(specs, bagOfWordsClient());
    const deps = openRecall(indexPath, eventsDir, bagOfWordsClient());

    const result = await recall(deps, "singleton pattern", 100000, "tool-call", []);

    expect(result.returnedIds).toContain(ulid(0));
    expect(result.returnedIds).toContain(ulid(1));
    expect(result.returnedIds.indexOf(ulid(0))).toBeLessThan(result.returnedIds.indexOf(ulid(1)));
  });
});

// Bodies whose vectors the test chooses outright: a known text maps to its components, anything
// else (the embedder sees every note and section body) to a zero vector with no signal.
function keyedClient(byText: Map<string, number[]>): EmbeddingsClient {
  return {
    model: EMBEDDING_MODEL,
    embed: async (inputs) => ({
      available: true,
      retries: 0,
      embeddings: inputs.map((text) => {
        const vector = new Float32Array(EMBEDDING_DIMENSION);
        (byText.get(text) ?? []).forEach((value, index) => {
          vector[index] = value;
        });
        return vector;
      }),
    }),
  };
}

// The index is a disposable cache and the rule under test is fusion's, not git's: the boost is
// pinned straight into the row the rebuild wrote — the same door the malformed-vector case uses.
function pinStalenessBoost(indexPath: string, table: "meta" | "map_meta", id: string, boost: number): void {
  const writable = new Database(indexPath);
  writable.run(`UPDATE ${table} SET staleness_boost = ? WHERE id = ?`, [boost, id]);
  writable.close();
}

// Unrelated notes that match no query term: they lift the FTS corpus size so every query term keeps
// a positive idf, and they fall below the cosine threshold, so they never enter the returned ids.
function fillerNotes(count: number): NoteSpec[] {
  return FILLER_BODIES.slice(0, count).map((body, index) => ({
    id: ulid(20 + index),
    body,
    anchor: `src/filler-${index}.ts`,
  }));
}

function neutralDomain(id: string, body: string): MapSection {
  return { frontmatter: { id, kind: "domain", anchors: [], depends_on: [], terms: [], commit: "abc1234" }, body };
}

describe("recall relevance before drift", () => {
  const query = "payment refund ledger reconciliation";

  test("a note at the drift cap stays above a fresh note that matches the query worse", async () => {
    const specs: NoteSpec[] = [
      { id: ulid(0), body: "payment refund ledger reconciliation", anchor: "src/pay.ts", type: "decision" },
      { id: ulid(1), body: "payment refund notes", anchor: "src/notes.ts", type: "decision" },
      ...fillerNotes(4),
    ];
    const { indexPath, eventsDir } = await setupIndex(specs, bagOfWordsClient());
    pinStalenessBoost(indexPath, "meta", ulid(0), DRIFT_PENALTY_CAP);

    const result = await recall(openRecall(indexPath, eventsDir, bagOfWordsClient()), query, 100000, "tool-call", []);

    // ulid(0) leads both channels; an additive score (2/61 - 0.01 against 2/62) put it second.
    expect(result.returnedIds).toEqual([ulid(0), ulid(1)]);
    const logged = candidatesOf(lastRecallEvent(eventsDir)).slice(0, 2);
    expect(logged.map((candidate) => [candidate.id, candidate.fts_rank, candidate.vector_rank, candidate.staleness_boost])).toEqual([
      [ulid(0), 1, 1, DRIFT_PENALTY_CAP],
      [ulid(1), 2, 2, 0],
    ]);
  });

  test("a domain at the drift cap keeps its slot above fresher, weaker sections, in the answer and in the log", async () => {
    const sections = [
      neutralDomain("ledger", "payment refund ledger reconciliation"),
      neutralDomain("refunds", "refund ledger"),
      neutralDomain("payments", "payment"),
      neutralDomain("alpha", "alpha"),
      neutralDomain("beta", "beta"),
      neutralDomain("gamma", "gamma"),
      neutralDomain("delta", "delta"),
    ];
    const { indexPath, eventsDir } = await setupIndex(fillerNotes(1), bagOfWordsClient(), sections);
    pinStalenessBoost(indexPath, "map_meta", "ledger", DRIFT_PENALTY_CAP);

    const result = await recall(openRecall(indexPath, eventsDir, bagOfWordsClient()), query, 100000, "tool-call", []);

    expect(result.sections.map((section) => section.id)).toEqual(["ledger", "refunds"]);
    const logged = lastRecallEvent(eventsDir).sections as Array<{ id: string; returned: boolean }>;
    expect(logged.slice(0, 3).map((section) => [section.id, section.returned])).toEqual([
      ["ledger", true],
      ["refunds", true],
      ["payments", false],
    ]);
  });

  test("an exact relevance tie goes to the less drifted note, overriding the id tie-break", async () => {
    // FTS prefers the shorter body (ulid(1) first), the keyed vectors prefer ulid(0): a symmetric
    // rank pair, so both fuse to exactly 1/61 + 1/62 and only drift can separate them.
    const specs: NoteSpec[] = [
      { id: ulid(0), body: "tie word word", anchor: "src/one.ts", type: "decision" },
      { id: ulid(1), body: "tie", anchor: "src/two.ts", type: "decision" },
    ];
    const client = keyedClient(
      new Map([
        ["tie please", [1, 0]],
        ["tie word word", [1, 0]],
        ["tie", [0.6, 0.8]],
      ]),
    );
    const { indexPath, eventsDir } = await setupIndex(specs, client);
    pinStalenessBoost(indexPath, "meta", ulid(0), DRIFT_PENALTY_PER_COMMIT);

    const result = await recall(openRecall(indexPath, eventsDir, client), "tie please", 100000, "tool-call", []);

    expect(result.returnedIds).toEqual([ulid(1), ulid(0)]);
    const logged = candidatesOf(lastRecallEvent(eventsDir));
    expect(logged.map((candidate) => [candidate.id, candidate.fts_rank, candidate.vector_rank])).toEqual([
      [ulid(1), 1, 2],
      [ulid(0), 2, 1],
    ]);
    expect(logged[0]!.rrf).toBe(logged[1]!.rrf);
  });

  test("a dead-anchored note that matches the query better still sinks below a live one", async () => {
    const specs: NoteSpec[] = [
      { id: ulid(0), body: "singleton pattern usage guide reference", anchor: "src/ghost.ts", dead: true, type: "decision" },
      { id: ulid(1), body: "singleton pattern usage", anchor: "src/live.ts", type: "decision" },
      ...fillerNotes(4),
    ];
    const { indexPath, eventsDir } = await setupIndex(specs, bagOfWordsClient());

    const result = await recall(openRecall(indexPath, eventsDir, bagOfWordsClient()), "singleton pattern usage guide reference", 100000, "tool-call", []);

    expect(result.returnedIds).toEqual([ulid(1), ulid(0)]);
    const logged = candidatesOf(lastRecallEvent(eventsDir));
    expect([logged[0]!.id, logged[0]!.fts_rank, logged[0]!.staleness_boost]).toEqual([ulid(1), 2, 0]);
    // The dead note ranks under every live candidate — the fillers that match nothing included.
    const last = logged[logged.length - 1]!;
    expect([last.id, last.fts_rank, last.staleness_boost]).toEqual([ulid(0), 1, DEAD_ANCHOR_SINK]);
  });
});

describe("recall pattern anchor decoupling", () => {
  test("a pattern with a dead example anchor still recalls by body, not sunk below its live twin", async () => {
    // Two pattern notes share one body (equal FTS + cosine); the DEAD-anchor note has the smaller id.
    // With anchor staleness it would carry -1 and sink below its live twin; with pattern staleness
    // pinned to 0 both score alike and the id tie-break puts the (smaller-id) dead note first —
    // proving example rot no longer sinks a pattern. On a non-pattern type this assertion would fail.
    const body = "singleton pattern usage guide";
    const specs: NoteSpec[] = [
      { id: ulid(0), body, anchor: "src/ghost.ts", dead: true, type: "pattern" },
      { id: ulid(1), body, anchor: "src/live.ts", type: "pattern" },
    ];
    const { indexPath, eventsDir } = await setupIndex(specs, bagOfWordsClient());

    const result = await recall(openRecall(indexPath, eventsDir, bagOfWordsClient()), "singleton pattern usage", 100000, "tool-call", []);

    expect(result.returnedIds).toContain(ulid(0));
    expect(result.returnedIds).toContain(ulid(1));
    expect(result.returnedIds[0]).toBe(ulid(0));
  });

  test("an antipattern with a dead example anchor still recalls by body, not sunk below its live twin", async () => {
    // The same discriminating pair as the pattern case: identical bodies (equal FTS + cosine), the
    // DEAD-anchor note carries the smaller id. Anchor staleness would sink it to -1 below its live
    // twin; anchor-neutral staleness pins both to 0 so the id tie-break puts the dead note first.
    // The decision-type dead-anchor sink test above proves this ordering flips for anchored types.
    const body = "never mock the clock in integration tests";
    const specs: NoteSpec[] = [
      { id: ulid(0), body, anchor: "src/ghost.ts", dead: true, type: "antipattern" },
      { id: ulid(1), body, anchor: "src/live.ts", type: "antipattern" },
    ];
    const { indexPath, eventsDir } = await setupIndex(specs, bagOfWordsClient());

    const result = await recall(openRecall(indexPath, eventsDir, bagOfWordsClient()), "never mock the clock", 100000, "tool-call", []);

    expect(result.returnedIds).toContain(ulid(0));
    expect(result.returnedIds).toContain(ulid(1));
    expect(result.returnedIds[0]).toBe(ulid(0));
  });
});

describe("recall empty query", () => {
  test("a query with neither FTS terms nor a vector signal returns nothing yet appends an event (up)", async () => {
    const specs: NoteSpec[] = [{ id: ulid(0), body: "payment refund ledger", anchor: "src/pay.ts" }];
    const { indexPath, eventsDir } = await setupIndex(specs, bagOfWordsClient());
    const deps = openRecall(indexPath, eventsDir, bagOfWordsClient());

    // "%%% ---" yields no FTS terms and a zero-norm bag vector, so both channels stay empty.
    const result = await recall(deps, "%%% ---", 10000, "tool-call", []);

    expect(result.returnedIds).toEqual([]);
    const events = readEvents(eventsDir);
    expect(events.length).toBe(1);
    expect(events[0]!.type).toBe("recall");
    expect(events[0]!.returned_ids).toEqual([]);
    expect(events[0]!.degraded).toBe(false);
  });

  test("a term-less query still appends an event when the embedder is down", async () => {
    const specs: NoteSpec[] = [{ id: ulid(0), body: "payment refund ledger", anchor: "src/pay.ts" }];
    const { indexPath, eventsDir } = await setupIndex(specs, bagOfWordsClient());
    const deps = openRecall(indexPath, eventsDir, offlineClient());

    const result = await recall(deps, "%%% ---", 10000, "tool-call", []);

    expect(result.returnedIds).toEqual([]);
    const events = readEvents(eventsDir);
    expect(events.length).toBe(1);
    expect(events[0]!.degraded).toBe(true);
  });
});

describe("recall malformed vector skip", () => {
  test("a malformed embedding on an indexed note is skipped from cosine so its well-formed peer ranks first", async () => {
    // Both notes share one body: identical FTS relevance and (both live at HEAD) zero staleness,
    // so the only thing separating them is cosine. ulid(0)'s stored vector is then corrupted to a
    // 3-byte blob. With the floatsFromBlob guard, ulid(0) is dropped from cosine and only ulid(1)
    // earns a cosine rank, lifting it above ulid(0). Without the guard, the 3-byte blob yields a
    // NaN cosine score that sorts ulid(0) to cosine rank 1, polluting the fusion and pushing ulid(0)
    // back to the top -- which breaks this test's ulid(1)-first expectation.
    const body = "payment refund ledger reconciliation";
    const specs: NoteSpec[] = [
      { id: ulid(0), body, anchor: "src/pay.ts" },
      { id: ulid(1), body, anchor: "src/cache.ts" },
    ];
    const { indexPath, eventsDir } = await setupIndex(specs, bagOfWordsClient());

    const writable = new Database(indexPath);
    writable.run("UPDATE vec SET embedding = ? WHERE id = ?", [new Uint8Array(3), ulid(0)]);
    writable.close();

    const deps = openRecall(indexPath, eventsDir, bagOfWordsClient());
    const result = await recall(deps, "payment refund ledger", 100000, "tool-call", []);

    expect(result.degraded).toBe(false);
    expect(result.returnedIds).toContain(ulid(0));
    expect(result.returnedIds).toContain(ulid(1));
    expect(result.returnedIds[0]).toBe(ulid(1));
  });

  test("a byte-aligned but wrong-dimension embedding is skipped from cosine so its well-formed peer ranks first", async () => {
    // Same fixture as the malformed-vector test: two notes share one body, so cosine is the sole
    // differentiator. ulid(0)'s vector is overwritten with an 8-byte blob -- 4-byte aligned yet only
    // two floats instead of EMBEDDING_DIMENSION. A byte-alignment-only guard would accept it, letting
    // cosineSimilarity read past the two floats into undefined and produce NaN that sorts ulid(0) to
    // cosine rank 1. The exact-dimension guard drops it, so only ulid(1) earns a cosine rank and leads.
    const body = "payment refund ledger reconciliation";
    const specs: NoteSpec[] = [
      { id: ulid(0), body, anchor: "src/pay.ts" },
      { id: ulid(1), body, anchor: "src/cache.ts" },
    ];
    const { indexPath, eventsDir } = await setupIndex(specs, bagOfWordsClient());

    const writable = new Database(indexPath);
    writable.run("UPDATE vec SET embedding = ? WHERE id = ?", [new Uint8Array(8), ulid(0)]);
    writable.close();

    const deps = openRecall(indexPath, eventsDir, bagOfWordsClient());
    const result = await recall(deps, "payment refund ledger", 100000, "tool-call", []);

    expect(result.degraded).toBe(false);
    expect(result.returnedIds).toContain(ulid(0));
    expect(result.returnedIds).toContain(ulid(1));
    expect(result.returnedIds[0]).toBe(ulid(1));
  });
});

describe("recall cross-lingual and mixed queries", () => {
  // A multilingual embedder maps a Cyrillic query to the same concept vector as an English note.
  function crossLingualClient(translations: Map<string, string>): EmbeddingsClient {
    return {
      model: EMBEDDING_MODEL,
      embed: async (inputs) => ({
        available: true,
        embeddings: inputs.map((input) => bagVector(translations.get(input) ?? input)),
        retries: 0,
      }),
    };
  }

  test("a Cyrillic query with no FTS-matchable tokens still recalls its nearest note via cosine", async () => {
    const targetBody = "wal lock contention during concurrent rebuild";
    const specs: NoteSpec[] = [
      { id: ulid(0), body: targetBody, anchor: "src/wal.ts" },
      { id: ulid(1), body: "caching guidance for read heavy endpoints", anchor: "src/cache.ts" },
      { id: ulid(2), body: "structured logging conventions across services", anchor: "src/log.ts" },
    ];
    const cyrillicQuery = "блокировка при конкурентной перестройке индекса";
    const translations = new Map([[cyrillicQuery, targetBody]]);
    const { indexPath, eventsDir } = await setupIndex(specs, crossLingualClient(translations));

    // Control: with the embedder down only the FTS channel runs. The widened extractTerms sends the
    // Cyrillic terms into `"term"*` MATCH syntax, so this run also pins that unicode61 tolerates
    // quoted unicode prefixes -- an empty rank map, never a raised error -- and that a query the
    // vector channel cannot serve honestly reports degradation instead of a silent empty hit.
    const control = await recall(openRecall(indexPath, eventsDir, offlineClient()), cyrillicQuery, 100000, "tool-call", []);
    expect(control.returnedIds).toEqual([]);
    expect(control.degraded).toBe(true);

    const result = await recall(openRecall(indexPath, eventsDir, crossLingualClient(translations)), cyrillicQuery, 100000, "tool-call", []);
    // Served purely by cosine: a live embedder with stored vectors is the normal mode, not degraded.
    expect(result.degraded).toBe(false);
    expect(result.returnedIds[0]).toBe(ulid(0));
  });

  test("a mixed Russian-and-English query feeds both channels without either suppressing the other", async () => {
    const specs: NoteSpec[] = [
      { id: ulid(0), body: "payment flow retry and refund handling", anchor: "src/pay.ts" },
      { id: ulid(1), body: "caching guidance for read heavy endpoints", anchor: "src/cache.ts" },
      { id: ulid(2), body: "structured logging conventions across services", anchor: "src/log.ts" },
    ];
    const { indexPath, eventsDir } = await setupIndex(specs, bagOfWordsClient());
    const deps = openRecall(indexPath, eventsDir, bagOfWordsClient());

    // "починить" carries no index token; "payment"/"flow" drive FTS while the whole string drives the
    // vector. Both channels vote the payments note first -- neither the latin terms nor the prose wins alone.
    const result = await recall(deps, "починить payment flow", 100000, "tool-call", []);

    expect(result.degraded).toBe(false);
    expect(result.returnedIds[0]).toBe(ulid(0));
  });
});

describe("recall RRF determinism", () => {
  test("bm25 and cosine ties break by ascending id and repeat identically", async () => {
    const specs: NoteSpec[] = [
      { id: ulid(0), body: "identical tie breaker body", anchor: "src/one.ts" },
      { id: ulid(1), body: "identical tie breaker body", anchor: "src/two.ts" },
    ];
    const { indexPath, eventsDir } = await setupIndex(specs, bagOfWordsClient());

    const first = await recall(openRecall(indexPath, eventsDir, bagOfWordsClient()), "identical tie breaker", 100000, "tool-call", []);
    const second = await recall(openRecall(indexPath, eventsDir, bagOfWordsClient()), "identical tie breaker", 100000, "tool-call", []);

    expect(first.returnedIds).toEqual([ulid(0), ulid(1)]);
    expect(second.returnedIds).toEqual(first.returnedIds);
  });
});

// A client that returns a fixed non-zero vector for any non-empty input, so a query with no FTS
// terms still carries a vector signal — the only way to reach the vector_only channel gate.
function constantVectorClient(): EmbeddingsClient {
  return {
    model: EMBEDDING_MODEL,
    embed: async (inputs) =>
      inputs.length === 0
        ? { available: true, embeddings: [], retries: 0 }
        : {
            available: true,
            embeddings: inputs.map(() => {
              const vector = new Float32Array(EMBEDDING_DIMENSION);
              vector[0] = 1;
              return vector;
            }),
            retries: 0,
          },
  };
}

function lastRecallEvent(eventsDir: string): StoredEvent {
  const recalls = readEvents(eventsDir).filter((event) => event.type === "recall");
  return recalls[recalls.length - 1]!;
}

function candidatesOf(event: StoredEvent): Array<Record<string, unknown>> {
  return event.candidates as Array<Record<string, unknown>>;
}

describe("recall candidate logging", () => {
  test("logs the top-20 candidate window and the full corpus size on a 21-note corpus", async () => {
    const specs: NoteSpec[] = Array.from({ length: 21 }, (_, index) => ({
      id: ulid(index),
      body: `widget subject matter number ${index}`,
      anchor: `src/w${index}.ts`,
    }));
    const { indexPath, eventsDir } = await setupIndex(specs, bagOfWordsClient());

    await recall(openRecall(indexPath, eventsDir, bagOfWordsClient()), "widget", 100000, "tool-call", []);

    const event = lastRecallEvent(eventsDir);
    expect(candidatesOf(event).length).toBe(20);
    expect(event.corpus_size).toBe(21);
  });

  test("token_est on a candidate equals the body's four-byte estimate", async () => {
    const body = "payment refund ledger reconciliation nightly job";
    const specs: NoteSpec[] = [{ id: ulid(0), body, anchor: "src/pay.ts" }];
    const { indexPath, eventsDir } = await setupIndex(specs, bagOfWordsClient());

    await recall(openRecall(indexPath, eventsDir, bagOfWordsClient()), "payment refund", 100000, "tool-call", []);

    const candidate = candidatesOf(lastRecallEvent(eventsDir)).find((entry) => entry.id === ulid(0))!;
    expect(candidate.token_est).toBe(estimateTokens(body));
  });

  test("token_est of a tagged note is the estimate of its body alone, and a budget of exactly that estimate admits it", async () => {
    const body = "payment refund ledger reconciliation nightly job";
    const specs: NoteSpec[] = [{ id: ulid(0), body, anchor: "src/pay.ts", tags: ["ledger-tagging", "nightly-batch-window"] }];
    const { indexPath, eventsDir } = await setupIndex(specs, bagOfWordsClient());

    const result = await recall(openRecall(indexPath, eventsDir, bagOfWordsClient()), "payment refund", estimateTokens(body), "tool-call", []);

    const candidate = candidatesOf(lastRecallEvent(eventsDir)).find((entry) => entry.id === ulid(0))!;
    expect(candidate.token_est).toBe(estimateTokens(body));
    expect(result.returnedIds).toEqual([ulid(0)]);
  });

  test("timings carry three non-negative channel durations", async () => {
    const specs: NoteSpec[] = [{ id: ulid(0), body: "payment refund ledger", anchor: "src/pay.ts" }];
    const { indexPath, eventsDir } = await setupIndex(specs, bagOfWordsClient());

    await recall(openRecall(indexPath, eventsDir, bagOfWordsClient()), "payment refund", 100000, "tool-call", []);

    const timings = lastRecallEvent(eventsDir).timings as Record<string, number>;
    expect(Object.keys(timings).sort()).toEqual(["embed_ms", "fts_ms", "fusion_ms"]);
    for (const value of Object.values(timings)) expect(value).toBeGreaterThanOrEqual(0);
  });

  test("RecallResult exposes exactly returnedIds, notes, sections, degraded and gap", async () => {
    const specs: NoteSpec[] = [{ id: ulid(0), body: "payment refund ledger", anchor: "src/pay.ts" }];
    const { indexPath, eventsDir } = await setupIndex(specs, bagOfWordsClient());

    const result = await recall(openRecall(indexPath, eventsDir, bagOfWordsClient()), "payment refund", 100000, "tool-call", []);

    expect(Object.keys(result).sort()).toEqual(["degraded", "gap", "notes", "returnedIds", "sections"]);
    expect(result.notes.length).toBeGreaterThan(0);
    for (const note of result.notes) {
      expect(Object.keys(note).sort()).toEqual(["body", "cosine", "ftsRank", "id", "lowConfidence", "tags"]);
    }
  });

  test("a fused note carries its cosine and fts rank; a degraded note carries a null cosine", async () => {
    const specs: NoteSpec[] = [{ id: ulid(0), body: "payment refund ledger", anchor: "src/pay.ts" }];
    const { indexPath, eventsDir } = await setupIndex(specs, bagOfWordsClient());

    const fused = await recall(openRecall(indexPath, eventsDir, bagOfWordsClient()), "payment refund", 100000, "tool-call", []);
    expect(fused.notes[0]!.ftsRank).toBe(1);
    expect(fused.notes[0]!.cosine).toBeGreaterThan(0);

    const degraded = await recall(openRecall(indexPath, eventsDir, offlineClient()), "payment refund", 100000, "tool-call", []);
    expect(degraded.degraded).toBe(true);
    expect(degraded.notes[0]!.ftsRank).toBe(1);
    expect(degraded.notes[0]!.cosine).toBeNull();
  });

  test("a cosine-only match with no shared terms is cut from notes yet logged as a candidate", async () => {
    const specs: NoteSpec[] = [
      { id: ulid(0), body: "payment refund ledger reconciliation", anchor: "src/pay.ts" },
      { id: ulid(1), body: "zebra quokka wombat burrow habitat", anchor: "src/zoo.ts" },
    ];
    const { indexPath, eventsDir } = await setupIndex(specs, bagOfWordsClient());

    const result = await recall(openRecall(indexPath, eventsDir, bagOfWordsClient()), "payment refund ledger", 100000, "tool-call", []);

    // The orthogonal note falls below the cosine threshold, so the noise tail is dropped from the
    // returned notes while the relevant fts match survives; its null fts_rank and cosine 0 are still
    // visible in the pre-threshold candidate log.
    expect(result.returnedIds).toContain(ulid(0));
    expect(result.returnedIds).not.toContain(ulid(1));
    const cosineOnly = candidatesOf(lastRecallEvent(eventsDir)).find((entry) => entry.id === ulid(1))!;
    expect(cosineOnly.fts_rank).toBeNull();
    expect(cosineOnly.cosine).toBe(0);
  });
});

describe("recall mode derivation", () => {
  const specs: NoteSpec[] = [
    { id: ulid(0), body: "payment refund ledger reconciliation", anchor: "src/pay.ts" },
    { id: ulid(1), body: "caching guidance for reads", anchor: "src/cache.ts" },
  ];

  test("both channels active is fused", async () => {
    const { indexPath, eventsDir } = await setupIndex(specs, bagOfWordsClient());
    await recall(openRecall(indexPath, eventsDir, bagOfWordsClient()), "payment refund", 100000, "tool-call", []);
    expect(lastRecallEvent(eventsDir).mode).toBe("fused");
  });

  test("terms with an unavailable embedder is fts_only", async () => {
    const { indexPath, eventsDir } = await setupIndex(specs, bagOfWordsClient());
    await recall(openRecall(indexPath, eventsDir, offlineClient()), "payment refund", 100000, "tool-call", []);
    expect(lastRecallEvent(eventsDir).mode).toBe("fts_only");
  });

  test("a term-less query with a live vector signal is vector_only", async () => {
    const { indexPath, eventsDir } = await setupIndex(specs, bagOfWordsClient());
    // "%%% ---" yields no FTS terms; the constant client still returns a non-zero query vector.
    await recall(openRecall(indexPath, eventsDir, constantVectorClient()), "%%% ---", 100000, "tool-call", []);
    expect(lastRecallEvent(eventsDir).mode).toBe("vector_only");
  });

  test("neither channel active is none", async () => {
    const { indexPath, eventsDir } = await setupIndex(specs, bagOfWordsClient());
    await recall(openRecall(indexPath, eventsDir, offlineClient()), "%%% ---", 100000, "tool-call", []);
    expect(lastRecallEvent(eventsDir).mode).toBe("none");
  });
});

describe("recall origin marker", () => {
  const specs: NoteSpec[] = [{ id: ulid(0), body: "payment refund ledger", anchor: "src/pay.ts" }];

  test("a manual recall stamps origin=tool-call on the event", async () => {
    const { indexPath, eventsDir } = await setupIndex(specs, bagOfWordsClient());
    await recall(openRecall(indexPath, eventsDir, bagOfWordsClient()), "payment refund", 100000, "tool-call", []);
    expect(lastRecallEvent(eventsDir).origin).toBe("tool-call");
  });

  test("an engine recall stamps origin=workflow-step on the event", async () => {
    const { indexPath, eventsDir } = await setupIndex(specs, bagOfWordsClient());
    await recall(openRecall(indexPath, eventsDir, bagOfWordsClient()), "payment refund", 100000, "workflow-step", []);
    expect(lastRecallEvent(eventsDir).origin).toBe("workflow-step");
  });

  test("a pre-v5 recall event with no origin field is read without failing", () => {
    const eventsDir = mkdtempSync(join(tmpdir(), "mneme-recall-legacy-"));
    const legacy = {
      type: "recall",
      session_id: "s-legacy",
      ts: "2026-07-01T10:00:00.000Z",
      mneme_version: "0.1.0",
      schema_version: 4,
      query: "payment",
      budget: 2000,
      returned_ids: ["n1"],
      degraded: false,
      mode: "fused",
      corpus_size: 1,
      timings: { embed_ms: 0, fts_ms: 0, fusion_ms: 0 },
      candidates: [],
    };
    writeFileSync(join(eventsDir, "2026-07.jsonl"), JSON.stringify(legacy) + "\n");

    const events = readEvents(eventsDir);

    expect(events.length).toBe(1);
    expect(events[0]!.type).toBe("recall");
    expect(events[0]!.origin).toBeUndefined();
  });
});

describe("recall map sections", () => {
  const sectionBase: MapSectionFrontmatter = {
    id: "billing",
    kind: "domain",
    anchors: [],
    depends_on: [],
    terms: [],
    commit: "abc1234",
  };

  function section(overrides: Partial<MapSectionFrontmatter>, body: string): MapSection {
    return { frontmatter: { ...sectionBase, ...overrides }, body };
  }

  const billingNote: NoteSpec = { id: ulid(0), body: "invoice generation path", anchor: "src/invoice.ts" };
  const ordersNote: NoteSpec = { id: ulid(1), body: "cart checkout invoice flow", anchor: "src/order.ts" };
  const strayNote: NoteSpec = { id: ulid(2), body: "invoice gamma elsewhere", anchor: "src/c.ts" };
  const billing = section({ id: "billing", anchors: ["src/invoice.ts"], terms: ["ledger"] }, "Billing issues invoices.");
  const orders = section({ id: "orders", anchors: ["src/order.ts"] }, "Orders are placed by customers.");
  const orderToInvoice = section(
    { id: "order-to-invoice", kind: "flow", depends_on: ["orders", "billing"] },
    "An order becomes an invoice.",
  );

  test("a section matched by FTS rides the result, a domain naming its linked notes and a flow none", async () => {
    const { indexPath, eventsDir } = await setupIndex([billingNote, ordersNote], bagOfWordsClient(), [billing, orders, orderToInvoice]);
    const deps = openRecall(indexPath, eventsDir, bagOfWordsClient());

    const result = await recall(deps, "invoice", 10000, "tool-call", []);

    expect(result.sections.map((candidate) => candidate.id).sort()).toEqual(["billing", "order-to-invoice"]);
    const domain = result.sections.find((candidate) => candidate.id === "billing")!;
    expect(domain.kind).toBe("domain");
    expect(domain.noteIds).toEqual([ulid(0)]);
    expect(domain.ftsRank).not.toBeNull();
    expect(domain.body).toBe("Billing issues invoices.\nledger");
    const flow = result.sections.find((candidate) => candidate.id === "order-to-invoice")!;
    expect(flow.kind).toBe("flow");
    expect(flow.noteIds).toEqual([]);
    expect(result.returnedIds).toEqual([ulid(0), ulid(1)]);
    const event = readEvents(eventsDir)[0]!;
    expect(event.domains).toEqual([]);
    const logged = event.sections as Array<{ id: string; kind: string; returned: boolean }>;
    expect(logged.filter((candidate) => candidate.returned).map((candidate) => candidate.id).sort()).toEqual(["billing", "order-to-invoice"]);
    // Every section with a vector is a candidate of the cosine channel, exactly as every note is;
    // orders scores zero against the query and is logged as not returned.
    expect(logged.find((candidate) => candidate.id === "orders")).toMatchObject({ kind: "domain", cosine: 0, returned: false });
  });

  test("at most RECALL_MAP_SECTIONS_MAX sections return while every candidate is logged", async () => {
    const three = [
      section({ id: "alpha" }, "alpha invoice domain"),
      section({ id: "beta" }, "beta invoice domain"),
      section({ id: "gamma" }, "gamma invoice domain"),
    ];
    const { indexPath, eventsDir } = await setupIndex([billingNote], bagOfWordsClient(), three);

    const result = await recall(openRecall(indexPath, eventsDir, bagOfWordsClient()), "invoice", 10000, "tool-call", []);

    expect(RECALL_MAP_SECTIONS_MAX).toBe(2);
    expect(result.sections.length).toBe(2);
    const logged = readEvents(eventsDir)[0]!.sections as Array<{ id: string; returned: boolean }>;
    expect(logged.length).toBe(3);
    expect(logged.filter((candidate) => candidate.returned).length).toBe(2);
  });

  test("a section reached by cosine alone passes the same threshold a note does", async () => {
    const near = section({ id: "near" }, "ledger postings reconcile");
    const far = section({ id: "far" }, "unrelated prose about nothing");
    const client = keyedClient(
      new Map([
        ["zzqq", [1, 0]],
        ["ledger postings reconcile", [1, 0]],
        ["unrelated prose about nothing", [0, 1]],
        ["invoice generation path", [0, 1]],
      ]),
    );
    const { indexPath, eventsDir } = await setupIndex([billingNote], client, [near, far]);

    const result = await recall(openRecall(indexPath, eventsDir, client), "zzqq", 10000, "tool-call", []);

    expect(result.sections.map((candidate) => candidate.id)).toEqual(["near"]);
    expect(result.sections[0]!.ftsRank).toBeNull();
    expect(result.sections[0]!.cosine).toBe(1);
    // The note scores zero and fails the threshold; the cold-start floor hands it back marked
    // low-confidence — the section channel has no such floor, so "far" stays out.
    expect(result.notes.map((note) => [note.id, note.lowConfidence])).toEqual([[ulid(0), true]]);
  });

  test("a domain filter keeps only the linked notes with dense ranks, logs them filtered, and scopes the sections", async () => {
    const { indexPath, eventsDir } = await setupIndex(
      [billingNote, ordersNote, strayNote],
      bagOfWordsClient(),
      [billing, orders, orderToInvoice],
    );
    const deps = openRecall(indexPath, eventsDir, bagOfWordsClient());

    const result = await recall(deps, "invoice", 10000, "tool-call", ["billing"]);

    expect(result.returnedIds).toEqual([ulid(0)]);
    expect(result.sections.map((candidate) => candidate.id).sort()).toEqual(["billing", "order-to-invoice"]);
    const event = readEvents(eventsDir)[0]!;
    expect(event.domains).toEqual(["billing"]);
    const candidates = event.candidates as Array<{ id: string; fts_rank: number | null; vector_rank: number | null }>;
    expect(candidates.map((candidate) => candidate.id)).toEqual([ulid(0)]);
    expect(candidates[0]!.fts_rank).toBe(1);
    expect(candidates[0]!.vector_rank).toBe(1);
    const logged = event.sections as Array<{ id: string }>;
    expect(logged.map((candidate) => candidate.id).sort()).toEqual(["billing", "order-to-invoice"]);
  });

  test("a domain anchored to a directory scopes recall to the notes anchored inside it", async () => {
    const nested: NoteSpec = { id: ulid(3), body: "invoice numbering inside billing", anchor: "src/billing/invoice.rb" };
    const sibling: NoteSpec = { id: ulid(4), body: "invoice numbering in the old file", anchor: "src/billing-old.rb" };
    const billingDirectory = section({ id: "billing", anchors: ["src/billing"] }, "Billing issues invoices.");
    const { indexPath, eventsDir } = await setupIndex([nested, sibling], bagOfWordsClient(), [billingDirectory]);

    const result = await recall(openRecall(indexPath, eventsDir, bagOfWordsClient()), "invoice", 10000, "tool-call", ["billing"]);

    expect(result.returnedIds).toEqual([ulid(3)]);
    expect(result.sections.map((candidate) => [candidate.id, candidate.noteIds])).toEqual([["billing", [ulid(3)]]]);
  });

  test("an unknown or malformed domain is refused before anything is ranked or logged", async () => {
    const { indexPath, eventsDir } = await setupIndex([billingNote], bagOfWordsClient(), [billing]);
    const deps = openRecall(indexPath, eventsDir, bagOfWordsClient());

    await expect(recall(deps, "invoice", 10000, "tool-call", ["nowhere"])).rejects.toThrow(RecallDomainError);
    await expect(recall(deps, "invoice", 10000, "tool-call", ["nowhere"])).rejects.toThrow('no map domain "nowhere"');
    await expect(recall(deps, "invoice", 10000, "tool-call", ["Billing"])).rejects.toThrow('no map domain "Billing"');
    await expect(recall(deps, "invoice", 10000, "tool-call", ["order-to-invoice"])).rejects.toThrow(RecallDomainError);
    expect(readEvents(eventsDir)).toEqual([]);
  });

  test("note ranking without a filter is byte-identical with and without sections in the index", async () => {
    const notes = [billingNote, ordersNote, strayNote];
    const bare = await setupIndex(notes, bagOfWordsClient());
    const mapped = await setupIndex(notes, bagOfWordsClient(), [billing, orders, orderToInvoice]);

    const withoutSections = await recall(openRecall(bare.indexPath, bare.eventsDir, bagOfWordsClient()), "invoice", 10000, "tool-call", []);
    const withSections = await recall(openRecall(mapped.indexPath, mapped.eventsDir, bagOfWordsClient()), "invoice", 10000, "tool-call", []);

    expect(withSections.returnedIds).toEqual(withoutSections.returnedIds);
    expect(withSections.notes).toEqual(withoutSections.notes);
    expect(readEvents(mapped.eventsDir)[0]!.candidates).toEqual(readEvents(bare.eventsDir)[0]!.candidates);
    expect(withoutSections.sections).toEqual([]);
  });

  // billing's anchor is a live file but its commit is not in the project repository, so its base is
  // unresolved and it carries the lost-base penalty: in fused order it falls below the flow that
  // depends on it.
  test("a named domain takes the first slot although a flow that depends on it outranks it", async () => {
    const { indexPath, eventsDir } = await setupIndex([billingNote, ordersNote], bagOfWordsClient(), [billing, orders, orderToInvoice]);

    const result = await recall(openRecall(indexPath, eventsDir, bagOfWordsClient()), "invoice", 10000, "tool-call", ["billing"]);

    expect(result.sections.map((candidate) => candidate.id)).toEqual(["billing", "order-to-invoice"]);
    const logged = readEvents(eventsDir)[0]!.sections as Array<{ id: string; returned: boolean }>;
    expect(logged.map((candidate) => [candidate.id, candidate.returned])).toEqual([
      ["billing", true],
      ["order-to-invoice", true],
    ]);
  });

  test("without a domain filter the same corpus keeps fused order: the flow comes first", async () => {
    const { indexPath, eventsDir } = await setupIndex([billingNote, ordersNote], bagOfWordsClient(), [billing, orders, orderToInvoice]);

    const result = await recall(openRecall(indexPath, eventsDir, bagOfWordsClient()), "invoice", 10000, "tool-call", []);

    expect(result.sections.map((candidate) => candidate.id)).toEqual(["order-to-invoice", "billing"]);
  });

  test("a named domain below the threshold still takes a slot, the flow below it does not, and the gap stays", async () => {
    const client = keyedClient(
      new Map([
        ["zzqq", [1, 0]],
        ["Billing issues invoices.", [0, 1]],
        ["Orders are placed by customers.", [0, 1]],
        ["An order becomes an invoice.", [0, 1]],
        ["invoice generation path", [0, 1]],
      ]),
    );
    const { indexPath, eventsDir } = await setupIndex([billingNote], client, [billing, orders, orderToInvoice]);

    const result = await recall(openRecall(indexPath, eventsDir, client), "zzqq", 10000, "tool-call", ["billing"]);

    expect(result.sections.map((candidate) => [candidate.id, candidate.ftsRank, candidate.cosine])).toEqual([["billing", null, 0]]);
    expect(result.gap).toBe(true);
    const event = readEvents(eventsDir)[0]!;
    expect(event.gap).toBe(true);
    const logged = event.sections as Array<{ id: string; returned: boolean }>;
    expect(logged.map((candidate) => [candidate.id, candidate.returned])).toEqual([
      ["billing", true],
      ["order-to-invoice", false],
    ]);
  });

  test("a named domain neither channel reached rides in degraded mode, logged with no ranks", async () => {
    const { indexPath, eventsDir } = await setupIndex([billingNote], offlineClient(), [billing, orders, orderToInvoice]);

    const result = await recall(openRecall(indexPath, eventsDir, offlineClient()), "zzqq", 10000, "tool-call", ["billing"]);

    expect(result.degraded).toBe(true);
    expect(result.sections.map((candidate) => candidate.id)).toEqual(["billing"]);
    expect(result.gap).toBe(true);
    expect(readEvents(eventsDir)[0]!.sections).toEqual([
      { id: "billing", kind: "domain", fts_rank: null, vector_rank: null, cosine: null, returned: true },
    ]);
  });

  test("two named domains take both slots ahead of a flow that outranks them", async () => {
    const { indexPath, eventsDir } = await setupIndex([billingNote, ordersNote], bagOfWordsClient(), [billing, orders, orderToInvoice]);

    const result = await recall(openRecall(indexPath, eventsDir, bagOfWordsClient()), "invoice", 10000, "tool-call", ["orders", "billing"]);

    expect(result.sections.map((candidate) => candidate.id)).toEqual(["billing", "orders"]);
    const logged = readEvents(eventsDir)[0]!.sections as Array<{ id: string; returned: boolean }>;
    expect(logged.map((candidate) => [candidate.id, candidate.returned])).toEqual([
      ["billing", true],
      ["orders", true],
      ["order-to-invoice", false],
    ]);
  });

  // billing is the only one the query reaches, so it leads. orders and shipping both miss it (no
  // lexical hit, cosine 0); the cosine channel breaks that tie by id, so orders ranks second and
  // shipping third. orders carries the lost-base penalty (a live anchor, a commit the project does
  // not hold) and shipping, without anchors, none — but drift orders only an exact relevance tie,
  // and dense channel ranks never produce one here, so the penalty does not demote orders.
  test("of three named domains the first two in fused order take the slots and the third is logged unreturned", async () => {
    const shipping = section({ id: "shipping" }, "Parcels leave the warehouse.");
    const { indexPath, eventsDir } = await setupIndex(
      [billingNote, ordersNote],
      bagOfWordsClient(),
      [billing, orders, shipping, orderToInvoice],
    );

    const result = await recall(
      openRecall(indexPath, eventsDir, bagOfWordsClient()),
      "invoice",
      10000,
      "tool-call",
      ["orders", "billing", "shipping"],
    );

    expect(result.sections.map((candidate) => candidate.id)).toEqual(["billing", "orders"]);
    const logged = readEvents(eventsDir)[0]!.sections as Array<{ id: string; returned: boolean }>;
    expect(logged.map((candidate) => [candidate.id, candidate.returned])).toEqual([
      ["billing", true],
      ["orders", true],
      ["shipping", false],
      ["order-to-invoice", false],
    ]);
  });
});
