import { test, expect, describe } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventWriter, readEvents } from "./events";
import type { EventInput, StoredEvent } from "./events";
import {
  eventSchema,
  SCHEMA_VERSION,
  RELEVANCE_FIRST_SCHEMA_VERSION,
  UNCLIPPED_HARVEST_SCHEMA_VERSION,
  AGENT_VOTE_VALUES,
  BOOTSTRAP_TO_EXTENDED,
  EXECUTABLE_GATE_REASONS,
  WORKFLOW_APPLIED_OUTCOMES,
  WORKFLOW_FINISHED_STATUSES,
  WORKFLOW_STEP_OUTCOMES,
  workflowRunMarkedStaleRestore,
  workflowRunStartedRestore,
  workflowStepAppliedRestore,
} from "./event-schema";
import type { Vote } from "./workflow/converge";
import type { StepOutcome } from "./workflow/failure-policy";
import type { ExecutableGateReason } from "./workflow/gate-runner";
import type { FinishedRunStatus } from "./workflow/reducer";

// Stamps a producer event through the real writer so the test validates exactly what lands on disk.
function stamp(event: EventInput): StoredEvent {
  const eventsDir = mkdtempSync(join(tmpdir(), "mneme-schema-"));
  new EventWriter(eventsDir, {
    sessionId: "s-schema",
    mnemeVersion: "0.1.0",
    clock: () => new Date("2026-07-06T10:00:00.000Z"),
  }).append(event);
  return readEvents(eventsDir)[0]!;
}

const DEDUP_ADD = {
  outcome: "add",
  nearest_id: null,
  similarity: null,
  supersede_threshold: 0.85,
  noop_threshold: 0.97,
  degraded: false,
  judge: null,
};

const JUDGE_SUPERSEDES = {
  model: "jev-1.14.0",
  relation: "supersedes",
  probabilities: { duplicate: 0.01, supersedes: 0.9, contradicts: 0.05, complements: 0.04, unrelated: 0 },
  confidence: 0.88,
  recommended: true,
  degraded: false,
};

const JUDGE_DEGRADED = {
  model: "jev-1.14.0",
  relation: null,
  probabilities: null,
  confidence: null,
  recommended: null,
  degraded: true,
};

const FULL_CANDIDATE = {
  id: "n1",
  type: "pattern",
  fts_rank: 1,
  vector_rank: null,
  cosine: null,
  rrf: 0.016,
  staleness_boost: 0,
  token_est: 5,
  in_budget: true,
};

const WORKFLOW_DEFINITION = {
  phases: [
    {
      id: "phase-one",
      deps: [],
      agent_role: "coder",
      description: "Implement the feature",
      tasks: ["do the thing"],
      done_when: [
        { kind: "executable", description: "tests pass", command: "bun test" },
        { kind: "agent-judged", description: "review approves", command: null },
      ],
    },
  ],
  steps: [
    { id: "implement", max_attempts: 2, on_fail: { action: "skip", to: null } },
    { id: "verify", max_attempts: 1, on_fail: { action: "rewind", to: "implement" } },
  ],
  max_iterations: 10,
  recall_budget: 2000,
  recall_anchors: { "phase-one": ["src/a.ts"] },
};

const GATE_REPORT_PAYLOAD = {
  passed: true,
  executable_n: 1,
  agent_judged_n: 1,
  criteria: [
    { kind: "executable", description: "tests pass", passed: true, reason: "exit-zero" },
    { kind: "agent-judged", description: "review approves", passed: true, reason: null },
  ],
};

const MENU_CURATION = {
  decision_class: "curation",
  options_n: 4,
  recommended_position: 2,
  chosen_position: 1,
};

