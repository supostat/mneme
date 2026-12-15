import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveCorpus } from "../corpus";
import { EventWriter, readEvents } from "../events";
import { initRepo, runGit } from "../git";
import { phaseDocumentsFromSpec } from "./from-spec";
import type { GateReport } from "./gate-runner";
import { WORKFLOW_PHASE_DIR, applyMigration, planMigration } from "./migration";
import { parsePhaseDocument, serializePhaseDocument } from "./phase-document";
import type { PhaseDocument } from "./phase-document";
import { buildPhaseGraph } from "./phase-graph";
import type { RunDefinition, RunStatus, StepResult } from "./reducer";
import { restoreRuns } from "./run-events";
import { runAbandonedPayload, runMarkedStalePayload, runStartedPayload, stepAppliedPayload } from "./run-payloads";
import type { RunProvenance, StepApplication } from "./run-payloads";
import type { RunInspectionDeps } from "./run-survey";
import { findSpecHolders } from "./spec-holders";

// Every folder here is migrated by the real applyMigration from a real spec, and every run is seeded
// by real start and step events, so the holders are found over exactly what migrate and the engine
// write. projectRoot is a real git repository with a live "feature" branch and a deleted "gone" one,
// except in the indeterminate case, where it is no repository at all.

setDefaultTimeout(30_000);

const EM_DASH = String.fromCharCode(0x2014);
const SLUG = "holder-spec";
const OTHER_SLUG = "other-spec";
const LIVE_BRANCH = "feature";
const DELETED_BRANCH = "gone";
const fixedClock = () => new Date("2026-12-15T10:00:00.000Z");
const RETRIEVAL = { recallBudget: 2000, recallAnchors: {}, recallDomains: {} };

const RUN_A = "01ARZ3NDEKTSV4RRFFQ69G5FA0";
const RUN_B = "01ARZ3NDEKTSV4RRFFQ69G5FA1";
const RUN_C = "01ARZ3NDEKTSV4RRFFQ69G5FA2";
const RUN_D = "01ARZ3NDEKTSV4RRFFQ69G5FA3";
const RUN_E = "01ARZ3NDEKTSV4RRFFQ69G5FA4";

const SPEC_TEXT = [
  "# Knowledge",
  "",
  "- a holder is found by its slug or by an equal phase.",
  "",
  "# Gameplan",
  "",
  `### Phase 1: parse-input ${EM_DASH} parse`,
  "",
  "- [ ] parse the input",
  "",
  "**Done when (EXECUTABLE):**",
  "```",
  "bun test src/parse.test.ts",
  "```",
  "- the parse suite is green.",
  "",
  `### Phase 2: store-records ${EM_DASH} store`,
  "",
  "- [ ] store the records",
  "",
  "**Done when (EXECUTABLE):**",
  "```",
  "bun test src/store.test.ts",
  "```",
  "- the store suite is green.",
  "",
].join("\n");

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

interface Fixture {
  deps: RunInspectionDeps;
  writer: EventWriter;
  documents: PhaseDocument[];
}

async function makeFixture(projectIsRepository = true): Promise<Fixture> {
  const projectRoot = tempDir("mneme-holders-project-");
  if (projectIsRepository) {
    await initRepo(projectRoot);
    await runGit(projectRoot, ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "init"]);
    await runGit(projectRoot, ["branch", LIVE_BRANCH]);
    await runGit(projectRoot, ["branch", DELETED_BRANCH]);
    await runGit(projectRoot, ["branch", "-D", DELETED_BRANCH]);
  }
  const corpus = await resolveCorpus(projectRoot, { corpusHome: tempDir("mneme-holders-home-") });
  const specPath = join(projectRoot, `${SLUG}.md`);
  writeFileSync(specPath, SPEC_TEXT);
  const documents = phaseDocumentsFromSpec(SPEC_TEXT);
  await applyMigration(planMigration(documents, corpus.corpusDir, SLUG, fixedClock()), { specPath, corpus });
  const writer = new EventWriter(corpus.eventsDir, { sessionId: "s-holders", clock: fixedClock, mnemeVersion: "0.1.0" });
  return { deps: { corpus, projectRoot }, writer, documents };
}

