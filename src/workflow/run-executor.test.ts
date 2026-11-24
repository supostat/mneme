import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../config";
import { resolveCorpus } from "../corpus";
import { EMBEDDING_DIMENSION, EMBEDDING_MODEL } from "../embeddings";
import type { EmbeddingsClient } from "../embeddings";
import { eventSchema } from "../event-schema";
import { EventWriter, readEvents } from "../events";
import type { StoredEvent } from "../events";
import { initRepo, runGit } from "../git";
import { rebuild } from "../index-db";
import type { MapSection } from "../map/map-section";
import { removeMapSection, writeMapSection } from "../map/map-store";
import { serializeNote } from "../note";
import type { NoteFrontmatter } from "../note";
import type { StagingDeps } from "../staging";
import { MemoryStepError } from "./memory-steps";
import { buildPhaseGraph } from "./phase-graph";
import type { DoneWhenCriterion, PhaseDocument } from "./phase-document";
import { initialRun } from "./reducer";
import type { ExecuteStepDirective, HarvestDirective, RunDefinition } from "./reducer";
import { pendingDirectiveOf, restoreRuns } from "./run-events";
import type { ReadableRun } from "./run-events";
import { applyGatedFinalStep, applyHarvest, runEngineSteps } from "./run-executor";
import { runStartedPayload } from "./run-payloads";
import type { RunProvenance } from "./run-payloads";

// Seeded starts record the provenance of a run started from phase texts; no test here reads it.
const INLINE_PROVENANCE: RunProvenance = { spec: { kind: "inline" }, baseCommit: { kind: "no-commits" } };

const fixedClock = () => new Date("2026-07-06T10:00:00.000Z");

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

async function buildProjectRepo(): Promise<{ projectRoot: string; commit: string }> {
  const projectRoot = mkdtempSync(join(tmpdir(), "mneme-executor-proj-"));
  await initRepo(projectRoot);
  mkdirSync(join(projectRoot, "src"), { recursive: true });
  writeFileSync(join(projectRoot, "src/a.ts"), "content\n");
  await runGit(projectRoot, ["add", "."]);
  const committed = await runGit(projectRoot, [
    "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "init",
  ]);
  if (committed.exitCode !== 0) throw new Error(committed.stderr);
  const commit = (await runGit(projectRoot, ["rev-parse", "HEAD"])).stdout.trim();
  return { projectRoot, commit };
}

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

// remember() validates every minted id against the note-id grammar, so the factory must produce
// real ULIDs for any test that stages an artifact.
function ulid(n: number): string {
  return "01ARZ3NDEKTSV4RRFFQ69G5F" + CROCKFORD[Math.floor(n / 32) % 32]! + CROCKFORD[n % 32]!;
}

async function makeDeps(projectRoot: string): Promise<StagingDeps> {
  const corpusHome = mkdtempSync(join(tmpdir(), "mneme-executor-home-"));
  const corpus = await resolveCorpus(projectRoot, { corpusHome, clock: fixedClock });
  const eventWriter = new EventWriter(corpus.eventsDir, {
    sessionId: "s-executor",
    mnemeVersion: "0.1.0",
    clock: fixedClock,
  });
  let counter = 0;
  return { corpus, projectRoot, config: defaultConfig(), clock: fixedClock, idFactory: () => ulid(counter++), embeddings: bagClient(), eventWriter };
}

const GREEN = [{ kind: "executable" as const, description: "green", command: "true", timeoutSeconds: null }];

function phase(id: string, deps: string[] = []): PhaseDocument {
  return {
    id,
    deps,
    agentRole: "coder",
    description: `work on ${id} module ranking probe`,
    tasks: ["do the work"],
    doneWhen: GREEN,
    knowledge: [],
  };
}

function twoPhaseDefinition(): RunDefinition {
  return {
    graph: buildPhaseGraph([phase("phase-one"), phase("phase-two", ["phase-one"])]),
    steps: [{ id: "implement", maxAttempts: 1, onFail: { action: "escalate" } }],
    maxIterations: 20,
  };
}

function activeRunFrom(definition: RunDefinition): ReadableRun {
  return {
    kind: "restored",
    runId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
    branch: "main",
    definition,
    retrieval: { recallBudget: 2000, recallAnchors: {}, recallDomains: {} },
    run: initialRun(definition),
    startedTs: "2026-07-06T10:00:00.000Z",
    lastActivityTs: "2026-07-06T10:00:00.000Z",
    failedGatesHistory: [],
    lastInconclusiveGate: null,
    bundleNotesByPhase: {},
    provenance: null,
  };
}

function recallEventCount(deps: StagingDeps): number {
  return readEvents(deps.corpus.eventsDir).filter(
    (event: StoredEvent) => event.type === "workflow_step_applied" && event.result_kind === "recall",
  ).length;
}

function writeAcceptedNote(
  deps: StagingDeps,
  id: string,
  body: string,
  commit: string,
  anchors: string[] = ["src/a.ts"],
): void {
  const frontmatter: NoteFrontmatter = {
    id,
    type: "decision",
    anchors,
    commit,
    created: "2026-07-06T10:00:00.000Z",
  };
  writeFileSync(join(deps.corpus.notesDir, `${id}.md`), serializeNote({ frontmatter, body }));
}

