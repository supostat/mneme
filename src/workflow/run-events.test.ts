import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCHEMA_VERSION } from "../event-schema";
import { EventWriter, readEvents } from "../events";
import type { StepDefinition } from "./failure-policy";
import type { GateReport } from "./gate-runner";
import type { PhaseDocument } from "./phase-document";
import { buildPhaseGraph } from "./phase-graph";
import type { RunDefinition, StepResult } from "./reducer";
import {
  pendingDirectiveOf,
  restoreRuns,
  staleMarkedRunIds,
  unfinishedRunsOf,
} from "./run-events";
import type { ReadableRun, RestoredRun, UnreadableRun } from "./run-events";
import { runFinishedPayload, runMarkedStalePayload, runStartedPayload, stepAppliedPayload } from "./run-payloads";
import type { RunProvenance, StepApplication } from "./run-payloads";

// Seeded starts record the provenance of a run started from phase texts; no test here reads it.
const INLINE_PROVENANCE: RunProvenance = { spec: { kind: "inline" }, baseCommit: { kind: "no-commits" } };

const fixedClock = () => new Date("2026-07-06T10:00:00.000Z");
const EVENTS_FILE = "2026-07.jsonl";

// Restore enforces the note-id grammar on run ids, so fixture runs carry genuine ULIDs.
const RUN_ID = "01ARZ3NDEKTSV4RRFFQ69G5FA0";
const SECOND_RUN_ID = "01ARZ3NDEKTSV4RRFFQ69G5FA1";
const GHOST_RUN_ID = "01ARZ3NDEKTSV4RRFFQ69G5FA2";
const CORRUPTED_RUN_ID = "01ARZ3NDEKTSV4RRFFQ69G5FA3";

function phaseDocument(id: string, deps: string[] = []): PhaseDocument {
  return {
    id,
    deps,
    agentRole: "coder",
    description: `Work on ${id}`,
    tasks: ["do the work"],
    doneWhen: [{ kind: "executable", description: "tests pass", command: "true", timeoutSeconds: null }],
    knowledge: [],
  };
}

function makeDefinition(phases: PhaseDocument[]): RunDefinition {
  return {
    graph: buildPhaseGraph(phases),
    steps: [
      { id: "implement", maxAttempts: 2, onFail: { action: "escalate" } },
      { id: "verify", maxAttempts: 1, onFail: { action: "escalate" } },
    ] satisfies StepDefinition[],
    maxIterations: 10,
  };
}

const RETRIEVAL = {
  recallBudget: 2000,
  recallAnchors: { "phase-one": ["src/a.ts"] },
  recallDomains: { "phase-one": ["payments"] },
};

interface LogFixture {
  eventsDir: string;
  writer: EventWriter;
}

function makeLog(): LogFixture {
  const eventsDir = mkdtempSync(join(tmpdir(), "mneme-run-events-"));
  const writer = new EventWriter(eventsDir, {
    sessionId: "s-run-events",
    mnemeVersion: "0.1.0",
    clock: fixedClock,
  });
  return { eventsDir, writer };
}

function appendStarted(log: LogFixture, runId: string, branch: string, definition: RunDefinition): void {
  log.writer.append({ ...runStartedPayload(runId, branch, definition, RETRIEVAL, INLINE_PROVENANCE), type: "workflow_run_started" });
}

function appendApplied(log: LogFixture, runId: string, branch: string, application: StepApplication): void {
  log.writer.append({ ...stepAppliedPayload(runId, branch, application), type: "workflow_step_applied" });
}

function application(result: StepResult, attempt: number | null = null): StepApplication {
  return {
    result,
    attempt,
    gates: null,
    harvestedCount: null,
    dedupRejected: null,
    bundleNotes: null,
    usedNotes: null,
    gap: null,
    stagedNotes: null,
  };
}

function executeSuccess(phaseId: string, stepId: string, attempt: number): StepApplication {
  return application({ kind: "execute_step", phaseId, stepId, outcome: "success" }, attempt);
}

function restoreLog(log: LogFixture): RestoredRun[] {
  return restoreRuns(readEvents(log.eventsDir));
}

function onlyRun(log: LogFixture): ReadableRun {
  const runs = restoreLog(log);
  expect(runs.length).toBe(1);
  const run = runs[0]!;
  if (run.kind !== "restored") throw new Error(`expected a restored run, got: ${run.problem}`);
  return run;
}

function onlyUnreadable(log: LogFixture): UnreadableRun {
  const runs = restoreLog(log);
  expect(runs.length).toBe(1);
  const run = runs[0]!;
  if (run.kind !== "unreadable") throw new Error("expected an unreadable run");
  return run;
}

// Mutates a payload clone through JSON so unreadable fixtures corrupt exactly one field of an
// otherwise-genuine event.
function corruptedStartedEvent(
  definition: RunDefinition,
  corrupt: (payload: Record<string, unknown>) => void,
): Record<string, unknown> {
  const payload = JSON.parse(
    JSON.stringify(runStartedPayload(CORRUPTED_RUN_ID, "main", definition, RETRIEVAL, INLINE_PROVENANCE)),
  ) as Record<string, unknown>;
  corrupt(payload);
  return { ...payload, type: "workflow_run_started" };
}