const LIVE_EVENTS: Record<string, EventInput> = {
  recall: {
    type: "recall",
    query: "q",
    budget: 2000,
    returned_ids: ["n1"],
    degraded: false,
    origin: "tool-call",
    mode: "fused",
    corpus_size: 3,
    timings: { embed_ms: 1, fts_ms: 0, fusion_ms: 2 },
    candidates: [FULL_CANDIDATE],
  },
  remember: { type: "remember", note_id: "n1", note_type: "pattern", body_len: 12, anchors_n: 1, tags_n: 0, tags: [], source: "mcp", dedup: DEDUP_ADD },
  staging_resolve_accept: { type: "staging_resolve", note_id: "n1", decision: "accept", staged_to_resolved_ms: 0, commit: "abc1234", superseded_id: null, suggested: null, accepted_body_len: 12, accepted_anchors_n: 1, menu: MENU_CURATION },
  staging_resolve_reject: { type: "staging_resolve", note_id: "n1", decision: "reject", staged_to_resolved_ms: null, commit: null, superseded_id: null, suggested: null, accepted_body_len: null, accepted_anchors_n: null },
  staging_resolve_supersede: { type: "staging_resolve", note_id: "n1", decision: "supersede", staged_to_resolved_ms: 5, commit: "abc1234", superseded_id: "n0", suggested: true, accepted_body_len: 20, accepted_anchors_n: 2, menu: null },
  staging_listed: { type: "staging_listed", count: 1, liveness: [{ id: "n1", anchors: [{ path: "src/a.ts", liveness: "tracked" }] }] },
  rebuild: { type: "rebuild", duration_ms: 0, notes_n: 2, embedded_n: 2, bodies_n: 2, chunks_n: 1, chunks_ok_n: 1, dead_anchors_n: 1, staleness: [0, -1], ollama: { available: true, retries: 0 } },
  rebuild_failed: { type: "rebuild_failed", message: "unable to open database file" },
  corpus_adopted: { type: "corpus_adopted", source_path: "/corpora/other", adopted_n: 2, skipped_n: 1, judge_flagged_n: 1 },
  map_section_put: { type: "map_section_put", id: "billing", kind: "domain", body_len: 24, anchors_n: 1, depends_on_n: 0, terms_n: 2, commit: "abc1234" },
  map_section_deleted: { type: "map_section_deleted", id: "billing", kind: "domain", commit: "abc1234" },
  session_start: { type: "session_start", pid: 4242 },
  session_end: { type: "session_end" },
  tool_error: { type: "tool_error", tool: "recall", message: "boom" },
  workflow_run_started: {
    type: "workflow_run_started",
    run_id: "r1",
    branch: "main",
    definition: WORKFLOW_DEFINITION,
    spec: { slug: "sample-spec", knowledge: ["**Rule.** keep it"] },
    base_commit: "0123456789abcdef0123456789abcdef01234567",
  },
  workflow_step_applied_execute: {
    type: "workflow_step_applied",
    run_id: "r1",
    branch: "main",
    phase_id: "phase-one",
    result_kind: "execute_step",
    step_id: "verify",
    outcome: "success",
    attempt: 1,
    gates: GATE_REPORT_PAYLOAD,
    harvested_n: null,
  },
  workflow_step_applied_recall: {
    type: "workflow_step_applied",
    run_id: "r1",
    branch: "main",
    phase_id: "phase-one",
    result_kind: "recall",
    step_id: null,
    outcome: null,
    attempt: null,
    gates: null,
    harvested_n: null,
  },
  workflow_run_marked_stale: {
    type: "workflow_run_marked_stale",
    run_id: "r1",
    branch: "feature",
    reason: "branch_not_found",
  },
  workflow_run_finished: {
    type: "workflow_run_finished",
    run_id: "r1",
    branch: "main",
    status: "complete",
  },
};

describe("eventSchema validates the writer-stamped producer events", () => {
  for (const [name, event] of Object.entries(LIVE_EVENTS)) {
    test(`${name} passes safeParse`, () => {
      expect(eventSchema.safeParse(stamp(event)).success).toBe(true);
    });
  }
});

// Compile-time reverse pin: every gate-runner reason must appear as a key here, and no extra key is
// accepted, so widening or shrinking ExecutableGateReason fails this file's type check.
const GATE_REASON_MIRROR = {
  "exit-zero": true,
  "exit-nonzero": true,
  timeout: true,
  "spawn-error": true,
  "malformed-command": true,
} as const satisfies Record<ExecutableGateReason, true>;

// Compile-time reverse pin for applied outcomes, mirroring GATE_REASON_MIRROR: widening or shrinking
// failure-policy's StepOutcome union fails this file's type check.
const APPLIED_OUTCOME_MIRROR = {
  success: true,
  failure: true,
  inconclusive: true,
} as const satisfies Record<StepOutcome, true>;