async function closePhaseOne(deps: StagingDeps, active: ReadableRun): Promise<void> {
  await runEngineSteps(deps, active); // drains phase-one recall -> execute_step
  const executeStep = pendingDirectiveOf(active);
  if (executeStep.kind !== "execute_step") throw new Error(`expected execute_step, got ${executeStep.kind}`);
  await applyGatedFinalStep(deps, active, executeStep as ExecuteStepDirective, []); // green gate -> harvest
  const harvest = pendingDirectiveOf(active);
  if (harvest.kind !== "harvest") throw new Error(`expected harvest, got ${harvest.kind}`);
  await applyHarvest(deps, active, harvest as HarvestDirective, []); // closes phase-one
}

describe("runEngineSteps executes recall at call entry", () => {
  test("draining a pending recall appends exactly one recall event and yields execute_step", async () => {
    const { projectRoot } = await buildProjectRepo();
    const deps = await makeDeps(projectRoot);
    const active = activeRunFrom(twoPhaseDefinition());

    const sections = await runEngineSteps(deps, active);

    expect(sections.some((section) => section.includes('Recall bundle for phase "phase-one"'))).toBe(true);
    expect(recallEventCount(deps)).toBe(1);
    expect(pendingDirectiveOf(active).kind).toBe("execute_step");
  });
});

describe("applyHarvest defers the next phase's recall (lazy)", () => {
  test("closing a phase leaves the next recall PENDING and emits no recall event for it", async () => {
    const { projectRoot } = await buildProjectRepo();
    const deps = await makeDeps(projectRoot);
    const active = activeRunFrom(twoPhaseDefinition());

    await closePhaseOne(deps, active);

    // Phase two's recall is pending but NOT executed by the harvest: still exactly one recall event.
    const pending = pendingDirectiveOf(active);
    expect(pending.kind).toBe("recall");
    expect(pending.kind === "recall" ? pending.phaseId : "").toBe("phase-two");
    expect(recallEventCount(deps)).toBe(1);

    // The next call executes it: now two recall events and an execute_step for phase two.
    await runEngineSteps(deps, active);
    expect(recallEventCount(deps)).toBe(2);
    const executeStep = pendingDirectiveOf(active);
    expect(executeStep.kind === "execute_step" ? executeStep.phaseId : "").toBe("phase-two");
  });

  test("a note accepted between the boundary and the next call is in phase two's bundle", async () => {
    const { projectRoot, commit } = await buildProjectRepo();
    const deps = await makeDeps(projectRoot);
    const active = activeRunFrom(twoPhaseDefinition());

    await closePhaseOne(deps, active); // phase two's recall is now pending, not yet compiled

    // Simulate a human accepting a note during the boundary pause: it lands in notes/ and the index is
    // rebuilt, exactly as staging_resolve accept does.
    const noteBody = "phase two module ranking closure evidence note";
    writeAcceptedNote(deps, "01ARZ3NDEKTSV4RRFFQ69G5FB0", noteBody, commit);
    await rebuild({
      indexPath: deps.corpus.indexPath,
      notesDir: deps.corpus.notesDir, mapDir: deps.corpus.mapDir, commitIdentitiesDir: deps.corpus.commitIdentitiesDir,
      projectRoot,
      embeddings: deps.embeddings,
      eventWriter: deps.eventWriter,
      clock: fixedClock,
    });

    const sections = await runEngineSteps(deps, active); // begins phase two, compiling its bundle now

    const bundle = sections.find((section) => section.includes('Recall bundle for phase "phase-two"'));
    expect(bundle).toBeDefined();
    expect(bundle).toContain(noteBody);
  });
});

describe("applyHarvest dedup visibility", () => {
  test("a duplicate artifact is counted out of harvested_n and named in dedup_rejected", async () => {
    const { projectRoot, commit } = await buildProjectRepo();
    const deps = await makeDeps(projectRoot);
    const active = activeRunFrom(twoPhaseDefinition());
    writeAcceptedNote(
      deps,
      ulid(200),
      "Decision: use sqlite for the index\nRationale: single-file disposable cache",
      commit,
    );
    await rebuild({
      indexPath: deps.corpus.indexPath,
      notesDir: deps.corpus.notesDir, mapDir: deps.corpus.mapDir, commitIdentitiesDir: deps.corpus.commitIdentitiesDir,
      projectRoot,
      embeddings: deps.embeddings,
      eventWriter: deps.eventWriter,
      clock: fixedClock,
    });
    await runEngineSteps(deps, active);
    const executeStep = pendingDirectiveOf(active);
    if (executeStep.kind !== "execute_step") throw new Error(`expected execute_step, got ${executeStep.kind}`);
    await applyGatedFinalStep(deps, active, executeStep as ExecuteStepDirective, []);
    const harvest = pendingDirectiveOf(active);
    if (harvest.kind !== "harvest") throw new Error(`expected harvest, got ${harvest.kind}`);

    const sections = await applyHarvest(deps, active, harvest as HarvestDirective, [
      {
        kind: "decision",
        decision: "use sqlite for the index",
        rationale: "single-file disposable cache",
        anchors: ["src/a.ts"],
      },
      {
        kind: "decision",
        decision: "keep flat files as the corpus truth",
        rationale: "the index is a disposable cache",
        anchors: ["src/a.ts"],
      },
    ]);

    expect(sections[0]).toContain('Harvested 1 artifact(s) for phase "phase-one"');
    expect(sections[0]).toContain("1 artifact(s) were dropped as duplicates");
    const harvestEvents = readEvents(deps.corpus.eventsDir).filter(
      (event: StoredEvent) => event.type === "workflow_step_applied" && event.result_kind === "harvest",
    );
    expect(harvestEvents.length).toBe(1);
    expect(harvestEvents[0]!.harvested_n).toBe(1);
    const rejected = harvestEvents[0]!.dedup_rejected as Array<{ nearest_id: string; similarity: number }>;
    expect(rejected.length).toBe(1);
    expect(rejected[0]!.nearest_id).toBe(ulid(200));
    expect(rejected[0]!.similarity).toBeGreaterThan(0.9);
  });

  test("a harvest with no duplicates records an empty rejection list, not silence", async () => {
    const { projectRoot } = await buildProjectRepo();
    const deps = await makeDeps(projectRoot);
    const active = activeRunFrom(twoPhaseDefinition());

    await closePhaseOne(deps, active);

    const harvestEvents = readEvents(deps.corpus.eventsDir).filter(
      (event: StoredEvent) => event.type === "workflow_step_applied" && event.result_kind === "harvest",
    );
    expect(harvestEvents.length).toBe(1);
    expect(harvestEvents[0]!.dedup_rejected).toEqual([]);
    expect(harvestEvents[0]!.harvested_n).toBe(0);
  });
});