function definitionOf(event: Record<string, unknown>): Record<string, unknown> {
  return event["definition"] as Record<string, unknown>;
}

describe("restoreRuns folds a genuine log", () => {
  test("started + recall + one step success restores the mid-phase state and retrieval config", () => {
    const log = makeLog();
    const definition = makeDefinition([phaseDocument("phase-one")]);
    appendStarted(log, RUN_ID, "main", definition);
    appendApplied(log, RUN_ID, "main", application({ kind: "recall", phaseId: "phase-one" }));
    appendApplied(log, RUN_ID, "main", executeSuccess("phase-one", "implement", 1));

    const run = onlyRun(log);

    expect(run.runId).toBe(RUN_ID);
    expect(run.branch).toBe("main");
    expect(run.startedTs).toBe("2026-07-06T10:00:00.000Z");
    expect(run.retrieval).toEqual(RETRIEVAL);
    expect(run.run.status).toBe("running");
    expect(run.run.activePhaseId).toBe("phase-one");
    expect(run.run.stepIndex).toBe(1);
    // Restored from the log alone (no live workflow_start), the directive still carries the phase
    // intent and enumerated tasks — the self-sufficiency that lets a resumed session act without
    // re-reading the phase file.
    expect(pendingDirectiveOf(run)).toEqual({
      kind: "execute_step",
      phaseId: "phase-one",
      stepId: "verify",
      agentRole: "coder",
      description: "Work on phase-one",
      tasks: ["do the work"],
      attempt: 1,
    });
    expect(unfinishedRunsOf([run], new Set())).toEqual([run]);
  });

  test("a full phase cycle through harvest restores a complete run that is no longer unfinished", () => {
    const log = makeLog();
    const definition = makeDefinition([phaseDocument("phase-one")]);
    const gates: GateReport = {
      passed: true,
      criterionResults: [
        {
          kind: "executable",
          description: "tests pass",
          command: "true",
          passed: true,
          reason: "exit-zero",
          exitCode: 0,
          durationMs: 12,
          timeoutSeconds: 300,
          outputTail: [],
        },
      ],
      executableCount: 1,
      agentJudgedCount: 0,
    };
    appendStarted(log, RUN_ID, "main", definition);
    appendApplied(log, RUN_ID, "main", application({ kind: "recall", phaseId: "phase-one" }));
    appendApplied(log, RUN_ID, "main", executeSuccess("phase-one", "implement", 1));
    appendApplied(log, RUN_ID, "main", { ...executeSuccess("phase-one", "verify", 1), gates });
    appendApplied(log, RUN_ID, "main", { ...application({ kind: "harvest", phaseId: "phase-one" }), harvestedCount: 2 });

    const run = onlyRun(log);

    expect(run.run.status).toBe("complete");
    expect(pendingDirectiveOf(run)).toEqual({ kind: "run_complete" });
    expect(unfinishedRunsOf([run], new Set())).toEqual([]);
  });

  test("two started runs with distinct ids on one branch both restore as running (log anomaly)", () => {
    const log = makeLog();
    const definition = makeDefinition([phaseDocument("phase-one")]);
    appendStarted(log, RUN_ID, "main", definition);
    appendStarted(log, SECOND_RUN_ID, "main", definition);

    const runs = restoreLog(log);

    expect(runs.map((run) => run.kind)).toEqual(["restored", "restored"]);
    expect(unfinishedRunsOf(runs, new Set()).map((run) => run.runId)).toEqual([RUN_ID, SECOND_RUN_ID]);
  });
});

function retryingDefinition(phases: PhaseDocument[]): RunDefinition {
  return {
    graph: buildPhaseGraph(phases),
    steps: [{ id: "implement", maxAttempts: 3, onFail: { action: "escalate" } }],
    maxIterations: 10,
  };
}

function failedJudgedGates(criterion: string, remark: string): GateReport {
  return {
    passed: false,
    criterionResults: [
      { kind: "agent-judged", description: criterion, passed: false, votes: [{ vote: "fail", remarks: remark }] },
    ],
    executableCount: 0,
    agentJudgedCount: 1,
  };
}

const PASSED_JUDGED_GATES: GateReport = {
  passed: true,
  criterionResults: [{ kind: "agent-judged", description: "review approves", passed: true, votes: [{ vote: "pass" }] }],
  executableCount: 0,
  agentJudgedCount: 1,
};

function executeFailure(phaseId: string, stepId: string, attempt: number): StepApplication {
  return application({ kind: "execute_step", phaseId, stepId, outcome: "failure" }, attempt);
}