// Compile-time reverse pin for votes, mirroring GATE_REASON_MIRROR: widening or shrinking
// converge's Vote union fails this file's type check.
const AGENT_VOTE_MIRROR = {
  pass: true,
  fail: true,
} as const satisfies Record<Vote, true>;

// Compile-time reverse pin for finished statuses, mirroring GATE_REASON_MIRROR: widening or shrinking
// run-state's FinishedRunStatus fails this file's type check.
const FINISHED_STATUS_MIRROR = {
  complete: true,
  failed: true,
  escalated: true,
} as const satisfies Record<FinishedRunStatus, true>;

describe("event-schema constants", () => {
  test("SCHEMA_VERSION is 26", () => {
    expect(SCHEMA_VERSION).toBe(26);
  });

  test("the version history carries an entry for the current SCHEMA_VERSION", () => {
    const source = readFileSync(new URL("./event-schema.ts", import.meta.url), "utf8");
    expect(source).toMatch(new RegExp(`^//\\s+${SCHEMA_VERSION} — `, "m"));
  });

  test("the unclipped-harvest boundary is fixed at 19 and never ahead of the producer", () => {
    expect(UNCLIPPED_HARVEST_SCHEMA_VERSION).toBe(19);
    expect(UNCLIPPED_HARVEST_SCHEMA_VERSION).toBeLessThanOrEqual(SCHEMA_VERSION);
  });

  test("the relevance-first boundary is fixed at 23 and never ahead of the producer", () => {
    expect(RELEVANCE_FIRST_SCHEMA_VERSION).toBe(23);
    expect(RELEVANCE_FIRST_SCHEMA_VERSION).toBeLessThanOrEqual(SCHEMA_VERSION);
  });

  test("EXECUTABLE_GATE_REASONS mirrors gate-runner's ExecutableGateReason in both directions", () => {
    // Compile-time forward pin: every listed reason must be a member of the gate-runner union.
    const forward: readonly ExecutableGateReason[] = EXECUTABLE_GATE_REASONS;
    const listedReasons: string[] = [...forward].sort();
    expect(listedReasons).toEqual(Object.keys(GATE_REASON_MIRROR).sort());
  });

  test("WORKFLOW_APPLIED_OUTCOMES mirrors failure-policy's StepOutcome union in both directions", () => {
    // Compile-time forward pin: every listed outcome must be a member of the StepOutcome union.
    const forward: readonly StepOutcome[] = WORKFLOW_APPLIED_OUTCOMES;
    const listedOutcomes: string[] = [...forward].sort();
    expect(listedOutcomes).toEqual(Object.keys(APPLIED_OUTCOME_MIRROR).sort());
  });

  test("every outcome an agent may submit is an applied outcome, and inconclusive is not submittable", () => {
    const applied: readonly string[] = WORKFLOW_APPLIED_OUTCOMES;
    expect(WORKFLOW_STEP_OUTCOMES.every((outcome) => applied.includes(outcome))).toBe(true);
    expect(WORKFLOW_STEP_OUTCOMES).not.toContain("inconclusive");
  });

  test("AGENT_VOTE_VALUES mirrors converge's Vote union in both directions", () => {
    // Compile-time forward pin: every listed vote must be a member of the converge union.
    const forward: readonly Vote[] = AGENT_VOTE_VALUES;
    const listedVotes: string[] = [...forward].sort();
    expect(listedVotes).toEqual(Object.keys(AGENT_VOTE_MIRROR).sort());
  });

  test("WORKFLOW_FINISHED_STATUSES mirrors run-state's FinishedRunStatus in both directions", () => {
    // Compile-time forward pin: every listed status must be a member of the FinishedRunStatus union.
    const forward: readonly FinishedRunStatus[] = WORKFLOW_FINISHED_STATUSES;
    const listedStatuses: string[] = [...forward].sort();
    expect(listedStatuses).toEqual(Object.keys(FINISHED_STATUS_MIRROR).sort());
  });

  test("BOOTSTRAP_TO_EXTENDED maps the five schema-v1 write-path names", () => {
    expect(BOOTSTRAP_TO_EXTENDED).toEqual({
      note_staged: "remember",
      note_deduped: "remember",
      note_accepted: "staging_resolve",
      note_rejected: "staging_resolve",
      note_superseded: "staging_resolve",
    });
  });
});