describe("applyHarvest on the last phase reaches a terminal, not a boundary", () => {
  test("closing the final phase leaves a run_complete directive, never a pending recall", async () => {
    const { projectRoot } = await buildProjectRepo();
    const deps = await makeDeps(projectRoot);
    const active = activeRunFrom({
      graph: buildPhaseGraph([phase("only-phase")]),
      steps: [{ id: "implement", maxAttempts: 1, onFail: { action: "escalate" } }],
      maxIterations: 20,
    });

    await runEngineSteps(deps, active);
    const executeStep = pendingDirectiveOf(active);
    await applyGatedFinalStep(deps, active, executeStep as ExecuteStepDirective, []);
    const harvest = pendingDirectiveOf(active);
    await applyHarvest(deps, active, harvest as HarvestDirective, []);

    expect(pendingDirectiveOf(active).kind).toBe("run_complete");
    expect(recallEventCount(deps)).toBe(1);
  });
});

// The live executor and the restore fold are the ONLY two writers of the failed-gates history and
// must stay symmetric: what the executor accumulates in this process, a fresh session must rebuild
// from the log alone.
describe("applyGatedFinalStep mirrors the failed-gates history", () => {
  function judgedDefinition(): RunDefinition {
    return {
      graph: buildPhaseGraph([
        {
          ...phase("only-phase"),
          doneWhen: [...GREEN, { kind: "agent-judged", description: "review approves" }],
        },
      ]),
      steps: [{ id: "implement", maxAttempts: 3, onFail: { action: "escalate" } }],
      maxIterations: 20,
    };
  }

  test("each failed gate appends a record, a passed gate clears the history whole", async () => {
    const { projectRoot } = await buildProjectRepo();
    const deps = await makeDeps(projectRoot);
    const active = activeRunFrom(judgedDefinition());
    await runEngineSteps(deps, active);

    await applyGatedFinalStep(deps, active, pendingDirectiveOf(active) as ExecuteStepDirective, [
      [{ vote: "fail", remarks: "the parser drops the last line" }],
    ]);
    expect(active.failedGatesHistory.map((record) => record.attempt)).toEqual([1]);

    await applyGatedFinalStep(deps, active, pendingDirectiveOf(active) as ExecuteStepDirective, [
      [{ vote: "fail", remarks: "the helper name abbreviates" }],
    ]);
    expect(active.failedGatesHistory.map((record) => record.attempt)).toEqual([1, 2]);
    expect(active.failedGatesHistory[0]!.failRemarks).toEqual([
      { criterionDescription: "review approves", remarks: ["the parser drops the last line"] },
    ]);

    await applyGatedFinalStep(deps, active, pendingDirectiveOf(active) as ExecuteStepDirective, [[{ vote: "pass" }]]);
    expect(active.failedGatesHistory).toEqual([]);
  });

  test("the restore fold rebuilds the same history the live path accumulated", async () => {
    const { projectRoot } = await buildProjectRepo();
    const deps = await makeDeps(projectRoot);
    const definition = judgedDefinition();
    const active = activeRunFrom(definition);
    deps.eventWriter.append({
      ...runStartedPayload(active.runId, active.branch, definition, active.retrieval, INLINE_PROVENANCE),
      type: "workflow_run_started",
    });
    await runEngineSteps(deps, active);

    await applyGatedFinalStep(deps, active, pendingDirectiveOf(active) as ExecuteStepDirective, [
      [{ vote: "fail", remarks: "the parser drops the last line" }],
    ]);
    await applyGatedFinalStep(deps, active, pendingDirectiveOf(active) as ExecuteStepDirective, [
      [{ vote: "fail", remarks: "the helper name abbreviates" }],
    ]);

    const restored = restoreRuns(readEvents(deps.corpus.eventsDir)).find((run) => run.kind === "restored");
    if (restored === undefined || restored.kind !== "restored") throw new Error("expected a restored run");
    expect(restored.failedGatesHistory).toEqual(active.failedGatesHistory);
  });
});