// The fold ACCUMULATES failed-gates records — one per failed gated attempt — and a pass clears the
// whole history: the retry directive must replay every earlier attempt's remarks, not only the
// newest failure's.
describe("restoreRuns accumulates the failed-gates history", () => {
  test("two gated failures restore as two history records in attempt order", () => {
    const log = makeLog();
    const definition = retryingDefinition([phaseDocument("phase-one")]);
    appendStarted(log, RUN_ID, "main", definition);
    appendApplied(log, RUN_ID, "main", application({ kind: "recall", phaseId: "phase-one" }));
    appendApplied(log, RUN_ID, "main", { ...executeFailure("phase-one", "implement", 1), gates: failedJudgedGates("review approves", "the parser drops the last line") });
    appendApplied(log, RUN_ID, "main", { ...executeFailure("phase-one", "implement", 2), gates: failedJudgedGates("standards hold", "the helper name abbreviates") });

    const run = onlyRun(log);

    expect(run.failedGatesHistory).toEqual([
      {
        phaseId: "phase-one",
        stepId: "implement",
        attempt: 1,
        failRemarks: [{ criterionDescription: "review approves", remarks: ["the parser drops the last line"] }],
      },
      {
        phaseId: "phase-one",
        stepId: "implement",
        attempt: 2,
        failRemarks: [{ criterionDescription: "standards hold", remarks: ["the helper name abbreviates"] }],
      },
    ]);
  });

  test("a passed gate clears the accumulated history whole", () => {
    const log = makeLog();
    const definition = retryingDefinition([phaseDocument("phase-one")]);
    appendStarted(log, RUN_ID, "main", definition);
    appendApplied(log, RUN_ID, "main", application({ kind: "recall", phaseId: "phase-one" }));
    appendApplied(log, RUN_ID, "main", { ...executeFailure("phase-one", "implement", 1), gates: failedJudgedGates("review approves", "the parser drops the last line") });
    appendApplied(log, RUN_ID, "main", { ...executeSuccess("phase-one", "implement", 2), gates: PASSED_JUDGED_GATES });

    const run = onlyRun(log);

    expect(run.failedGatesHistory).toEqual([]);
  });

  test("a gated failure missing its attempt records nothing rather than half a record", () => {
    const log = makeLog();
    const definition = retryingDefinition([phaseDocument("phase-one")]);
    appendStarted(log, RUN_ID, "main", definition);
    appendApplied(log, RUN_ID, "main", application({ kind: "recall", phaseId: "phase-one" }));
    appendApplied(log, RUN_ID, "main", { ...executeFailure("phase-one", "implement", 1), attempt: null, gates: failedJudgedGates("review approves", "the parser drops the last line") });

    const run = onlyRun(log);

    expect(run.failedGatesHistory).toEqual([]);
  });
});

describe("restoreRuns yields unreadable, never a crash", () => {
  const definition = makeDefinition([phaseDocument("phase-one")]);

  test("a definition whose phase has an empty done_when fails validatePhaseDocument", () => {
    const log = makeLog();
    log.writer.append(
      corruptedStartedEvent(definition, (payload) => {
        const phases = definitionOf(payload)["phases"] as Array<Record<string, unknown>>;
        phases[0]!["done_when"] = [];
      }) as { type: string } & Record<string, unknown>,
    );

    expect(onlyUnreadable(log).problem).toContain("Done-when");
  });

  test("an executable criterion with a null command is unreadable", () => {
    const log = makeLog();
    log.writer.append(
      corruptedStartedEvent(definition, (payload) => {
        const phases = definitionOf(payload)["phases"] as Array<Record<string, unknown>>;
        const doneWhen = phases[0]!["done_when"] as Array<Record<string, unknown>>;
        doneWhen[0]!["command"] = null;
      }) as { type: string } & Record<string, unknown>,
    );

    expect(onlyUnreadable(log).problem).toContain("missing its command");
  });

  test("a rewind step whose target is null is unreadable", () => {
    const log = makeLog();
    log.writer.append(
      corruptedStartedEvent(definition, (payload) => {
        const steps = definitionOf(payload)["steps"] as Array<Record<string, unknown>>;
        steps[1]!["on_fail"] = { action: "rewind", to: null };
      }) as { type: string } & Record<string, unknown>,
    );

    expect(onlyUnreadable(log).problem).toContain("rewind");
  });

  test("a started event whose run_id fails the ULID/UUID grammar is unreadable", () => {
    const log = makeLog();
    log.writer.append({
      ...runStartedPayload("../escape", "main", definition, RETRIEVAL, INLINE_PROVENANCE),
      type: "workflow_run_started",
    });

    const unreadable = onlyUnreadable(log);
    expect(unreadable.runId).toBe("../escape");
    expect(unreadable.problem).toContain("ULID/UUID id grammar");
  });

  test("a started event failing the restore schema is unreadable with its branch when readable", () => {
    const log = makeLog();
    log.writer.append({ type: "workflow_run_started", run_id: CORRUPTED_RUN_ID, branch: "main", definition: 7 });

    const unreadable = onlyUnreadable(log);
    expect(unreadable.branch).toBe("main");
    expect(unreadable.problem).toContain("failed schema validation");
  });

  test("a ghost step_applied without its started event is unreadable", () => {
    const log = makeLog();
    appendApplied(log, GHOST_RUN_ID, "main", application({ kind: "recall", phaseId: "phase-one" }));

    const unreadable = onlyUnreadable(log);
    expect(unreadable.runId).toBe(GHOST_RUN_ID);
    expect(unreadable.problem).toContain("without a preceding workflow_run_started");
  });

  test("a ghost step_applied whose run_id fails the id grammar reports the grammar problem", () => {
    const log = makeLog();
    appendApplied(log, "../ghost-escape", "main", application({ kind: "recall", phaseId: "phase-one" }));

    const unreadable = onlyUnreadable(log);
    expect(unreadable.runId).toBe("../ghost-escape");
    expect(unreadable.problem).toContain("ULID/UUID id grammar");
  });

  test("a step_applied naming a different branch than the run is unreadable", () => {
    const log = makeLog();
    appendStarted(log, RUN_ID, "main", definition);
    appendApplied(log, RUN_ID, "feature", application({ kind: "recall", phaseId: "phase-one" }));

    const unreadable = onlyUnreadable(log);
    expect(unreadable.problem).toContain('names branch "feature"');
  });

  test("a step_applied that contradicts the reducer's pending directive is unreadable", () => {
    const log = makeLog();
    appendStarted(log, RUN_ID, "main", definition);
    appendApplied(log, RUN_ID, "main", executeSuccess("phase-one", "implement", 1));

    expect(onlyUnreadable(log).problem).toContain("expected a recall completion");
  });

  test("a duplicate started for one run_id is unreadable", () => {
    const log = makeLog();
    appendStarted(log, RUN_ID, "main", definition);
    appendStarted(log, RUN_ID, "main", definition);

    expect(onlyUnreadable(log).problem).toContain("duplicate workflow_run_started");
  });

  test("a malformed step_applied on a known run is unreadable", () => {
    const log = makeLog();
    appendStarted(log, RUN_ID, "main", definition);
    log.writer.append({
      type: "workflow_step_applied",
      run_id: RUN_ID,
      branch: "main",
      phase_id: "phase-one",
      result_kind: "recall",
      step_id: null,
      outcome: null,
      attempt: "one",
      gates: null,
      harvested_n: null,
    });

    expect(onlyUnreadable(log).problem).toContain("failed schema validation");
  });
});