describe("workflow_run_finished (v26)", () => {
  const finished = LIVE_EVENTS["workflow_run_finished"]!;

  for (const status of WORKFLOW_FINISHED_STATUSES) {
    test(`a run finished as ${status} passes`, () => {
      expect(eventSchema.safeParse(stamp({ ...finished, status })).success).toBe(true);
    });
  }

  test("running is not a finished status", () => {
    expect(eventSchema.safeParse(stamp({ ...finished, status: "running" })).success).toBe(false);
  });

  test("a status outside the registry fails", () => {
    expect(eventSchema.safeParse(stamp({ ...finished, status: "abandoned" })).success).toBe(false);
  });

  test("a finish without its branch fails", () => {
    const { branch: _omitted, ...withoutBranch } = finished;
    expect(eventSchema.safeParse(stamp(withoutBranch)).success).toBe(false);
  });
});

describe("run provenance on workflow_run_started (v25)", () => {
  function startedWith(provenance: Record<string, unknown>): EventInput {
    const { spec: _spec, base_commit: _baseCommit, ...rest } = LIVE_EVENTS["workflow_run_started"]!;
    return { ...rest, ...provenance } as EventInput;
  }

  test("a start from a migrated spec with its Knowledge and a base commit passes", () => {
    expect(eventSchema.safeParse(stamp(LIVE_EVENTS["workflow_run_started"]!)).success).toBe(true);
  });

  test("a start from phase texts in a repository without commits passes with both keys null", () => {
    expect(eventSchema.safeParse(stamp(startedWith({ spec: null, base_commit: null }))).success).toBe(true);
  });

  test("a spec whose archive was absent passes with knowledge null", () => {
    const event = startedWith({ spec: { slug: "sample-spec", knowledge: null }, base_commit: null });

    expect(eventSchema.safeParse(stamp(event)).success).toBe(true);
  });

  test("a pre-v25 start without either key still parses, live and on restore", () => {
    const event = stamp(startedWith({}));

    expect(eventSchema.safeParse(event).success).toBe(true);
    expect(workflowRunStartedRestore.safeParse(event).success).toBe(true);
  });

  test("a spec without its slug or with a non-string Knowledge bullet fails", () => {
    for (const spec of [{ knowledge: [] }, { slug: "sample-spec", knowledge: [1] }]) {
      expect(eventSchema.safeParse(stamp(startedWith({ spec, base_commit: null }))).success).toBe(false);
    }
  });
});

describe("judge verdict on remember.dedup and corpus_adopted (v24)", () => {
  function rememberWith(judge: unknown): EventInput {
    return { ...LIVE_EVENTS["remember"]!, dedup: { ...DEDUP_ADD, nearest_id: "n0", similarity: 0.61, judge } };
  }

  test("a full verdict passes", () => {
    expect(eventSchema.safeParse(stamp(rememberWith(JUDGE_SUPERSEDES))).success).toBe(true);
  });

  test("a degraded verdict with every answer field null passes", () => {
    expect(eventSchema.safeParse(stamp(rememberWith(JUDGE_DEGRADED))).success).toBe(true);
  });

  test("null — no judge configured — passes", () => {
    expect(eventSchema.safeParse(stamp(rememberWith(null))).success).toBe(true);
  });

  test("a field the producer never promised fails", () => {
    expect(eventSchema.safeParse(stamp(rememberWith({ ...JUDGE_SUPERSEDES, neighbor_id: "n0" }))).success).toBe(false);
  });

  test("a relation outside the registry fails", () => {
    expect(eventSchema.safeParse(stamp(rememberWith({ ...JUDGE_SUPERSEDES, relation: "maybe" }))).success).toBe(false);
  });

  test("a remember without the judge key fails the producer schema", () => {
    const { judge: _omitted, ...withoutJudge } = DEDUP_ADD;
    expect(eventSchema.safeParse(stamp({ ...LIVE_EVENTS["remember"]!, dedup: withoutJudge })).success).toBe(false);
  });

  test("a corpus_adopted without judge_flagged_n fails the producer schema", () => {
    const { judge_flagged_n: _omitted, ...withoutCount } = LIVE_EVENTS["corpus_adopted"]!;
    expect(eventSchema.safeParse(stamp(withoutCount)).success).toBe(false);
  });
});