// Every clock read advances 1 ms, so two events share a ts only when one append wrote them.
function withTickingClock(deps: StagingDeps): StagingDeps {
  let elapsedMs = 0;
  const clock = () => new Date(Date.parse("2026-07-06T10:00:00.000Z") + elapsedMs++);
  return { ...deps, eventWriter: new EventWriter(deps.corpus.eventsDir, { sessionId: "s-executor", mnemeVersion: "0.1.0", clock }) };
}

function loggedEventsOf(deps: StagingDeps): StoredEvent[] {
  const events = readEvents(deps.corpus.eventsDir);
  for (const event of events) {
    const parsed = eventSchema.safeParse(event);
    if (!parsed.success) throw new Error(`event ${event.type} failed schema: ${JSON.stringify(parsed.error.issues)}`);
  }
  return events;
}

function finishedEventsOf(deps: StagingDeps): StoredEvent[] {
  return loggedEventsOf(deps).filter((event) => event.type === "workflow_run_finished");
}

// The run's one finish sits on the line right after the step that finished it, with the same ts.
function expectFinishedRightAfterItsStep(deps: StagingDeps, active: ReadableRun, status: string, resultKind: string): void {
  const events = loggedEventsOf(deps);
  const finishedAt = events.flatMap((event, index) => (event.type === "workflow_run_finished" ? [index] : []));
  expect(finishedAt).toHaveLength(1);
  const step = events[finishedAt[0]! - 1]!;
  const finished = events[finishedAt[0]!]!;
  expect(step).toMatchObject({ type: "workflow_step_applied", run_id: active.runId, result_kind: resultKind });
  expect(finished).toMatchObject({ run_id: active.runId, branch: active.branch, status });
  expect(finished.ts).toBe(step.ts);
}

describe("recordStep writes workflow_run_finished on the step that finishes the run (v26)", () => {
  function singlePhaseDefinition(doneWhen: DoneWhenCriterion[], maxIterations = 20): RunDefinition {
    return {
      graph: buildPhaseGraph([{ ...phase("only-phase"), doneWhen }]),
      steps: [{ id: "implement", maxAttempts: 1, onFail: { action: "escalate" } }],
      maxIterations,
    };
  }

  test("a harvest that closes the last phase finishes the run as complete", async () => {
    const { projectRoot } = await buildProjectRepo();
    const deps = withTickingClock(await makeDeps(projectRoot));
    const active = activeRunFrom(singlePhaseDefinition(GREEN));

    await runEngineSteps(deps, active);
    await applyGatedFinalStep(deps, active, pendingDirectiveOf(active) as ExecuteStepDirective, []);
    expect(finishedEventsOf(deps)).toEqual([]);
    await applyHarvest(deps, active, pendingDirectiveOf(active) as HarvestDirective, []);

    expect(active.run.status).toBe("complete");
    expectFinishedRightAfterItsStep(deps, active, "complete", "harvest");
  });

  test("a green gate with the iterations spent writes no finish; the harvest after it finishes the run as failed", async () => {
    const { projectRoot } = await buildProjectRepo();
    const deps = withTickingClock(await makeDeps(projectRoot));
    const active = activeRunFrom({ ...twoPhaseDefinition(), maxIterations: 1 });

    await runEngineSteps(deps, active);
    await applyGatedFinalStep(deps, active, pendingDirectiveOf(active) as ExecuteStepDirective, []);
    expect(active.run.status).toBe("running");
    expect(finishedEventsOf(deps)).toEqual([]);
    await applyHarvest(deps, active, pendingDirectiveOf(active) as HarvestDirective, []);

    expect(active.run.status).toBe("failed");
    expectFinishedRightAfterItsStep(deps, active, "failed", "harvest");
  });

  test("a red gate on the last attempt finishes the run as escalated", async () => {
    const { projectRoot } = await buildProjectRepo();
    const deps = withTickingClock(await makeDeps(projectRoot));
    const red: DoneWhenCriterion[] = [{ kind: "executable", description: "red", command: "false", timeoutSeconds: null }];
    const active = activeRunFrom(singlePhaseDefinition(red));

    await runEngineSteps(deps, active);
    await applyGatedFinalStep(deps, active, pendingDirectiveOf(active) as ExecuteStepDirective, []);

    expect(active.run.status).toBe("escalated");
    expectFinishedRightAfterItsStep(deps, active, "escalated", "execute_step");
  });

  test("recall, a green gate and a harvest that opens the next phase write no finish", async () => {
    const { projectRoot } = await buildProjectRepo();
    const deps = withTickingClock(await makeDeps(projectRoot));
    const active = activeRunFrom(twoPhaseDefinition());

    await closePhaseOne(deps, active);

    expect(active.run.status).toBe("running");
    expect(finishedEventsOf(deps)).toEqual([]);
  });
});