describe("stale marking", () => {
  test("a marked-stale run is excluded from unfinished runs forever", () => {
    const log = makeLog();
    appendStarted(log, RUN_ID, "feature", makeDefinition([phaseDocument("phase-one")]));
    log.writer.append({ ...runMarkedStalePayload(RUN_ID, "feature"), type: "workflow_run_marked_stale" });

    const events = readEvents(log.eventsDir);
    const staleIds = staleMarkedRunIds(events);

    expect(staleIds).toEqual(new Set([RUN_ID]));
    expect(unfinishedRunsOf(restoreRuns(events), staleIds)).toEqual([]);
  });

  test("even a schema-invalid stale marker still poisons its run (fail safe)", () => {
    const log = makeLog();
    log.writer.append({ type: "workflow_run_marked_stale", run_id: RUN_ID, reason: "frobnicate" });

    expect(staleMarkedRunIds(readEvents(log.eventsDir))).toEqual(new Set([RUN_ID]));
  });
});

describe("restore tolerance", () => {
  test("a started event stamped with a FUTURE schema_version still restores", () => {
    const log = makeLog();
    const raw = {
      ...runStartedPayload(RUN_ID, "main", makeDefinition([phaseDocument("phase-one")]), RETRIEVAL, INLINE_PROVENANCE),
      type: "workflow_run_started",
      session_id: "s-future",
      ts: "2026-07-06T10:00:00.000Z",
      mneme_version: "9.9.9",
      schema_version: SCHEMA_VERSION + 1,
    };
    appendFileSync(join(log.eventsDir, EVENTS_FILE), JSON.stringify(raw) + "\n");

    const run = onlyRun(log);
    expect(run.runId).toBe(RUN_ID);
    expect(run.run.status).toBe("running");
  });

  test("garbage lines and events without a string run_id are skipped without harming valid runs", () => {
    const log = makeLog();
    appendFileSync(join(log.eventsDir, EVENTS_FILE), "{not json\n");
    log.writer.append({ type: "workflow_run_started", run_id: 42, branch: "main" });
    log.writer.append({ type: "workflow_step_applied", run_id: 42, branch: "main" });
    appendStarted(log, RUN_ID, "main", makeDefinition([phaseDocument("phase-one")]));

    const run = onlyRun(log);
    expect(run.runId).toBe(RUN_ID);
  });
});