describe("eventSchema rejects malformed producer events", () => {
  test("a remember missing note_type fails", () => {
    const event = stamp({ type: "remember", note_id: "n1", body_len: 12, anchors_n: 1, source: "mcp", dedup: DEDUP_ADD });
    expect(eventSchema.safeParse(event).success).toBe(false);
  });

  test("a staging_resolve with an unknown decision fails", () => {
    const event = stamp({ ...LIVE_EVENTS["staging_resolve_reject"]!, decision: "frobnicate" });
    expect(eventSchema.safeParse(event).success).toBe(false);
  });

  test("a staging_resolve with an unknown menu decision_class fails", () => {
    const event = stamp({ ...LIVE_EVENTS["staging_resolve_accept"]!, menu: { ...MENU_CURATION, decision_class: "commit" } });
    expect(eventSchema.safeParse(event).success).toBe(false);
  });

  test("a staging_resolve missing accepted_body_len fails the producer schema", () => {
    const { accepted_body_len: _omitted, ...withoutLength } = LIVE_EVENTS["staging_resolve_accept"]!;
    expect(eventSchema.safeParse(stamp(withoutLength)).success).toBe(false);
  });

  test("a remember with a fractional menu position fails", () => {
    const event = stamp({ ...LIVE_EVENTS["remember"]!, menu: { ...MENU_CURATION, chosen_position: 1.5 } });
    expect(eventSchema.safeParse(event).success).toBe(false);
  });

  test("a rebuild with a non-array staleness fails", () => {
    const event = stamp({ type: "rebuild", duration_ms: 0, notes_n: 1, embedded_n: 1, dead_anchors_n: 0, staleness: 3, ollama: { available: true, retries: 0 } });
    expect(eventSchema.safeParse(event).success).toBe(false);
  });

  test("a rebuild_failed without a message fails", () => {
    expect(eventSchema.safeParse(stamp({ type: "rebuild_failed" })).success).toBe(false);
  });

  test("a map_section_put with an unknown kind fails", () => {
    const event = stamp({ ...LIVE_EVENTS["map_section_put"]!, kind: "chapter" });
    expect(eventSchema.safeParse(event).success).toBe(false);
  });

  test("a map_section_deleted without a commit fails", () => {
    const { commit: _omitted, ...withoutCommit } = LIVE_EVENTS["map_section_deleted"]!;
    expect(eventSchema.safeParse(stamp(withoutCommit)).success).toBe(false);
  });

  test("a workflow_step_applied with an unknown result_kind fails", () => {
    const event = stamp({ ...LIVE_EVENTS["workflow_step_applied_recall"]!, result_kind: "frobnicate" });
    expect(eventSchema.safeParse(event).success).toBe(false);
  });

  test("a workflow_run_started without a branch fails", () => {
    const { branch: _omitted, ...withoutBranch } = LIVE_EVENTS["workflow_run_started"]!;
    expect(eventSchema.safeParse(stamp(withoutBranch)).success).toBe(false);
  });
});

describe("gate-metrics menu payload (v14)", () => {
  test("a remember carrying a plan-fan menu validates", () => {
    const event = stamp({ ...LIVE_EVENTS["remember"]!, menu: { ...MENU_CURATION, decision_class: "plan-fan" } });
    expect(eventSchema.safeParse(event).success).toBe(true);
  });

  test("menu positions and accepted measures round-trip through the writer", () => {
    const stamped = stamp(LIVE_EVENTS["staging_resolve_accept"]!);
    expect(stamped.menu).toEqual(MENU_CURATION);
    expect(stamped.accepted_body_len).toBe(12);
    expect(stamped.accepted_anchors_n).toBe(1);
  });

  test("a reject carries null accepted measures and validates without a menu key", () => {
    const stamped = stamp(LIVE_EVENTS["staging_resolve_reject"]!);
    expect(stamped.accepted_body_len).toBeNull();
    expect(stamped.accepted_anchors_n).toBeNull();
    expect("menu" in stamped).toBe(false);
    expect(eventSchema.safeParse(stamped).success).toBe(true);
  });
});