// The live run advances in one place, so no caller can apply a step without writing its events.
describe("a live run advances only through recordStep", () => {
  const appliedOutsideTheReducer = /(?<!function )\bapplyStepResult\(/g;

  test("applyStepResult is called once by recordStep and once by the restore fold, nowhere else", () => {
    const sources = readdirSync(import.meta.dir).filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"));
    const callers = sources.flatMap((name) => {
      const calls = [...readFileSync(join(import.meta.dir, name), "utf8").matchAll(appliedOutsideTheReducer)].length;
      return calls === 0 ? [] : [{ name, calls }];
    });
    expect(callers.sort((left, right) => left.name.localeCompare(right.name))).toEqual([
      { name: "run-events.ts", calls: 1 },
      { name: "run-executor.ts", calls: 1 },
    ]);
  });

  test("no source in src names appendStepApplied", () => {
    const srcDir = join(import.meta.dir, "..");
    const sources = readdirSync(srcDir, { recursive: true, encoding: "utf8" }).filter(
      (path) => path.endsWith(".ts") && !path.endsWith(".test.ts"),
    );
    const naming = sources.filter((path) => readFileSync(join(srcDir, path), "utf8").includes("appendStepApplied"));
    expect(naming).toEqual([]);
  });
});

describe("the reducer stays memory-agnostic", () => {
  test("reducer.ts imports nothing from the memory subsystem", () => {
    const source = readFileSync(join(import.meta.dir, "reducer.ts"), "utf8");
    const importSources = [...source.matchAll(/from "([^"]+)"/g)].map((match) => match[1]!);
    const forbidden = ["memory-steps", "recall", "staging", "index-db", "corpus", "embeddings", "/events"];
    const leaked = importSources.filter((from) => forbidden.some((needle) => from.includes(needle)));
    expect(leaked).toEqual([]);
  });
});

describe("runEngineSteps records the bundle composition it compiled", () => {
  function recallEvents(deps: StagingDeps): StoredEvent[] {
    return readEvents(deps.corpus.eventsDir).filter(
      (event: StoredEvent) => event.type === "workflow_step_applied" && event.result_kind === "recall",
    );
  }

  test("the recall event names the notes of the bundle the agent received, with their types", async () => {
    const { projectRoot, commit } = await buildProjectRepo();
    const deps = await makeDeps(projectRoot);
    const noteId = "01ARZ3NDEKTSV4RRFFQ69G5FB7";
    const noteBody = "phase one module ranking probe closure evidence";
    writeAcceptedNote(deps, noteId, noteBody, commit);
    await rebuild({
      indexPath: deps.corpus.indexPath,
      notesDir: deps.corpus.notesDir, mapDir: deps.corpus.mapDir, commitIdentitiesDir: deps.corpus.commitIdentitiesDir,
      projectRoot,
      embeddings: deps.embeddings,
      eventWriter: deps.eventWriter,
      clock: fixedClock,
    });
    const active = activeRunFrom(twoPhaseDefinition());

    const sections = await runEngineSteps(deps, active);

    // What the event claims is exactly what the agent was handed.
    const bundleText = sections.find((section) => section.includes('Recall bundle for phase "phase-one"'))!;
    expect(bundleText).toContain(noteBody);
    expect(recallEvents(deps)[0]!.bundle_notes).toEqual([{ id: noteId, type: "decision" }]);
    // And the live run carries the same composition, so a harvest in THIS session can check against it
    // without re-reading the log.
    expect(active.bundleNotesByPhase).toEqual({ "phase-one": [{ id: noteId, type: "decision" }] });
  });

  test("an empty corpus yields an empty composition, not a missing one", async () => {
    const { projectRoot } = await buildProjectRepo();
    const deps = await makeDeps(projectRoot);
    const active = activeRunFrom(twoPhaseDefinition());

    await runEngineSteps(deps, active);

    expect(recallEvents(deps)[0]!.bundle_notes).toEqual([]);
    expect(active.bundleNotesByPhase["phase-one"]).toEqual([]);
  });

  test("the composition survives a restore from the log alone", async () => {
    const { projectRoot, commit } = await buildProjectRepo();
    const deps = await makeDeps(projectRoot);
    const noteId = "01ARZ3NDEKTSV4RRFFQ69G5FB8";
    writeAcceptedNote(deps, noteId, "phase one module ranking probe restored evidence", commit);
    await rebuild({
      indexPath: deps.corpus.indexPath,
      notesDir: deps.corpus.notesDir, mapDir: deps.corpus.mapDir, commitIdentitiesDir: deps.corpus.commitIdentitiesDir,
      projectRoot,
      embeddings: deps.embeddings,
      eventWriter: deps.eventWriter,
      clock: fixedClock,
    });
    const definition = twoPhaseDefinition();
    const active = activeRunFrom(definition);
    deps.eventWriter.append({
      ...runStartedPayload(active.runId, active.branch, definition, active.retrieval, INLINE_PROVENANCE),
      type: "workflow_run_started",
    });
    await runEngineSteps(deps, active);

    const restored = restoreRuns(readEvents(deps.corpus.eventsDir)).find((run) => run.kind === "restored");

    expect(restored?.kind).toBe("restored");
    expect(restored?.kind === "restored" ? restored.bundleNotesByPhase : {}).toEqual({
      "phase-one": [{ id: noteId, type: "decision" }],
    });
  });
});

describe("applyHarvest refuses a declaration before anything is written", () => {
  test("a stranger id throws and stages NOTHING — the artifacts never reach the corpus", async () => {
    const { projectRoot } = await buildProjectRepo();
    const deps = await makeDeps(projectRoot);
    const active = activeRunFrom(twoPhaseDefinition());
    await runEngineSteps(deps, active);
    await applyGatedFinalStep(deps, active, pendingDirectiveOf(active) as ExecuteStepDirective, []);
    const harvest = pendingDirectiveOf(active) as HarvestDirective;
    const artifacts = [
      {
        kind: "decision" as const,
        decision: "the declaration guard runs first",
        rationale: "so a refused call leaves no trace",
        anchors: ["src/a.ts"],
      },
    ];

    await expect(
      applyHarvest(deps, active, harvest, artifacts, [
        { id: "01ARZ3NDEKTSV4RRFFQ69G5FC9", evidence: "claimed, but never surfaced" },
      ]),
    ).rejects.toThrow(/recall bundle/);

    expect(readdirSync(deps.corpus.stagingDir).length).toBe(0);
    expect(readEvents(deps.corpus.eventsDir).some((event) => event.result_kind === "harvest")).toBe(false);
    // The directive is untouched, so the correct call still closes the phase.
    expect(pendingDirectiveOf(active).kind).toBe("harvest");
  });

  test("an artifact over the body limit refuses the whole harvest and stages NOTHING", async () => {
    const { projectRoot } = await buildProjectRepo();
    const deps = await makeDeps(projectRoot);
    const active = activeRunFrom(twoPhaseDefinition());
    await runEngineSteps(deps, active);
    await applyGatedFinalStep(deps, active, pendingDirectiveOf(active) as ExecuteStepDirective, []);
    const harvest = pendingDirectiveOf(active) as HarvestDirective;
    const artifacts = [
      { kind: "decision" as const, decision: "fits", rationale: "short", anchors: ["src/a.ts"] },
      { kind: "decision" as const, decision: "fits too", rationale: "short", anchors: ["src/a.ts"] },
      { kind: "decision" as const, decision: "x".repeat(1500), rationale: "spills", anchors: ["src/a.ts"] },
    ];

    await expect(applyHarvest(deps, active, harvest, artifacts, [])).rejects.toThrow(
      "harvest artifact 3 (decision) renders to 1528 code points — 28 over the 1500 limit " +
        "(the template prefix takes 22); nothing was staged",
    );

    expect(readdirSync(deps.corpus.stagingDir).length).toBe(0);
    expect(readEvents(deps.corpus.eventsDir).some((event) => event.result_kind === "harvest")).toBe(false);
    expect(pendingDirectiveOf(active).kind).toBe("harvest");
  });
});

// These run the REAL gate runner: a script that sleeps past its one-second limit is the only way to
// prove the executor reads a genuine timeout report, not a hand-built one.
describe("applyGatedFinalStep on a gate whose every red criterion timed out", () => {
  const SLOW: DoneWhenCriterion = {
    kind: "executable",
    description: "slow suite",
    command: "bun sleep.ts",
    timeoutSeconds: 1,
  };
  const RED: DoneWhenCriterion = {
    kind: "executable",
    description: "red suite",
    command: "false",
    timeoutSeconds: null,
  };

  function gatedDefinition(doneWhen: DoneWhenCriterion[]): RunDefinition {
    return {
      graph: buildPhaseGraph([{ ...phase("only-phase"), doneWhen }]),
      steps: [{ id: "implement", maxAttempts: 2, onFail: { action: "escalate" } }],
      maxIterations: 20,
    };
  }

  interface SlowProject {
    deps: StagingDeps;
    active: ReadableRun;
  }

  async function slowProject(doneWhen: DoneWhenCriterion[]): Promise<SlowProject> {
    const { projectRoot } = await buildProjectRepo();
    writeFileSync(join(projectRoot, "sleep.ts"), "await Bun.sleep(60_000);\n");
    const deps = await makeDeps(projectRoot);
    const definition = gatedDefinition(doneWhen);
    const active = activeRunFrom(definition);
    deps.eventWriter.append({
      ...runStartedPayload(active.runId, active.branch, definition, active.retrieval, INLINE_PROVENANCE),
      type: "workflow_run_started",
    });
    await runEngineSteps(deps, active);
    return { deps, active };
  }

  async function submitFinalStep(deps: StagingDeps, active: ReadableRun): Promise<string[]> {
    const pending = pendingDirectiveOf(active) as ExecuteStepDirective;
    const [verdict] = await applyGatedFinalStep(deps, active, pending, []);
    return verdict!.split("\n");
  }

  test("the verdict is INCONCLUSIVE, the attempt is kept and the log records the gates' verdict", async () => {
    const { deps, active } = await slowProject([SLOW]);

    const lines = await submitFinalStep(deps, active);

    expect(lines[0]).toBe("Gate verdict for only-phase/implement (attempt 1): INCONCLUSIVE");
    expect(lines[1]).toBe(
      "Every red criterion timed out, so the attempt was not consumed; environment re-runs left: 1.",
    );
    expect(lines[2]).toMatch(/^FAIL slow suite \[timeout · \d+\.\d s, limit 1 s\]$/);
    expect(pendingDirectiveOf(active)).toMatchObject({ kind: "execute_step", attempt: 1 });
    const applied = readEvents(deps.corpus.eventsDir).filter((event) => event.type === "workflow_step_applied");
    expect(applied.at(-1)).toMatchObject({ outcome: "inconclusive", attempt: 1 });
  }, 20_000);

  test("the restore fold rebuilds the run and the record the live path produced", async () => {
    const { deps, active } = await slowProject([SLOW]);

    await submitFinalStep(deps, active);

    const restored = restoreRuns(readEvents(deps.corpus.eventsDir)).find((run) => run.kind === "restored");
    if (restored === undefined || restored.kind !== "restored") throw new Error("expected a restored run");
    expect(restored.run).toEqual(active.run);
    expect(restored.lastInconclusiveGate).toEqual(active.lastInconclusiveGate);
    expect(restored.lastInconclusiveGate?.timedOut[0]?.timeoutSeconds).toBe(1);
  }, 20_000);

  test("an environment re-run leaves the failed-gates history as it was", async () => {
    const { deps, active } = await slowProject([SLOW]);
    const earlier = [{ phaseId: "only-phase", stepId: "implement", attempt: 1, failRemarks: [] }];
    active.failedGatesHistory = [...earlier];

    await submitFinalStep(deps, active);

    expect(active.failedGatesHistory).toEqual(earlier);
  }, 20_000);

  test("a timeout beside a red exit is a plain failure that spends the attempt", async () => {
    const { deps, active } = await slowProject([SLOW, RED]);

    const lines = await submitFinalStep(deps, active);

    expect(lines[0]).toBe("Gate verdict for only-phase/implement (attempt 1): FAIL");
    expect(active.lastInconclusiveGate).toBeNull();
    expect(pendingDirectiveOf(active)).toMatchObject({ kind: "execute_step", attempt: 2 });
  }, 20_000);

  test("an environment re-run writes no finish", async () => {
    const { deps, active } = await slowProject([SLOW]);

    await submitFinalStep(deps, active);

    expect(active.run.status).toBe("running");
    expect(readEvents(deps.corpus.eventsDir).filter((event) => event.type === "workflow_run_finished")).toEqual([]);
  }, 20_000);

  test("the third timeout of an attempt is counted as a failure and says so", async () => {
    const { deps, active } = await slowProject([SLOW]);
    await submitFinalStep(deps, active);
    await submitFinalStep(deps, active);

    const lines = await submitFinalStep(deps, active);

    expect(lines[0]).toBe("Gate verdict for only-phase/implement (attempt 1): FAIL");
    expect(lines[1]).toBe("Timeout counted as a failure: 2 environment re-runs already spent on attempt 1.");
    expect(pendingDirectiveOf(active)).toMatchObject({ kind: "execute_step", attempt: 2 });
  }, 30_000);
});

// Real deps end to end: the genuine compileRecallBundle over a genuine index holding two domains,
// no seam stubbed — the scope must hold where the plugin will actually rely on it.
describe("runEngineSteps scopes the phase's bundle by its recall domains", () => {
  const PAYMENTS_NOTE = "01ARZ3NDEKTSV4RRFFQ69G5FC0";
  const BILLING_NOTE = "01ARZ3NDEKTSV4RRFFQ69G5FC1";

  function domain(id: string, anchor: string, commit: string): MapSection {
    return {
      frontmatter: { id, kind: "domain", anchors: [anchor], depends_on: [], terms: [], commit },
      body: `${id} domain`,
    };
  }

  async function rebuildIndex(deps: StagingDeps): Promise<void> {
    await rebuild({
      indexPath: deps.corpus.indexPath,
      notesDir: deps.corpus.notesDir,
      mapDir: deps.corpus.mapDir, commitIdentitiesDir: deps.corpus.commitIdentitiesDir,
      projectRoot: deps.projectRoot,
      embeddings: deps.embeddings,
      eventWriter: deps.eventWriter,
      clock: fixedClock,
    });
  }

  // Two domains, each linking one note by a shared anchor; both notes match the phase query.
  async function twoDomainCorpus(): Promise<StagingDeps> {
    const { projectRoot, commit } = await buildProjectRepo();
    const deps = await makeDeps(projectRoot);
    writeAcceptedNote(deps, PAYMENTS_NOTE, "phase one module ranking probe payments evidence", commit, ["src/a.ts"]);
    writeAcceptedNote(deps, BILLING_NOTE, "phase one module ranking probe billing evidence", commit, ["src/b.ts"]);
    writeMapSection(deps.corpus, domain("payments", "src/a.ts", commit));
    writeMapSection(deps.corpus, domain("billing", "src/b.ts", commit));
    await rebuildIndex(deps);
    return deps;
  }

  function scopedRun(recallDomains: Record<string, string[]>): ReadableRun {
    const active = activeRunFrom(twoPhaseDefinition());
    active.retrieval = { ...active.retrieval, recallDomains };
    return active;
  }

  function bundleIdsOf(active: ReadableRun): string[] {
    return (active.bundleNotesByPhase["phase-one"] ?? []).map((note) => note.id);
  }

  function liveRecallEvents(deps: StagingDeps): StoredEvent[] {
    return readEvents(deps.corpus.eventsDir).filter((event: StoredEvent) => event.type === "recall");
  }

  test("a note linked to a foreign domain never enters the phase's bundle", async () => {
    const deps = await twoDomainCorpus();
    const unscoped = scopedRun({});
    await runEngineSteps(deps, unscoped);
    expect(bundleIdsOf(unscoped).sort()).toEqual([PAYMENTS_NOTE, BILLING_NOTE]);

    const scoped = scopedRun({ "phase-one": ["payments"] });
    const sections = await runEngineSteps(deps, scoped);

    expect(bundleIdsOf(scoped)).toEqual([PAYMENTS_NOTE]);
    const bundleText = sections.find((section) => section.includes('Recall bundle for phase "phase-one"'))!;
    expect(bundleText).toContain(PAYMENTS_NOTE);
    expect(bundleText).not.toContain(BILLING_NOTE);
    expect(liveRecallEvents(deps).map((event) => event.domains)).toEqual([[], ["payments"]]);
  });

  test("a domain deleted after the start refuses the phase's recall before any event is written", async () => {
    const deps = await twoDomainCorpus();
    const active = scopedRun({ "phase-one": ["payments"] });
    removeMapSection(deps.corpus, "domain", "payments");
    await rebuildIndex(deps);

    const failure = await runEngineSteps(deps, active).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(MemoryStepError);
    expect((failure as Error).message).toBe('no map domain "payments"');
    expect(liveRecallEvents(deps).length).toBe(0);
    expect(recallEventCount(deps)).toBe(0);
    expect(pendingDirectiveOf(active).kind).toBe("recall");
    expect(active.bundleNotesByPhase).toEqual({});
  });
});

describe("the run's own events name its bundle gap and its staged notes (v22)", () => {
  function appliedOfKind(deps: StagingDeps, kind: string): StoredEvent[] {
    return readEvents(deps.corpus.eventsDir).filter(
      (event: StoredEvent) => event.type === "workflow_step_applied" && event.result_kind === kind,
    );
  }

  test("a recall on an empty corpus records gap true, and no other application carries a gap or staged notes", async () => {
    const { projectRoot } = await buildProjectRepo();
    const deps = await makeDeps(projectRoot);
    const active = activeRunFrom(twoPhaseDefinition());

    await closePhaseOne(deps, active);

    const [recall] = appliedOfKind(deps, "recall");
    const [gated] = appliedOfKind(deps, "execute_step");
    const [harvest] = appliedOfKind(deps, "harvest");
    expect(recall!.gap).toBe(true);
    expect(recall!.staged_notes).toBeNull();
    expect(gated!.gap).toBeNull();
    expect(gated!.staged_notes).toBeNull();
    expect(harvest!.gap).toBeNull();
  });

  test("a recall whose bundle carries a note above the threshold records gap false", async () => {
    const { projectRoot, commit } = await buildProjectRepo();
    const deps = await makeDeps(projectRoot);
    writeAcceptedNote(deps, "01ARZ3NDEKTSV4RRFFQ69G5FB7", "phase one module ranking probe closure evidence", commit);
    await rebuild({
      indexPath: deps.corpus.indexPath,
      notesDir: deps.corpus.notesDir, mapDir: deps.corpus.mapDir, commitIdentitiesDir: deps.corpus.commitIdentitiesDir,
      projectRoot,
      embeddings: deps.embeddings,
      eventWriter: deps.eventWriter,
      clock: fixedClock,
    });
    const active = activeRunFrom(twoPhaseDefinition());

    const sections = await runEngineSteps(deps, active);

    expect(sections.join("\n")).not.toContain("No memory above the relevance threshold");
    expect(appliedOfKind(deps, "recall")[0]!.gap).toBe(false);
  });

  test("a harvest names exactly the notes it staged with their types — a dedup noop is not among them", async () => {
    const { projectRoot, commit } = await buildProjectRepo();
    const deps = await makeDeps(projectRoot);
    writeAcceptedNote(deps, ulid(200), "Decision: use sqlite for the index\nRationale: single-file disposable cache", commit);
    await rebuild({
      indexPath: deps.corpus.indexPath,
      notesDir: deps.corpus.notesDir, mapDir: deps.corpus.mapDir, commitIdentitiesDir: deps.corpus.commitIdentitiesDir,
      projectRoot,
      embeddings: deps.embeddings,
      eventWriter: deps.eventWriter,
      clock: fixedClock,
    });
    const active = activeRunFrom(twoPhaseDefinition());
    await runEngineSteps(deps, active);
    await applyGatedFinalStep(deps, active, pendingDirectiveOf(active) as ExecuteStepDirective, []);

    await applyHarvest(deps, active, pendingDirectiveOf(active) as HarvestDirective, [
      { kind: "decision", decision: "use sqlite for the index", rationale: "single-file disposable cache", anchors: ["src/a.ts"] },
      { kind: "decision", decision: "keep flat files as the corpus truth", rationale: "the index is a disposable cache", anchors: ["src/a.ts"] },
      { kind: "fixed_test", test: "restore keeps the gate history", failure: "history dropped on pass", fix: "clear only on pass", anchors: ["src/a.ts"] },
    ]);

    const stagedByRemember = readEvents(deps.corpus.eventsDir)
      .filter((event: StoredEvent) => event.type === "remember" && (event.dedup as { outcome: string }).outcome !== "noop")
      .map((event: StoredEvent) => ({ id: event.note_id, type: event.note_type }));
    const [harvest] = appliedOfKind(deps, "harvest");
    expect(stagedByRemember.map((note) => note.type)).toEqual(["decision", "bugfix"]);
    expect(harvest!.staged_notes).toEqual(stagedByRemember);
    expect(harvest!.harvested_n).toBe(2);
    expect((harvest!.dedup_rejected as unknown[]).length).toBe(1);
  });

  test("a harvest that stages nothing records an empty list, not silence", async () => {
    const { projectRoot } = await buildProjectRepo();
    const deps = await makeDeps(projectRoot);
    const active = activeRunFrom(twoPhaseDefinition());

    await closePhaseOne(deps, active);

    expect(appliedOfKind(deps, "harvest")[0]!.staged_notes).toEqual([]);
  });
});