describe("restoreRuns carries each criterion's gate limit", () => {
  function limitedPhase(timeoutSeconds: number | null): PhaseDocument {
    return {
      ...phaseDocument("phase-one"),
      doneWhen: [{ kind: "executable", description: "heavy suite", command: "true", timeoutSeconds }],
    };
  }

  function phaseOneDoneWhen(run: ReadableRun): PhaseDocument["doneWhen"] {
    return run.definition.graph.phases["phase-one"]!.doneWhen;
  }

  test("a criterion's limit rides the started event and restores unchanged", () => {
    const log = makeLog();
    appendStarted(log, RUN_ID, "main", makeDefinition([limitedPhase(900)]));

    const [event] = readEvents(log.eventsDir);
    const phases = definitionOf(event!)["phases"] as Array<Record<string, unknown>>;
    expect(phases[0]!["done_when"]).toEqual([
      { kind: "executable", description: "heavy suite", command: "true", timeout_seconds: 900 },
    ]);
    expect(phaseOneDoneWhen(onlyRun(log))).toEqual([
      { kind: "executable", description: "heavy suite", command: "true", timeoutSeconds: 900 },
    ]);
  });

  test("a criterion left on the default is written as an explicit null", () => {
    const log = makeLog();
    appendStarted(log, RUN_ID, "main", makeDefinition([limitedPhase(null)]));

    const [event] = readEvents(log.eventsDir);
    const phases = definitionOf(event!)["phases"] as Array<Record<string, unknown>>;
    expect(phases[0]!["done_when"]).toEqual([
      { kind: "executable", description: "heavy suite", command: "true", timeout_seconds: null },
    ]);
  });

  test("a v17 definition without timeout_seconds restores onto a null limit", () => {
    const log = makeLog();
    const payload = JSON.parse(
      JSON.stringify(runStartedPayload(RUN_ID, "main", makeDefinition([limitedPhase(null)]), RETRIEVAL, INLINE_PROVENANCE)),
    ) as Record<string, unknown>;
    for (const phase of definitionOf(payload)["phases"] as Array<Record<string, unknown>>) {
      for (const criterion of phase["done_when"] as Array<Record<string, unknown>>) {
        delete criterion["timeout_seconds"];
      }
    }
    const raw = {
      ...payload,
      type: "workflow_run_started",
      session_id: "s-v17",
      ts: "2026-07-06T10:00:00.000Z",
      mneme_version: "0.1.11",
      schema_version: 17,
    };
    appendFileSync(join(log.eventsDir, EVENTS_FILE), JSON.stringify(raw) + "\n");

    expect(phaseOneDoneWhen(onlyRun(log))).toEqual([
      { kind: "executable", description: "heavy suite", command: "true", timeoutSeconds: null },
    ]);
  });

  test("an out-of-range limit in the log yields an unreadable run, never a crash", () => {
    const log = makeLog();
    log.writer.append(
      corruptedStartedEvent(makeDefinition([limitedPhase(null)]), (payload) => {
        const phases = definitionOf(payload)["phases"] as Array<Record<string, unknown>>;
        const doneWhen = phases[0]!["done_when"] as Array<Record<string, unknown>>;
        doneWhen[0]!["timeout_seconds"] = 0;
      }) as { type: string } & Record<string, unknown>,
    );

    expect(onlyUnreadable(log).problem).toContain("done-when timeout must be a whole number of seconds");
  });
});

describe("payload shape", () => {
  test("no workflow payload carries a type key of its own", () => {
    const definition = makeDefinition([phaseDocument("phase-one")]);
    const payloads = [
      runStartedPayload(RUN_ID, "main", definition, RETRIEVAL, INLINE_PROVENANCE),
      stepAppliedPayload(RUN_ID, "main", executeSuccess("phase-one", "implement", 1)),
      runMarkedStalePayload(RUN_ID, "main"),
    ];

    for (const payload of payloads) {
      expect(Object.keys(payload)).not.toContain("type");
    }
  });
});