function definitionOf(documents: PhaseDocument[], maxAttempts = 1, maxIterations = 10): RunDefinition {
  return {
    graph: buildPhaseGraph(documents),
    steps: [{ id: "implement", maxAttempts, onFail: { action: "escalate" } }],
    maxIterations,
  };
}

function bySlug(slug: string): RunProvenance {
  return { spec: { kind: "spec", slug, knowledge: null }, baseCommit: { kind: "no-commits" } };
}

const FROM_TEXTS: RunProvenance = { spec: { kind: "inline" }, baseCommit: { kind: "no-commits" } };

function start(
  fixture: Fixture,
  runId: string,
  branch: string,
  provenance: RunProvenance,
  definition: RunDefinition = definitionOf(fixture.documents),
): void {
  fixture.writer.append({
    ...runStartedPayload(runId, branch, definition, RETRIEVAL, provenance),
    type: "workflow_run_started",
  });
}

// A start written before schema v25 carries neither spec nor base_commit.
function startBeforeV25(fixture: Fixture, runId: string, definition: RunDefinition): void {
  const payload = runStartedPayload(runId, LIVE_BRANCH, definition, RETRIEVAL, FROM_TEXTS);
  delete payload.spec;
  delete payload.base_commit;
  fixture.writer.append({ ...payload, type: "workflow_run_started" });
}

function application(result: StepResult, attempt: number | null = null, gates: GateReport | null = null): StepApplication {
  return {
    result,
    attempt,
    gates,
    harvestedCount: null,
    dedupRejected: null,
    bundleNotes: null,
    usedNotes: null,
    gap: null,
    stagedNotes: null,
  };
}

function apply(fixture: Fixture, runId: string, applied: StepApplication): void {
  fixture.writer.append({ ...stepAppliedPayload(runId, LIVE_BRANCH, applied), type: "workflow_step_applied" });
}

const PASSED_GATES: GateReport = {
  passed: true,
  criterionResults: [
    {
      kind: "executable",
      description: "the parse suite is green.",
      command: "bun test src/parse.test.ts",
      passed: true,
      reason: "exit-zero",
      exitCode: 0,
      durationMs: 5,
      timeoutSeconds: 300,
      outputTail: [],
    },
  ],
  executableCount: 1,
  agentJudgedCount: 0,
};

function executeOnFirstPhase(fixture: Fixture, runId: string, outcome: "success" | "failure"): void {
  apply(fixture, runId, application({ kind: "recall", phaseId: "parse-input" }));
  apply(
    fixture,
    runId,
    application(
      { kind: "execute_step", phaseId: "parse-input", stepId: "implement", outcome },
      1,
      outcome === "success" ? PASSED_GATES : null,
    ),
  );
}

function statusesOf(fixture: Fixture): Record<string, RunStatus> {
  const statuses: Record<string, RunStatus> = {};
  for (const run of restoreRuns(readEvents(fixture.deps.corpus.eventsDir))) {
    if (run.kind === "restored") statuses[run.runId] = run.run.status;
  }
  return statuses;
}

function eventsBytes(fixture: Fixture): Record<string, string> {
  const directory = fixture.deps.corpus.eventsDir;
  const bytes: Record<string, string> = {};
  for (const name of readdirSync(directory).sort()) {
    bytes[name] = readFileSync(join(directory, name), "utf8");
  }
  return bytes;
}

function phaseFile(fixture: Fixture, id: string): string {
  return join(fixture.deps.corpus.corpusDir, WORKFLOW_PHASE_DIR, SLUG, `phase-${id}.md`);
}