describe("workflow restore variants tolerate future schema versions", () => {
  const RESTORE_VARIANTS = [
    ["workflow_run_started", workflowRunStartedRestore],
    ["workflow_step_applied_execute", workflowStepAppliedRestore],
    ["workflow_run_marked_stale", workflowRunMarkedStaleRestore],
  ] as const;

  for (const [name, restoreSchema] of RESTORE_VARIANTS) {
    test(`${name} restores under schema_version ${SCHEMA_VERSION + 1} while the producer schema refuses it`, () => {
      const stamped = stamp(LIVE_EVENTS[name]!);
      const future = { ...stamped, schema_version: SCHEMA_VERSION + 1 };

      expect(restoreSchema.safeParse(stamped).success).toBe(true);
      expect(restoreSchema.safeParse(future).success).toBe(true);
      expect(eventSchema.safeParse(future).success).toBe(false);
    });
  }
});

describe("eventSchema recall candidate window", () => {
  function recallWith(overrides: Partial<EventInput>): EventInput {
    return {
      type: "recall",
      query: "q",
      budget: 2000,
      returned_ids: [],
      degraded: false,
      origin: "tool-call",
      mode: "fused",
      corpus_size: 30,
      timings: { embed_ms: 0, fts_ms: 0, fusion_ms: 0 },
      candidates: [FULL_CANDIDATE],
      ...overrides,
    };
  }

  test("a recall with one full candidate including nulls validates", () => {
    expect(eventSchema.safeParse(stamp(recallWith({}))).success).toBe(true);
  });

  test("a recall carrying twenty-one candidates fails the .max(20) bound", () => {
    const candidates = Array.from({ length: 21 }, (_, index) => ({ ...FULL_CANDIDATE, id: `n${index}` }));
    expect(eventSchema.safeParse(stamp(recallWith({ candidates }))).success).toBe(false);
  });

  test("a candidate missing in_budget fails", () => {
    const { in_budget: _omitted, ...withoutInBudget } = FULL_CANDIDATE;
    expect(eventSchema.safeParse(stamp(recallWith({ candidates: [withoutInBudget] }))).success).toBe(false);
  });

  test("an unknown recall mode fails", () => {
    expect(eventSchema.safeParse(stamp(recallWith({ mode: "hybrid" }))).success).toBe(false);
  });

  test("a producer recall carrying workflow-step origin validates", () => {
    expect(eventSchema.safeParse(stamp(recallWith({ origin: "workflow-step" }))).success).toBe(true);
  });

  test("a recall missing origin fails the producer schema", () => {
    const { origin: _omitted, ...withoutOrigin } = recallWith({});
    expect(eventSchema.safeParse(stamp(withoutOrigin)).success).toBe(false);
  });

  test("an unknown recall origin fails", () => {
    expect(eventSchema.safeParse(stamp(recallWith({ origin: "cron" }))).success).toBe(false);
  });
});

describe("workflow_step_applied usefulness keys (v16)", () => {
  const BUNDLE_NOTE = { id: "01ARZ3NDEKTSV4RRFFQ69G5FB0", type: "decision" };
  const USED_NOTE = { id: "01ARZ3NDEKTSV4RRFFQ69G5FB0", evidence: "the fold's last-wins rule came from it" };

  test("a recall application validates with its bundle composition", () => {
    const stamped = stamp({ ...LIVE_EVENTS["workflow_step_applied_recall"]!, bundle_notes: [BUNDLE_NOTE] });

    expect(eventSchema.safeParse(stamped).success).toBe(true);
    expect(workflowStepAppliedRestore.safeParse(stamped).success).toBe(true);
  });

  test("a harvest application validates with a usage declaration and with an explicitly empty one", () => {
    const declared = stamp({ ...LIVE_EVENTS["workflow_step_applied_recall"]!, used_notes: [USED_NOTE] });
    const nothingUseful = stamp({ ...LIVE_EVENTS["workflow_step_applied_recall"]!, used_notes: [] });

    expect(eventSchema.safeParse(declared).success).toBe(true);
    expect(eventSchema.safeParse(nothingUseful).success).toBe(true);
    expect(workflowStepAppliedRestore.safeParse(declared).success).toBe(true);
  });

  // The v4 extend rule in force: an event stamped before these keys existed still restores, and the
  // absence of the key is preserved rather than defaulted to an empty array.
  test("a pre-v16 application carries neither key and still validates on both schemas", () => {
    const stamped = stamp(LIVE_EVENTS["workflow_step_applied_recall"]!);

    expect("bundle_notes" in stamped).toBe(false);
    expect("used_notes" in stamped).toBe(false);
    expect(eventSchema.safeParse(stamped).success).toBe(true);
    expect(workflowStepAppliedRestore.safeParse(stamped).success).toBe(true);
  });

  test("malformed entries are refused: a bundle note without a type, a used note without evidence", () => {
    const badBundle = stamp({ ...LIVE_EVENTS["workflow_step_applied_recall"]!, bundle_notes: [{ id: BUNDLE_NOTE.id }] });
    const badUsed = stamp({ ...LIVE_EVENTS["workflow_step_applied_recall"]!, used_notes: [{ id: USED_NOTE.id }] });

    expect(eventSchema.safeParse(badBundle).success).toBe(false);
    expect(eventSchema.safeParse(badUsed).success).toBe(false);
  });
});