describe("restoreRuns carries each phase's recall bundle composition", () => {
  function recallWith(phaseId: string, notes: Array<{ id: string; type: string }>): StepApplication {
    return { ...application({ kind: "recall", phaseId }), bundleNotes: notes };
  }

  const FIRST_NOTE = { id: "01ARZ3NDEKTSV4RRFFQ69G5FB0", type: "decision" };
  const SECOND_NOTE = { id: "01ARZ3NDEKTSV4RRFFQ69G5FB1", type: "pattern" };

  test("the composition of the compiled bundle survives into the restored run", () => {
    const log = makeLog();
    const definition = makeDefinition([phaseDocument("phase-one")]);
    appendStarted(log, RUN_ID, "main", definition);
    appendApplied(log, RUN_ID, "main", recallWith("phase-one", [FIRST_NOTE, SECOND_NOTE]));

    expect(onlyRun(log).bundleNotesByPhase).toEqual({ "phase-one": [FIRST_NOTE, SECOND_NOTE] });
  });

  // The fold never has to arbitrate between two recalls of one phase: the reducer refuses the second
  // completion outright, so such a log is unreadable long before the composition is read. A crash
  // between the recall effect and its append leaves NO event and the retry appends exactly one.
  test("a phase cannot carry two recall applications — the run turns unreadable, not ambiguous", () => {
    const log = makeLog();
    const definition = makeDefinition([phaseDocument("phase-one")]);
    appendStarted(log, RUN_ID, "main", definition);
    appendApplied(log, RUN_ID, "main", recallWith("phase-one", [FIRST_NOTE]));
    appendApplied(log, RUN_ID, "main", recallWith("phase-one", [FIRST_NOTE, SECOND_NOTE]));

    expect(onlyUnreadable(log).problem).toContain("recall");
  });

  test("each phase keeps its own composition when a run walks several phases", () => {
    const log = makeLog();
    const definition = makeDefinition([phaseDocument("phase-one"), phaseDocument("phase-two", ["phase-one"])]);
    appendStarted(log, RUN_ID, "main", definition);
    appendApplied(log, RUN_ID, "main", recallWith("phase-one", [FIRST_NOTE]));
    appendApplied(log, RUN_ID, "main", executeSuccess("phase-one", "implement", 1));
    appendApplied(log, RUN_ID, "main", executeSuccess("phase-one", "verify", 1));
    appendApplied(log, RUN_ID, "main", {
      ...application({ kind: "harvest", phaseId: "phase-one" }),
      harvestedCount: 0,
    });
    appendApplied(log, RUN_ID, "main", recallWith("phase-two", [SECOND_NOTE]));

    expect(onlyRun(log).bundleNotesByPhase).toEqual({
      "phase-one": [FIRST_NOTE],
      "phase-two": [SECOND_NOTE],
    });
  });

  test("a phase whose recall predates the field stays UNKNOWN, never an empty bundle", () => {
    const log = makeLog();
    const definition = makeDefinition([phaseDocument("phase-one")]);
    appendStarted(log, RUN_ID, "main", definition);
    appendApplied(log, RUN_ID, "main", application({ kind: "recall", phaseId: "phase-one" }));

    const restored = onlyRun(log);

    expect(restored.bundleNotesByPhase).toEqual({});
    expect("phase-one" in restored.bundleNotesByPhase).toBe(false);
  });

  test("an empty bundle is recorded as empty — a positive statement, distinct from unknown", () => {
    const log = makeLog();
    const definition = makeDefinition([phaseDocument("phase-one")]);
    appendStarted(log, RUN_ID, "main", definition);
    appendApplied(log, RUN_ID, "main", recallWith("phase-one", []));

    const restored = onlyRun(log);

    expect(restored.bundleNotesByPhase).toEqual({ "phase-one": [] });
    expect("phase-one" in restored.bundleNotesByPhase).toBe(true);
  });

  test("only a recall application contributes: a harvest carrying notes does not", () => {
    const log = makeLog();
    const definition = makeDefinition([phaseDocument("phase-one")]);
    appendStarted(log, RUN_ID, "main", definition);
    appendApplied(log, RUN_ID, "main", recallWith("phase-one", [FIRST_NOTE]));
    appendApplied(log, RUN_ID, "main", executeSuccess("phase-one", "implement", 1));
    appendApplied(log, RUN_ID, "main", executeSuccess("phase-one", "verify", 1));
    appendApplied(log, RUN_ID, "main", {
      ...application({ kind: "harvest", phaseId: "phase-one" }),
      harvestedCount: 1,
      bundleNotes: [SECOND_NOTE],
      usedNotes: [{ id: FIRST_NOTE.id, evidence: "shaped the fold" }],
    });

    expect(onlyRun(log).bundleNotesByPhase).toEqual({ "phase-one": [FIRST_NOTE] });
  });
});

// A stepping clock stamps every event one minute later than the previous one, so the fold's
// "newest event" claim is checkable against distinct timestamps instead of one frozen instant.
function makeSteppingLog(): LogFixture {
  const eventsDir = mkdtempSync(join(tmpdir(), "mneme-run-events-stepping-"));
  let minute = 0;
  const writer = new EventWriter(eventsDir, {
    sessionId: "s-run-events",
    mnemeVersion: "0.1.0",
    clock: () => new Date(Date.UTC(2026, 6, 6, 10, minute++, 0)),
  });
  return { eventsDir, writer };
}

function runById(log: LogFixture, runId: string): ReadableRun {
  const run = restoreLog(log).find((candidate) => candidate.runId === runId);
  if (run === undefined || run.kind !== "restored") throw new Error(`expected a restored run ${runId}`);
  return run;
}

describe("restoreRuns keeps the run's last activity timestamp", () => {
  test("a run with no application reports its started ts as its last activity", () => {
    const log = makeSteppingLog();
    appendStarted(log, RUN_ID, "main", makeDefinition([phaseDocument("phase-one")]));

    const run = onlyRun(log);

    expect(run.lastActivityTs).toBe("2026-07-06T10:00:00.000Z");
    expect(run.lastActivityTs).toBe(run.startedTs);
  });

  test("the last absorbed step_applied of THIS run wins, and a foreign run's later event never shifts it", () => {
    const log = makeSteppingLog();
    const definition = makeDefinition([phaseDocument("phase-one")]);
    appendStarted(log, RUN_ID, "main", definition); // 10:00
    appendStarted(log, SECOND_RUN_ID, "feature", definition); // 10:01
    appendApplied(log, RUN_ID, "main", application({ kind: "recall", phaseId: "phase-one" })); // 10:02
    appendApplied(log, RUN_ID, "main", executeSuccess("phase-one", "implement", 1)); // 10:03
    appendApplied(log, SECOND_RUN_ID, "feature", application({ kind: "recall", phaseId: "phase-one" })); // 10:04

    expect(runById(log, RUN_ID).lastActivityTs).toBe("2026-07-06T10:03:00.000Z");
    expect(runById(log, SECOND_RUN_ID).lastActivityTs).toBe("2026-07-06T10:04:00.000Z");
  });
});