describe("findSpecHolders by slug", () => {
  test("a running run started from this slug holds it; a run of another slug does not", async () => {
    const fixture = await makeFixture();
    start(fixture, RUN_A, LIVE_BRANCH, bySlug(SLUG));
    start(fixture, RUN_B, LIVE_BRANCH, bySlug(OTHER_SLUG));

    const holders = await findSpecHolders(fixture.deps, SLUG);

    expect(holders.holding).toEqual([
      { runId: RUN_A, branch: LIVE_BRANCH, reason: { kind: "slug" }, branchExistence: "exists" },
    ]);
    expect(holders.orphaned).toEqual([]);
  });
});

describe("findSpecHolders by an equal phase", () => {
  test("a run started from texts holds the spec when one of its phases equals a phase of the folder", async () => {
    const fixture = await makeFixture();
    const [parseInput] = fixture.documents;
    if (parseInput === undefined) throw new Error("the spec has no first phase");
    start(fixture, RUN_A, LIVE_BRANCH, FROM_TEXTS, definitionOf([parseInput]));

    const holders = await findSpecHolders(fixture.deps, SLUG);

    expect(holders.holding).toEqual([
      { runId: RUN_A, branch: LIVE_BRANCH, reason: { kind: "phase", phaseId: "parse-input" }, branchExistence: "exists" },
    ]);
  });

  test("a phase with the same id and other tasks is not the folder's phase", async () => {
    const fixture = await makeFixture();
    const [parseInput] = fixture.documents;
    if (parseInput === undefined) throw new Error("the spec has no first phase");
    start(fixture, RUN_A, LIVE_BRANCH, FROM_TEXTS, definitionOf([{ ...parseInput, tasks: ["parse something else"] }]));

    const holders = await findSpecHolders(fixture.deps, SLUG);

    expect(holders.holding).toEqual([]);
    expect(holders.orphaned).toEqual([]);
  });

  test("a run started before schema v25 with an equal phase holds the spec", async () => {
    const fixture = await makeFixture();
    startBeforeV25(fixture, RUN_A, definitionOf(fixture.documents));

    const holders = await findSpecHolders(fixture.deps, SLUG);

    expect(holders.holding.map((holder) => holder.reason)).toEqual([{ kind: "phase", phaseId: "parse-input" }]);
  });

  test("a phase file written with a Knowledge copy still equals the run's phase", async () => {
    const fixture = await makeFixture();
    const [parseInput] = fixture.documents;
    if (parseInput === undefined) throw new Error("the spec has no first phase");
    const path = phaseFile(fixture, "parse-input");
    writeFileSync(path, serializePhaseDocument({ ...parseInput, knowledge: ["a copy migrate wrote before"] }));
    expect(parsePhaseDocument(readFileSync(path, "utf8")).knowledge).toEqual(["a copy migrate wrote before"]);
    start(fixture, RUN_A, LIVE_BRANCH, FROM_TEXTS, definitionOf([parseInput]));

    const holders = await findSpecHolders(fixture.deps, SLUG);

    expect(holders.holding.map((holder) => holder.reason)).toEqual([{ kind: "phase", phaseId: "parse-input" }]);
  });
});