describe("diary facts keys (v22)", () => {
  const STAGED_NOTE = { id: "01ARZ3NDEKTSV4RRFFQ69G5FB0", type: "decision" };

  test("a remember carrying its tags validates, and one whose tags is not an array fails", () => {
    const tagged = stamp({ ...LIVE_EVENTS["remember"]!, tags_n: 2, tags: ["diary", "run:r1"] });
    const scalar = stamp({ ...LIVE_EVENTS["remember"]!, tags: "diary" });

    expect(eventSchema.safeParse(tagged).success).toBe(true);
    expect(eventSchema.safeParse(scalar).success).toBe(false);
  });

  test("a producer remember without tags fails: the v22 writer always stamps them", () => {
    const { tags: _omitted, ...withoutTags } = LIVE_EVENTS["remember"]!;
    expect(eventSchema.safeParse(stamp(withoutTags)).success).toBe(false);
  });

  test("a session_start must name a positive integer pid", () => {
    expect(eventSchema.safeParse(stamp({ type: "session_start" })).success).toBe(false);
    expect(eventSchema.safeParse(stamp({ type: "session_start", pid: 12.5 })).success).toBe(false);
    expect(eventSchema.safeParse(stamp({ type: "session_start", pid: 0 })).success).toBe(false);
  });

  test("a recall application validates with its gap verdict", () => {
    const stamped = stamp({ ...LIVE_EVENTS["workflow_step_applied_recall"]!, bundle_notes: [], gap: true });

    expect(eventSchema.safeParse(stamped).success).toBe(true);
    expect(workflowStepAppliedRestore.safeParse(stamped).success).toBe(true);
  });

  test("a harvest application validates with the notes it staged and with an explicitly empty list", () => {
    const harvest = { ...LIVE_EVENTS["workflow_step_applied_recall"]!, result_kind: "harvest", harvested_n: 1 };
    const staged = stamp({ ...harvest, staged_notes: [STAGED_NOTE], gap: null });
    const nothingStaged = stamp({ ...harvest, harvested_n: 0, staged_notes: [], gap: null });

    expect(eventSchema.safeParse(staged).success).toBe(true);
    expect(eventSchema.safeParse(nothingStaged).success).toBe(true);
    expect(workflowStepAppliedRestore.safeParse(staged).success).toBe(true);
  });

  // The v4 extend rule in force: an application stamped before v22 carries neither key, still
  // restores, and the absence survives rather than being defaulted.
  test("a pre-v22 application carries neither gap nor staged_notes and still restores", () => {
    const stamped = { ...stamp(LIVE_EVENTS["workflow_step_applied_recall"]!), schema_version: 21 };

    expect("gap" in stamped).toBe(false);
    expect("staged_notes" in stamped).toBe(false);
    expect(workflowStepAppliedRestore.safeParse(stamped).success).toBe(true);
  });

  test("a staged note without a type and a non-boolean gap are refused", () => {
    const badStaged = stamp({ ...LIVE_EVENTS["workflow_step_applied_recall"]!, staged_notes: [{ id: STAGED_NOTE.id }] });
    const badGap = stamp({ ...LIVE_EVENTS["workflow_step_applied_recall"]!, gap: "yes" });

    expect(eventSchema.safeParse(badStaged).success).toBe(false);
    expect(eventSchema.safeParse(badGap).success).toBe(false);
  });
});