// The fold derives the status from the steps themselves: the finish the live path writes beside the
// last step changes nothing a restore reads.
describe("restoreRuns is unchanged by workflow_run_finished (v26)", () => {
  function appendCycleUpToHarvest(log: LogFixture, definition: RunDefinition): void {
    appendStarted(log, RUN_ID, "main", definition);
    appendApplied(log, RUN_ID, "main", application({ kind: "recall", phaseId: "phase-one" }));
    appendApplied(log, RUN_ID, "main", executeSuccess("phase-one", "implement", 1));
    appendApplied(log, RUN_ID, "main", executeSuccess("phase-one", "verify", 1));
  }

  test("a log whose last step carries its finish restores the same run as the log without it", () => {
    const definition = makeDefinition([phaseDocument("phase-one")]);
    const harvest = { ...application({ kind: "harvest", phaseId: "phase-one" }), harvestedCount: 0 };
    const plainLog = makeSteppingLog();
    appendCycleUpToHarvest(plainLog, definition);
    appendApplied(plainLog, RUN_ID, "main", harvest);
    const finishedLog = makeSteppingLog();
    appendCycleUpToHarvest(finishedLog, definition);
    finishedLog.writer.append(
      { ...stepAppliedPayload(RUN_ID, "main", harvest), type: "workflow_step_applied" },
      { ...runFinishedPayload(RUN_ID, "main", "complete"), type: "workflow_run_finished" },
    );

    const restored = onlyRun(finishedLog);

    expect(restored).toEqual(onlyRun(plainLog));
    expect(restored.run.status).toBe("complete");
    expect(restored.run.iterationsUsed).toBe(2);
    expect(restored.lastActivityTs).toBe("2026-07-06T10:04:00.000Z");
  });
});

describe("restoreRuns absorbs inconclusive gate runs", () => {
  const SOLO_STEP: StepDefinition[] = [{ id: "implement", maxAttempts: 2, onFail: { action: "escalate" } }];

  function soloDefinition(): RunDefinition {
    return { graph: buildPhaseGraph([phaseDocument("phase-one")]), steps: SOLO_STEP, maxIterations: 10 };
  }

  function timedOutReport(): GateReport {
    return {
      passed: false,
      criterionResults: [
        {
          kind: "executable",
          description: "heavy suite",
          command: "bun test",
          passed: false,
          reason: "timeout",
          exitCode: null,
          durationMs: 300_000,
          timeoutSeconds: 300,
          outputTail: ["Compiling"],
        },
      ],
      executableCount: 1,
      agentJudgedCount: 0,
    };
  }

  function rejectedReviewReport(remark: string): GateReport {
    return {
      passed: false,
      criterionResults: [
        {
          kind: "agent-judged",
          description: "review approves",
          passed: false,
          votes: [{ vote: "fail", remarks: remark }],
        },
      ],
      executableCount: 0,
      agentJudgedCount: 1,
    };
  }

  function gated(outcome: "failure" | "inconclusive", attempt: number, gates: GateReport): StepApplication {
    const result: StepResult = { kind: "execute_step", phaseId: "phase-one", stepId: "implement", outcome };
    return { ...application(result, attempt), gates };
  }

  function startedSolo(log: LogFixture): void {
    appendStarted(log, RUN_ID, "main", soloDefinition());
    appendApplied(log, RUN_ID, "main", application({ kind: "recall", phaseId: "phase-one" }));
  }

  test("an environment re-run keeps the attempt and restores what timed out", () => {
    const log = makeLog();
    startedSolo(log);
    appendApplied(log, RUN_ID, "main", gated("inconclusive", 1, timedOutReport()));

    const run = onlyRun(log);
    expect(run.run.inconclusiveGateRuns).toBe(1);
    expect(pendingDirectiveOf(run)).toMatchObject({ kind: "execute_step", attempt: 1 });
    expect(run.lastInconclusiveGate).toEqual({
      phaseId: "phase-one",
      stepId: "implement",
      attempt: 1,
      timedOut: [{ description: "heavy suite", durationMs: 300_000, timeoutSeconds: 300 }],
    });
  });

  test("an environment re-run leaves the failed attempt's remarks in the history", () => {
    const log = makeLog();
    startedSolo(log);
    const rejected = rejectedReviewReport("the parser drops the last line");
    appendApplied(log, RUN_ID, "main", gated("failure", 1, rejected));
    appendApplied(log, RUN_ID, "main", gated("inconclusive", 2, timedOutReport()));

    const run = onlyRun(log);
    expect(run.failedGatesHistory).toEqual([
      {
        phaseId: "phase-one",
        stepId: "implement",
        attempt: 1,
        failRemarks: [{ criterionDescription: "review approves", remarks: ["the parser drops the last line"] }],
      },
    ]);
    expect(run.lastInconclusiveGate?.attempt).toBe(2);
  });

  test("the inconclusive run the policy counts as a failure is absorbed as a failure", () => {
    const log = makeLog();
    startedSolo(log);
    for (let index = 0; index < 3; index += 1) {
      appendApplied(log, RUN_ID, "main", gated("inconclusive", 1, timedOutReport()));
    }

    const run = onlyRun(log);
    expect(run.lastInconclusiveGate).toBeNull();
    expect(run.failedGatesHistory.map((record) => record.attempt)).toEqual([1]);
    expect(pendingDirectiveOf(run)).toMatchObject({ kind: "execute_step", attempt: 2 });
  });

  test("an inconclusive event without the duration of its timeout is unreadable", () => {
    const log = makeLog();
    startedSolo(log);
    const payload = stepAppliedPayload(RUN_ID, "main", gated("inconclusive", 1, timedOutReport()));
    const criteria = (payload["gates"] as { criteria: Array<Record<string, unknown>> }).criteria;
    delete criteria[0]!["duration_ms"];
    log.writer.append({ ...payload, type: "workflow_step_applied" });

    expect(onlyUnreadable(log).problem).toContain("missing its duration or limit");
  });
});