describe("findSpecHolders counts only unfinished runs", () => {
  test("complete, failed, escalated, abandoned and stale-marked runs of this slug do not hold it", async () => {
    const fixture = await makeFixture();
    const [parseInput] = fixture.documents;
    if (parseInput === undefined) throw new Error("the spec has no first phase");
    start(fixture, RUN_A, LIVE_BRANCH, bySlug(SLUG), definitionOf([parseInput]));
    executeOnFirstPhase(fixture, RUN_A, "success");
    apply(fixture, RUN_A, application({ kind: "harvest", phaseId: "parse-input" }));
    start(fixture, RUN_B, LIVE_BRANCH, bySlug(SLUG), definitionOf([parseInput], 2, 1));
    executeOnFirstPhase(fixture, RUN_B, "failure");
    start(fixture, RUN_C, LIVE_BRANCH, bySlug(SLUG), definitionOf([parseInput]));
    executeOnFirstPhase(fixture, RUN_C, "failure");
    start(fixture, RUN_D, LIVE_BRANCH, bySlug(SLUG));
    fixture.writer.append({ ...runAbandonedPayload(RUN_D, LIVE_BRANCH, "rescoped"), type: "workflow_run_abandoned" });
    start(fixture, RUN_E, LIVE_BRANCH, bySlug(SLUG));
    fixture.writer.append({ ...runMarkedStalePayload(RUN_E, LIVE_BRANCH), type: "workflow_run_marked_stale" });

    expect(statusesOf(fixture)).toEqual({
      [RUN_A]: "complete",
      [RUN_B]: "failed",
      [RUN_C]: "escalated",
      [RUN_D]: "running",
      [RUN_E]: "running",
    });
    const holders = await findSpecHolders(fixture.deps, SLUG);

    expect(holders.holding).toEqual([]);
    expect(holders.orphaned).toEqual([]);
  });
});

describe("findSpecHolders and the holder's branch", () => {
  test("a run on a branch proven missing is an orphan that does not hold the spec", async () => {
    const fixture = await makeFixture();
    start(fixture, RUN_A, DELETED_BRANCH, bySlug(SLUG));

    const holders = await findSpecHolders(fixture.deps, SLUG);

    expect(holders.holding).toEqual([]);
    expect(holders.orphaned).toEqual([
      { runId: RUN_A, branch: DELETED_BRANCH, reason: { kind: "slug" }, branchExistence: "missing" },
    ]);
  });

  test("a run whose branch git cannot answer for holds the spec, fail-closed", async () => {
    const fixture = await makeFixture(false);
    start(fixture, RUN_A, LIVE_BRANCH, bySlug(SLUG));

    const holders = await findSpecHolders(fixture.deps, SLUG);

    expect(holders.holding).toEqual([
      { runId: RUN_A, branch: LIVE_BRANCH, reason: { kind: "slug" }, branchExistence: "indeterminate" },
    ]);
    expect(holders.orphaned).toEqual([]);
  });
});

describe("findSpecHolders over a broken folder", () => {
  test("a phase file that does not parse matches nothing and does not throw", async () => {
    const fixture = await makeFixture();
    writeFileSync(phaseFile(fixture, "parse-input"), "not a phase document\n");
    const [parseInput] = fixture.documents;
    if (parseInput === undefined) throw new Error("the spec has no first phase");
    start(fixture, RUN_A, LIVE_BRANCH, FROM_TEXTS, definitionOf([parseInput]));
    start(fixture, RUN_B, LIVE_BRANCH, FROM_TEXTS, definitionOf(fixture.documents));

    const holders = await findSpecHolders(fixture.deps, SLUG);

    expect(holders.holding.map((holder) => [holder.runId, holder.reason])).toEqual([
      [RUN_B, { kind: "phase", phaseId: "store-records" }],
    ]);
  });
});

describe("findSpecHolders only reads", () => {
  test("the event log is byte-identical after the check and no stale mark is written for an orphan", async () => {
    const fixture = await makeFixture();
    start(fixture, RUN_A, LIVE_BRANCH, bySlug(SLUG));
    start(fixture, RUN_B, DELETED_BRANCH, bySlug(SLUG));
    const before = eventsBytes(fixture);

    const holders = await findSpecHolders(fixture.deps, SLUG);

    expect(holders.holding.map((holder) => holder.runId)).toEqual([RUN_A]);
    expect(holders.orphaned.map((holder) => holder.runId)).toEqual([RUN_B]);
    expect(eventsBytes(fixture)).toEqual(before);
    const staleMarks = readEvents(fixture.deps.corpus.eventsDir).filter(
      (event) => event.type === "workflow_run_marked_stale",
    );
    expect(staleMarks).toEqual([]);
  });
});