describe("restoreRuns carries each phase's recall domains", () => {
  test("the domain scope rides the started event and restores unchanged", () => {
    const log = makeLog();
    appendStarted(log, RUN_ID, "main", makeDefinition([phaseDocument("phase-one")]));

    const [event] = readEvents(log.eventsDir);
    expect(definitionOf(event!)["recall_domains"]).toEqual({ "phase-one": ["payments"] });
    expect(onlyRun(log).retrieval.recallDomains).toEqual({ "phase-one": ["payments"] });
  });

  test("a pre-21 definition without recall_domains restores onto an empty scope", () => {
    const log = makeLog();
    const payload = JSON.parse(
      JSON.stringify(runStartedPayload(RUN_ID, "main", makeDefinition([phaseDocument("phase-one")]), RETRIEVAL, INLINE_PROVENANCE)),
    ) as Record<string, unknown>;
    delete definitionOf(payload)["recall_domains"];
    const raw = {
      ...payload,
      type: "workflow_run_started",
      session_id: "s-v20",
      ts: "2026-07-06T10:00:00.000Z",
      mneme_version: "0.1.20",
      schema_version: 20,
    };
    appendFileSync(join(log.eventsDir, EVENTS_FILE), JSON.stringify(raw) + "\n");

    expect(onlyRun(log).retrieval).toEqual({ ...RETRIEVAL, recallDomains: {} });
  });
});

describe("restoreRuns carries where the run came from (v25)", () => {
  const SPEC_PROVENANCE: RunProvenance = {
    spec: { kind: "spec", slug: "sample-spec", knowledge: ["**Rule.** keep it", "**Limit.** state it"] },
    baseCommit: { kind: "commit", sha: "0123456789abcdef0123456789abcdef01234567" },
  };

  function appendStartedWith(log: LogFixture, provenance: RunProvenance): void {
    const payload = runStartedPayload(RUN_ID, "main", makeDefinition([phaseDocument("phase-one")]), RETRIEVAL, provenance);
    log.writer.append({ ...payload, type: "workflow_run_started" });
  }

  // A start written by an older producer: the same payload with the v25 keys removed (or only one of
  // them, for a damaged line), appended raw so its schema_version is the old one.
  function appendOlderStart(log: LogFixture, removedKeys: string[]): void {
    const payload = JSON.parse(
      JSON.stringify(runStartedPayload(RUN_ID, "main", makeDefinition([phaseDocument("phase-one")]), RETRIEVAL, SPEC_PROVENANCE)),
    ) as Record<string, unknown>;
    for (const key of removedKeys) delete payload[key];
    const raw = {
      ...payload,
      type: "workflow_run_started",
      session_id: "s-v24",
      ts: "2026-07-06T10:00:00.000Z",
      mneme_version: "0.1.20",
      schema_version: 24,
    };
    appendFileSync(join(log.eventsDir, EVENTS_FILE), JSON.stringify(raw) + "\n");
  }

  test("a start from a migrated spec restores its slug, its Knowledge and the base commit", () => {
    const log = makeLog();
    appendStartedWith(log, SPEC_PROVENANCE);

    const [event] = readEvents(log.eventsDir);
    expect(event!["spec"]).toEqual({ slug: "sample-spec", knowledge: ["**Rule.** keep it", "**Limit.** state it"] });
    expect(event!["base_commit"]).toBe("0123456789abcdef0123456789abcdef01234567");
    expect(onlyRun(log).provenance).toEqual(SPEC_PROVENANCE);
  });

  test("a start from phase texts in a repository without commits writes both keys null and restores them as such", () => {
    const log = makeLog();
    appendStartedWith(log, INLINE_PROVENANCE);

    const [event] = readEvents(log.eventsDir);
    expect(event!["spec"]).toBeNull();
    expect(event!["base_commit"]).toBeNull();
    expect(onlyRun(log).provenance).toEqual(INLINE_PROVENANCE);
  });

  test("a pre-v25 start without either key restores with its provenance not recorded", () => {
    const log = makeLog();
    appendOlderStart(log, ["spec", "base_commit"]);

    expect(onlyRun(log).provenance).toBeNull();
  });

  test("a start carrying only one of the two keys is unreadable, never half-attributed", () => {
    const log = makeLog();
    appendOlderStart(log, ["base_commit"]);

    expect(onlyUnreadable(log).problem).toBe("workflow_run_started carries only one of spec and base_commit");
  });
});
