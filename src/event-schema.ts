import { z } from "zod";

// The runtime-validatable contract for every event the write path produces. It validates PRODUCERS
// only; readEvents stays deliberately tolerant and is NEVER gated on this schema.
//
// Schema version history (schema_version stamped on every event):
//   0 — pre-stamp events: no envelope at all; readEvents backfills a null envelope + schema_version 0.
//   1 — envelope introduced: session_id, ts, mneme_version, schema_version on every event.
//   2 — enriched write path: note_staged -> remember (carries dedup detail, body_len, anchors_n,
//       source); note_accepted / note_rejected / note_superseded -> staging_resolve (one decision-
//       tagged event); note_deduped -> remember{dedup.outcome:"noop"}; new rebuild, session_start,
//       session_end and sanitized tool_error events.
//   3 — recall enriched: mode, corpus_size, timings{embed_ms, fts_ms, fusion_ms}, candidates[<=20,
//       fused order, pre-budget-cutoff]{id, type, fts_rank, vector_rank, cosine, rrf, staleness_boost,
//       token_est, in_budget}. Other events unchanged.
//   4 — workflow surface: workflow_run_started (full run definition + retrieval config),
//       workflow_step_applied (reducer fold step, optional gate report / harvest count) and
//       workflow_run_marked_stale; every workflow payload names its branch. RESTORE-COMPATIBILITY
//       RULE: run restore parses with the *Restore schema variants, whose envelope accepts any
//       integer schema_version >= 4, so a future version bump never renders live runs unreadable —
//       a bump may EXTEND the workflow payloads but must never repurpose an existing field.
//   5 — recall origin: the recall event names WHO issued it — workflow-step (the engine's memory
//       step) vs tool-call (a manual recall through MCP). Older recall events carry no origin; a
//       reader treats its absence as "unknown" (the same backfill discipline as the v0 pre-stamp
//       envelope), never a hard failure.
//   6 — gate votes: each agent-judged criterion in workflow_step_applied gates.criteria[] carries its
//       votes [{vote, remarks}] (null for executable criteria); remarks of fail votes are replayed
//       into the retry attempt's execute_step directive. Older gates events carry no votes key — the
//       restore fold reads absence as "no votes recorded" (the v4 extend-never-repurpose rule).
//   7 — harvest dedup visibility: a harvest workflow_step_applied names what dedup silently dropped —
//       dedup_rejected [{nearest_id, similarity}] (null for non-harvest applications), and
//       harvested_n counts notes actually STAGED, no longer every submitted artifact. Telemetry
//       payload: the log is richer than its current readers, per the deliberate exception.
//   8 — run abandonment: workflow_run_abandoned { run_id, branch, reason } is a human's terminal
//       refusal of a run — distinct from failure. Restore honors the marker on the raw run_id (the
//       stale-marker discipline) and the survey excludes abandoned runs from every live listing.
//   9 — curation: note_retire_staged {request_id, target_id, reason} queues a retire decision for
//       the human gate; note_retire_resolved {request_id, target_id, decision, commit} applies it.
//       An accepted retire rewrites the note's frontmatter (retired: true) — the file stays in
//       notes/ as history and the index keeps deriving from notes/ alone.
//  10 — bundle hygiene: bundle_note_rejected {note_id, marker} — a note whose body fails the
//       write-path curator set at bundle compilation (accepted before a tightening, or hand-edited
//       on disk) is excluded from the recall bundle LOUDLY, never silently.
//  11 — anchor repair: note_reanchor_staged {request_id, target_id, old_anchor, new_anchor, score,
//       source} queues an anchor replacement for the human gate; note_reanchor_resolved
//       {request_id, target_id, decision, commit} applies it. An accepted repair rewrites the
//       note's anchors (old -> new) in place — the address changes, the body never does — and
//       anchor_sweep {…counts} records one batch-stager pass over the corpus.
//  12 — branch-aware liveness: the staging_listed liveness enum gains known-elsewhere (the path
//       lives on another local branch's tip) with optional branches[]; anchor_sweep gains
//       parked_n and unknown_to_git_n for the two report classes that stage nothing.
//  13 — tags: remember gains tags_n; note_retag_staged {request_id, target_id, anchor} queues an
//       anchor -> tags move for the human gate and note_retag_resolved {request_id, target_id,
//       decision, commit} applies it (an accepted retag rewrites frontmatter: the string leaves
//       anchors[] and joins tags[], the body never changes); anchor_sweep gains untracked_n (the
//       previously silent untracked-exists report class) and retag_staged_n.
//  14 — gate metrics: staging_resolve and remember gain an optional menu {decision_class, options_n,
//       recommended_position, chosen_position} — the digit-menu context the deciding call rode on
//       (absent = the call was not instrumented, read as "unknown", never an error); staging_resolve
//       gains accepted_body_len / accepted_anchors_n — the accepted note's measures stamped by the
//       producer at accept time (null on reject), so the reader compares two records of ONE log and
//       stats stays a pure event-log aggregation.
//  15 — corpus adoption: corpus_adopted {source_path, adopted_n, skipped_n} records one merge of a
//       corpus that drifted apart from this one (two working copies of a project used to derive two
//       corpora). Notes cross WITHOUT re-staging — both sides already passed the human gate — so this
//       event, not a staging_resolve, is where an adopted note's arrival is recorded.
//  16 — usefulness loop: workflow_step_applied gains bundle_notes [{id, type}] on a recall
//       application (the phase's bundle as compiled — both the membership check's ground truth and
//       the metric's DENOMINATOR) and used_notes [{id, evidence}] on a harvest application (the
//       notes the agent declares it LEANED ON, each with the place it influenced). used_notes is
//       three-valued and the distinction is load-bearing: absent/null = the call was not
//       instrumented, [] = the agent explicitly declared nothing was useful — the coverage
//       denominator counts instrumented harvests only (the v14 rule: never read emptiness as 0%).
//       Both keys are optional (the v4 extend-never-repurpose rule): pre-16 events restore
//       unchanged, with the bundle read as "composition unknown".
//  17 — chunked embedding: rebuild gains bodies_n (distinct bodies the embedder was asked for —
//       the ones no cached vector covered), chunks_n (requests those bodies were cut into) and
//       chunks_ok_n (requests answered). A rebuild stops at the first chunk the embedder cannot
//       answer and keeps what it got, so chunks_ok_n < chunks_n is a PARTIAL index that the next
//       rebuild completes; ollama.available now means "every chunk answered". The ollama key keeps
//       its name for the openai format too (extend never repurpose).
//  18 — gate limits: workflow_run_started definition.phases[].done_when[] gains timeout_seconds —
//       the author's per-criterion gate limit from the fence info string (null for agent-judged
//       criteria and for executable ones left on the gate runner's default). Optional in the shape
//       (the v4 extend rule): a pre-18 definition carries no key and restores onto the default.
//       workflow_step_applied gates.criteria[] gains duration_ms (how long the command ran; null
//       for agent-judged criteria and for commands that never ran — malformed-command, spawn-error)
//       and timeout_seconds (the limit the gate applied; null for agent-judged). The command's
//       output tail is shown in the verdict only and never logged. The APPLIED outcome gains
//       "inconclusive" (WORKFLOW_APPLIED_OUTCOMES): a gate run whose every red criterion timed out,
//       recorded as the gates' verdict even when the policy then counted it as a failure. The
//       agent's SUBMITTED outcome stays success | failure (WORKFLOW_STEP_OUTCOMES).
//  19 — unclipped harvest bodies: the first entry that stamps a producer GUARANTEE rather than a
//       payload change. From v19 on a harvest never clips a note body — an artifact over the body
//       limit refuses the whole harvest — so a harvest remember with body_len = MAX_BODY_CODE_POINTS
//       is a whole body. Under v18 and earlier the same event MAY mark a body cut at the limit
//       (UNCLIPPED_HARVEST_SCHEMA_VERSION is that boundary). No event shape changed.
//  20 — rebuild_failed: a rebuild that threw AFTER a staging decision was committed (accept,
//       supersede, and the accept of a retire / re-anchor / retag request). The decision's own event
//       precedes it; message is sanitized exactly like tool_error's. Such a failure is no longer a
//       staging_resolve tool_error — the call succeeds and reports the index as not rebuilt.
//       Other events unchanged.
//  21 — project map: the corpus gains map/ (domain and flow sections the plugin writes) indexed in
//       their own tables beside the notes: map_links holds the section-to-note links (a note anchor
//       equal to a section anchor or lying under it by path segments) and map_deps a section's
//       depends_on edges, both recomputed every rebuild. rebuild gains sections_n, section_links_n
//       (the map_links rows) and section_dead_anchors_n;
//       bodies_n now counts section bodies too. Two new events record the map's writes:
//       map_section_put {id, kind, body_len, anchors_n, depends_on_n, terms_n, commit} and
//       map_section_deleted {id, kind, commit} — no human gate, the map is a synthetic layer the
//       plugin rebuilds. recall gains domains (the domain filter the call rode on, [] for none),
//       sections [{id, kind, fts_rank, vector_rank, cosine, returned}] (the section channel's
//       candidates, capped like candidates) and gap (true when neither a note nor a section passed
//       the relevance threshold — the memory-gap notice was shown); returned_ids and candidates
//       stay notes only, so replay and the never-retrieved metric keep their meaning.
//       workflow_run_started.definition gains recall_domains {phaseId: [domain id]} beside
//       recall_anchors. Every new key is optional in the shape (the v4 extend-never-repurpose rule):
//       a pre-21 event restores unchanged, and a reader treats a missing gap as "not instrumented".
//  22 — diary facts: remember gains tags (the note's tags verbatim, [] for none — tags_n stays) so a
//       reader can tell a diary entry from any other note; session_start gains pid (the server
//       process) so a reader can tell a live session from one cut off without a session_end;
//       workflow_step_applied gains gap on a recall application (the phase bundle's memory-gap
//       verdict, null otherwise) and staged_notes [{id, type}] on a harvest application (the notes
//       it actually staged — dedup noops excluded — null otherwise), so a run's notes and its
//       bundles' gaps are read off the run's own events instead of inferred from neighbouring lines.
//       Every new key is optional to a reader (the v4 extend-never-repurpose rule): an older event
//       reads tags as [], a pid-less session as not live, and a missing gap / staged_notes as
//       "not instrumented".
//  23 — relevance-first fusion: the second entry that stamps a producer GUARANTEE rather than a
//       payload change (the v19 precedent). From v23 on the recall candidates are ordered
//       lexicographically — live anchor class before dead, rrf descending, staleness_boost
//       descending, id — so a drifted note never ranks below a less relevant fresh one and the
//       boost orders exact relevance ties only. Under v22 and earlier the same candidates were
//       ordered by rrf + staleness_boost, a formula that no longer exists, so replay skips those
//       recall events instead of verifying them (RELEVANCE_FIRST_SCHEMA_VERSION is that boundary).
//       No event shape changed: candidates still carry rrf and staleness_boost, the two keys.
//  24 — judge: remember.dedup gains judge — the System One judge's verdict on the staged note against
//       its nearest accepted neighbour {model, relation, probabilities, confidence, recommended,
//       degraded}. null = no judge configured (the menu precedent: absent instrumentation, never
//       false); degraded: true carries the model and nulls for the rest (the call was made and did
//       not answer usably). recommended is the producer's verdict under the dedup-judge threshold,
//       stamped so a reader never recomputes it with a later threshold; the neighbour the verdict is
//       about is dedup.nearest_id, real for an add too. corpus_adopted gains judge_flagged_n — the
//       adopted notes whose verdict recommended a supersede (an adoption has no human gate, so the
//       flag is the only trace). The judge never changes dedup.outcome.
//  25 — run provenance: workflow_run_started gains spec — {slug, knowledge} when the run was started
//       from a migrated spec by its slug (knowledge is the archive's Knowledge as the start read it,
//       null when the archive was absent), null when the phases were passed as text — and
//       base_commit, the project HEAD at start (null in a repository without commits). The producer
//       writes both keys on every start; both are optional in the shape (the v4 extend-never-
//       repurpose rule), so a pre-25 start restores unchanged and reads as "not recorded".
//  26 — run finished: workflow_run_finished {run_id, branch, status} with status complete | failed |
//       escalated (WORKFLOW_FINISHED_STATUSES) marks the step after which the run took that status.
//       It is written in the SAME record as that step's workflow_step_applied — one append, both
//       lines with one ts in one monthly file — so a crash cannot keep the step and lose the finish;
//       a step after which the run goes on writes none. No engine reader: the restore fold derives
//       the status from the steps themselves, so the event has no restore variant. Existing events
//       are unchanged.
export const SCHEMA_VERSION = 26;

// The first schema version whose harvest bodies are guaranteed whole. A fixed boundary, not an alias
// of SCHEMA_VERSION: later bumps must never move it, or old clipped bodies would read as whole.
export const UNCLIPPED_HARVEST_SCHEMA_VERSION = 19;

// The first schema version whose recall candidates are ordered relevance-first (rrf, then the
// staleness boost as a tie-break). A fixed boundary, not an alias of SCHEMA_VERSION: later bumps must
// never move it, or replay would skip events it can reproduce, or verify events of the old formula.
export const RELEVANCE_FIRST_SCHEMA_VERSION = 23;

export const DEDUP_OUTCOMES = ["add", "supersede_suggest", "noop"] as const;
// How the judge reads a staged note A against its nearest accepted neighbour B (v24). The
// dedup-judge module types its question's options by this registry, so the logged enum and the
// options the judge may answer with cannot drift apart.
export const DEDUP_RELATIONS = ["duplicate", "supersedes", "contradicts", "complements", "unrelated"] as const;
export type DedupRelation = (typeof DEDUP_RELATIONS)[number];
// The closed v1 registry of digit-menu decision classes: curation rides staging_resolve, plan-fan
// rides the remember that stages a plan's choice note. commit/boundary classes are a future extend.
export const DECISION_CLASSES = ["curation", "plan-fan"] as const;
export type DecisionClass = (typeof DECISION_CLASSES)[number];
export const RESOLVE_DECISIONS = ["accept", "reject", "supersede"] as const;
export const RETIRE_DECISIONS = ["accept", "reject"] as const;
export const REANCHOR_DECISIONS = ["accept", "reject"] as const;
export const RETAG_DECISIONS = ["accept", "reject"] as const;
// Who staged a re-anchor request: the batch sweep's rename tracing or a manual anchor_repair call.
export const REANCHOR_SOURCES = ["sweep", "manual"] as const;
export type ReanchorSource = (typeof REANCHOR_SOURCES)[number];
export const ANCHOR_LIVENESS = ["tracked", "untracked-exists", "known-elsewhere", "missing"] as const;
export const RECALL_MODES = ["fused", "fts_only", "vector_only", "none"] as const;
export const RECALL_CANDIDATE_WINDOW = 20;

// Who issued a recall: the engine's memory step or a manual tool call. recall() takes this as a
// required argument, so the compiler forces every caller to name its origin — a third caller cannot
// be added without extending this enum. There are exactly two callers today (verified by grep).
export const RECALL_ORIGINS = ["workflow-step", "tool-call"] as const;
export type RecallOrigin = (typeof RECALL_ORIGINS)[number];

// A recall event stamped before schema v5 carries no origin; every reader maps that absence to this
// value rather than dropping or failing on the event.
export const RECALL_ORIGIN_UNKNOWN = "unknown";

// Mirrors converge's Vote union; the bidirectional pin lives in event-schema.test.ts so this
// registry never imports from src/workflow.
export const AGENT_VOTE_VALUES = ["pass", "fail"] as const;
export const WORKFLOW_RESULT_KINDS = ["recall", "execute_step", "harvest"] as const;
// What the agent may SUBMIT. The applied outcome on the log is wider: it also carries the gates'
// own "inconclusive", which no submission can claim.
export const WORKFLOW_STEP_OUTCOMES = ["success", "failure"] as const;
// Mirrors failure-policy's StepOutcome union; the bidirectional pin lives in event-schema.test.ts.
export const WORKFLOW_APPLIED_OUTCOMES = ["success", "failure", "inconclusive"] as const;
export const WORKFLOW_ON_FAIL_ACTIONS = ["rewind", "skip", "escalate"] as const;
export const WORKFLOW_STALE_REASONS = ["branch_not_found"] as const;
// Mirrors run-state's FinishedRunStatus; the bidirectional pin lives in event-schema.test.ts.
export const WORKFLOW_FINISHED_STATUSES = ["complete", "failed", "escalated"] as const;
export const DONE_WHEN_KINDS = ["executable", "agent-judged"] as const;
// Mirrors gate-runner's ExecutableGateReason union; the bidirectional pin lives in event-schema.test.ts
// so this registry never imports from src/workflow.
export const EXECUTABLE_GATE_REASONS = [
  "exit-zero",
  "exit-nonzero",
  "timeout",
  "spawn-error",
  "malformed-command",
] as const;

// The schema version that introduced the workflow events; the restore envelope floor is pinned to it
// (NOT to SCHEMA_VERSION) so events stamped by any past-or-future >=4 producer stay restorable.
const WORKFLOW_EVENTS_MIN_SCHEMA_VERSION = 4;

// The five schema-v1 event names and the enriched v2 event that now subsumes each. A replay or
// backfill reads a legacy name through this map; the reader itself never rewrites the log.
export const BOOTSTRAP_TO_EXTENDED = {
  note_staged: "remember",
  note_deduped: "remember",
  note_accepted: "staging_resolve",
  note_rejected: "staging_resolve",
  note_superseded: "staging_resolve",
} as const;

const envelope = {
  session_id: z.string(),
  ts: z.string(),
  mneme_version: z.string(),
  schema_version: z.literal(SCHEMA_VERSION),
};

// v24: the judge's verdict. Strict on purpose — a field the producer did not promise is a drift, not
// an extension; degraded: true nulls every answer field while keeping the model that was asked.
const judgeVerdictPayload = z
  .object({
    model: z.string(),
    relation: z.enum(DEDUP_RELATIONS).nullable(),
    probabilities: z.record(z.enum(DEDUP_RELATIONS), z.number()).nullable(),
    confidence: z.number().nullable(),
    recommended: z.boolean().nullable(),
    degraded: z.boolean(),
  })
  .strict();

const dedupOutcome = z.object({
  outcome: z.enum(DEDUP_OUTCOMES),
  nearest_id: z.string().nullable(),
  similarity: z.number().nullable(),
  supersede_threshold: z.number(),
  noop_threshold: z.number(),
  degraded: z.boolean(),
  judge: judgeVerdictPayload.nullable(),
});

// branches is present only for known-elsewhere (the local branch tips carrying the path);
// everExisted only for probed missing anchors (false = git never saw the path — a concept).
const anchorLiveness = z.object({
  path: z.string(),
  liveness: z.enum(ANCHOR_LIVENESS),
  branches: z.array(z.string()).optional(),
  everExisted: z.boolean().optional(),
});

// One pre-budget-cutoff candidate in fused order. type/fts_rank/vector_rank/cosine/token_est are
// nullable: a candidate reached by only one channel has no rank in the other, a body absent from the
// index cannot be token-estimated, and a note may carry no type.
// The digit-menu context a deciding call rode on. Null when the call carried none and OPTIONAL in
// the shape: pre-v14 events have no menu key at all (the votes-v6 extend pattern). Write-only for
// the agent: this payload is never rendered back into any agent-facing text.
const menuPayload = z.object({
  decision_class: z.enum(DECISION_CLASSES),
  options_n: z.number().int(),
  recommended_position: z.number().int(),
  chosen_position: z.number().int(),
});

const recallCandidate = z.object({
  id: z.string(),
  type: z.string().nullable(),
  fts_rank: z.number().nullable(),
  vector_rank: z.number().nullable(),
  cosine: z.number().nullable(),
  rrf: z.number(),
  staleness_boost: z.number(),
  token_est: z.number().nullable(),
  in_budget: z.boolean(),
});

// One map section candidate in the section channel's fused order; returned marks the ones the
// cap and the threshold let through.
const recallSectionCandidate = z.object({
  id: z.string(),
  kind: z.enum(["domain", "flow"]),
  fts_rank: z.number().nullable(),
  vector_rank: z.number().nullable(),
  cosine: z.number().nullable(),
  returned: z.boolean(),
});

const recallEvent = z.object({
  type: z.literal("recall"),
  ...envelope,
  query: z.string(),
  budget: z.number(),
  returned_ids: z.array(z.string()),
  degraded: z.boolean(),
  origin: z.enum(RECALL_ORIGINS),
  mode: z.enum(RECALL_MODES),
  corpus_size: z.number(),
  timings: z.object({
    embed_ms: z.number(),
    fts_ms: z.number(),
    fusion_ms: z.number(),
  }),
  candidates: z.array(recallCandidate).max(RECALL_CANDIDATE_WINDOW),
  // v21: the domain filter the call rode on and the section channel's candidates. Optional in the
  // shape so a pre-21 event still validates; returned_ids and candidates stay notes only.
  domains: z.array(z.string()).optional(),
  sections: z.array(recallSectionCandidate).max(RECALL_CANDIDATE_WINDOW).optional(),
  // v21: true when neither a note nor a section passed the threshold (the memory-gap notice was
  // shown). Optional: a pre-21 event has no key and reads as "not instrumented", never as false.
  gap: z.boolean().optional(),
});

const rememberEvent = z.object({
  type: z.literal("remember"),
  ...envelope,
  note_id: z.string(),
  note_type: z.string(),
  body_len: z.number(),
  anchors_n: z.number(),
  tags_n: z.number(),
  tags: z.array(z.string()),
  source: z.string(),
  dedup: dedupOutcome,
  menu: menuPayload.nullable().optional(),
});

// Decision-polymorphic: commit/superseded_id/suggested are nullable so a reject (no commit, no
// target) validates against the same shape a supersede fills in completely. accepted_body_len /
// accepted_anchors_n are the accepted note's measures at accept time (null on reject) — the
// producer stamps them so the edit heuristic compares two records of one log, never a note file.
const stagingResolveEvent = z.object({
  type: z.literal("staging_resolve"),
  ...envelope,
  note_id: z.string(),
  decision: z.enum(RESOLVE_DECISIONS),
  staged_to_resolved_ms: z.number().nullable(),
  commit: z.string().nullable(),
  superseded_id: z.string().nullable(),
  suggested: z.boolean().nullable(),
  accepted_body_len: z.number().int().nullable(),
  accepted_anchors_n: z.number().int().nullable(),
  menu: menuPayload.nullable().optional(),
});

const stagingListedEvent = z.object({
  type: z.literal("staging_listed"),
  ...envelope,
  count: z.number(),
  liveness: z.array(z.object({ id: z.string(), anchors: z.array(anchorLiveness) })),
});

const rebuildEvent = z.object({
  type: z.literal("rebuild"),
  ...envelope,
  duration_ms: z.number(),
  notes_n: z.number(),
  embedded_n: z.number(),
  bodies_n: z.number(),
  chunks_n: z.number(),
  chunks_ok_n: z.number(),
  dead_anchors_n: z.number(),
  staleness: z.array(z.number()),
  // v21: the map population's counters. Optional in the shape so a pre-21 event still validates.
  sections_n: z.number().optional(),
  section_links_n: z.number().optional(),
  section_dead_anchors_n: z.number().optional(),
  ollama: z.object({ available: z.boolean(), retries: z.number() }),
});

const rebuildFailedEvent = z.object({
  type: z.literal("rebuild_failed"),
  ...envelope,
  message: z.string(),
});

const noteRetireStagedEvent = z.object({
  type: z.literal("note_retire_staged"),
  ...envelope,
  request_id: z.string(),
  target_id: z.string(),
  reason: z.string(),
});

// commit is null for a rejected retire (nothing was written to the corpus repo).
const noteRetireResolvedEvent = z.object({
  type: z.literal("note_retire_resolved"),
  ...envelope,
  request_id: z.string(),
  target_id: z.string(),
  decision: z.enum(RETIRE_DECISIONS),
  commit: z.string().nullable(),
});

// score is the git rename-similarity percentage for a sweep-traced candidate and null for a manual
// repair (no tracing ran); source names who staged the request.
const noteReanchorStagedEvent = z.object({
  type: z.literal("note_reanchor_staged"),
  ...envelope,
  request_id: z.string(),
  target_id: z.string(),
  old_anchor: z.string(),
  new_anchor: z.string(),
  score: z.number().nullable(),
  source: z.enum(REANCHOR_SOURCES),
});

// commit is null for a rejected repair (nothing was written to the corpus repo).
const noteReanchorResolvedEvent = z.object({
  type: z.literal("note_reanchor_resolved"),
  ...envelope,
  request_id: z.string(),
  target_id: z.string(),
  decision: z.enum(REANCHOR_DECISIONS),
  commit: z.string().nullable(),
});

// A staged anchor -> tags move: the concept string leaves anchors[] and joins tags[] on accept.
const noteRetagStagedEvent = z.object({
  type: z.literal("note_retag_staged"),
  ...envelope,
  request_id: z.string(),
  target_id: z.string(),
  anchor: z.string(),
});

// commit is null for a rejected retag (nothing was written to the corpus repo).
const noteRetagResolvedEvent = z.object({
  type: z.literal("note_retag_resolved"),
  ...envelope,
  request_id: z.string(),
  target_id: z.string(),
  decision: z.enum(RETAG_DECISIONS),
  commit: z.string().nullable(),
});

// One batch-stager pass over the corpus: what it staged and what it only reported. The per-request
// detail lives in the note_reanchor_staged / note_retag_staged events the pass emitted alongside.
const anchorSweepEvent = z.object({
  type: z.literal("anchor_sweep"),
  ...envelope,
  staged_n: z.number().int(),
  ambiguous_n: z.number().int(),
  parked_n: z.number().int(),
  unknown_to_git_n: z.number().int(),
  no_successor_n: z.number().int(),
  untracked_n: z.number().int(),
  retag_staged_n: z.number().int(),
  skipped_neutral_n: z.number().int(),
});

// marker is the offending token findForbiddenMarkup named; the log is same-UID data, never agent
// context, so recording it verbatim is safe and is what makes the rejection debuggable.
const bundleNoteRejectedEvent = z.object({
  type: z.literal("bundle_note_rejected"),
  ...envelope,
  note_id: z.string(),
  marker: z.string(),
});

// One adoption of a corpus that drifted apart from this one. source_path is the canonical directory
// the notes came from; skipped_n counts both kinds of skip (already present by id, and a duplicate
// the receiving corpus's dedup recognized).
const corpusAdoptedEvent = z.object({
  type: z.literal("corpus_adopted"),
  ...envelope,
  source_path: z.string(),
  adopted_n: z.number().int(),
  skipped_n: z.number().int(),
  // v24: adopted notes whose judge verdict recommended a supersede — flagged in the report, since an
  // adoption crosses the human gate by design.
  judge_flagged_n: z.number().int(),
});

// v21: one map write. No human gate — the map is a synthetic layer the plugin rebuilds — so the
// write itself is the record; commit is the corpus commit that carries it, and the counts are the
// section's measures at write time (code points for the body, like remember's body_len).
const mapSectionPutEvent = z.object({
  type: z.literal("map_section_put"),
  ...envelope,
  id: z.string(),
  kind: z.enum(["domain", "flow"]),
  body_len: z.number().int(),
  anchors_n: z.number().int(),
  depends_on_n: z.number().int(),
  terms_n: z.number().int(),
  commit: z.string(),
});

const mapSectionDeletedEvent = z.object({
  type: z.literal("map_section_deleted"),
  ...envelope,
  id: z.string(),
  kind: z.enum(["domain", "flow"]),
  commit: z.string(),
});

// session_end carries only the envelope; session_start adds the server's pid (v22). An ABSENT
// session_end means the session was cut off (SIGKILL, kernel panic, killed terminal) — that is
// normal, NOT a data error; Phase-6 duration analysis pairs each session_start with its session_end
// and treats a missing end as open, and the pid is what tells such a session from a live one.
const sessionStartEvent = z.object({ type: z.literal("session_start"), ...envelope, pid: z.number().int().positive() });
const sessionEndEvent = z.object({ type: z.literal("session_end"), ...envelope });

const toolErrorEvent = z.object({
  type: z.literal("tool_error"),
  ...envelope,
  tool: z.string(),
  message: z.string(),
});

// The version-tolerant envelope for RESTORING workflow runs (see the v4 changelog rule). Producers
// never use it: live writes validate against the strict envelope above.
const restoreEnvelope = {
  session_id: z.string(),
  ts: z.string(),
  mneme_version: z.string(),
  schema_version: z.number().int().min(WORKFLOW_EVENTS_MIN_SCHEMA_VERSION),
};

// command is null for agent-judged criteria; both criterion kinds share one payload shape.
// timeout_seconds is null unless the author set a limit, and absent from pre-v18 definitions.
const doneWhenCriterion = z.object({
  kind: z.enum(DONE_WHEN_KINDS),
  description: z.string(),
  command: z.string().nullable(),
  timeout_seconds: z.number().int().nullable().optional(),
});

const runPhase = z.object({
  id: z.string(),
  deps: z.array(z.string()),
  agent_role: z.string(),
  description: z.string(),
  tasks: z.array(z.string()),
  done_when: z.array(doneWhenCriterion),
});

const runStep = z.object({
  id: z.string(),
  max_attempts: z.number().int(),
  on_fail: z.object({ action: z.enum(WORKFLOW_ON_FAIL_ACTIONS), to: z.string().nullable() }),
});

const runDefinitionPayload = z.object({
  phases: z.array(runPhase),
  steps: z.array(runStep),
  max_iterations: z.number().int(),
  recall_budget: z.number().int(),
  recall_anchors: z.record(z.string(), z.array(z.string())),
  // Optional in the shape (producer and restore alike): a pre-v21 definition carries no key and
  // restores unscoped (the v4 extend-never-repurpose rule).
  recall_domains: z.record(z.string(), z.array(z.string())).optional(),
});

const gateVotePayload = z.object({
  vote: z.enum(AGENT_VOTE_VALUES),
  remarks: z.string().nullable(),
});

// votes is null for executable criteria and OPTIONAL in the shape: pre-v6 gates events carry no
// votes key at all, and the restore envelope must keep parsing them (the v4 extend rule).
const gateCriterionPayload = z.object({
  kind: z.enum(DONE_WHEN_KINDS),
  description: z.string(),
  passed: z.boolean(),
  reason: z.enum(EXECUTABLE_GATE_REASONS).nullable(),
  votes: z.array(gateVotePayload).nullable().optional(),
  // Optional in the shape: pre-v18 gates events carry neither key.
  duration_ms: z.number().int().nullable().optional(),
  timeout_seconds: z.number().int().nullable().optional(),
});

const runSpecPayload = z.object({
  slug: z.string(),
  knowledge: z.array(z.string()).nullable(),
});

const workflowRunStartedPayload = {
  run_id: z.string(),
  branch: z.string(),
  definition: runDefinitionPayload,
  // Optional in the shape: a pre-v25 start carries neither key (see the v25 changelog entry).
  spec: runSpecPayload.nullable().optional(),
  base_commit: z.string().nullable().optional(),
};

// step_id/outcome/attempt are null for recall and harvest applications; gates is non-null only for a
// gated final-step application; harvested_n is non-null only for a harvest application.
const workflowStepAppliedPayload = {
  run_id: z.string(),
  branch: z.string(),
  phase_id: z.string(),
  result_kind: z.enum(WORKFLOW_RESULT_KINDS),
  step_id: z.string().nullable(),
  outcome: z.enum(WORKFLOW_APPLIED_OUTCOMES).nullable(),
  attempt: z.number().int().nullable(),
  gates: z
    .object({
      passed: z.boolean(),
      executable_n: z.number().int(),
      agent_judged_n: z.number().int(),
      criteria: z.array(gateCriterionPayload),
    })
    .nullable(),
  harvested_n: z.number().int().nullable(),
  // Null for non-harvest applications and OPTIONAL in the shape: pre-v7 harvest events carry no
  // dedup_rejected key, and the restore envelope must keep parsing them (the v4 extend rule).
  dedup_rejected: z
    .array(z.object({ nearest_id: z.string(), similarity: z.number() }))
    .nullable()
    .optional(),
  // The recall application's bundle as compiled — non-null only for result_kind "recall". Optional
  // in the shape: a pre-v16 recall event carries no key at all, which the fold reads as "the
  // composition of that phase's bundle is unknown" rather than "the bundle was empty".
  bundle_notes: z
    .array(z.object({ id: z.string(), type: z.string() }))
    .nullable()
    .optional(),
  // The harvest application's usage declaration — non-null only for result_kind "harvest", where
  // [] and absence mean DIFFERENT things (see the v16 changelog).
  used_notes: z
    .array(z.object({ id: z.string(), evidence: z.string() }))
    .nullable()
    .optional(),
  // v22: the recall application's memory-gap verdict — non-null only for result_kind "recall".
  // Optional in the shape: a pre-v22 recall application has no key, read as "not instrumented".
  gap: z.boolean().nullable().optional(),
  // v22: the notes a harvest application actually staged — non-null only for result_kind
  // "harvest"; [] means it staged none. Optional in the shape for the same pre-v22 reason.
  staged_notes: z
    .array(z.object({ id: z.string(), type: z.string() }))
    .nullable()
    .optional(),
};

const workflowRunMarkedStalePayload = {
  run_id: z.string(),
  branch: z.string(),
  reason: z.enum(WORKFLOW_STALE_REASONS),
};

// reason is the human's free-text refusal, validated to a single clean line at the tool boundary.
const workflowRunAbandonedPayload = {
  run_id: z.string(),
  branch: z.string(),
  reason: z.string(),
};

export const workflowRunStartedEvent = z.object({
  type: z.literal("workflow_run_started"),
  ...envelope,
  ...workflowRunStartedPayload,
});

export const workflowStepAppliedEvent = z.object({
  type: z.literal("workflow_step_applied"),
  ...envelope,
  ...workflowStepAppliedPayload,
});

export const workflowRunMarkedStaleEvent = z.object({
  type: z.literal("workflow_run_marked_stale"),
  ...envelope,
  ...workflowRunMarkedStalePayload,
});

export const workflowRunAbandonedEvent = z.object({
  type: z.literal("workflow_run_abandoned"),
  ...envelope,
  ...workflowRunAbandonedPayload,
});

// v26: producer schema only — no engine reader folds it, so there is no restore variant.
export const workflowRunFinishedEvent = z.object({
  type: z.literal("workflow_run_finished"),
  ...envelope,
  run_id: z.string(),
  branch: z.string(),
  status: z.enum(WORKFLOW_FINISHED_STATUSES),
});

export const workflowRunStartedRestore = z.object({
  type: z.literal("workflow_run_started"),
  ...restoreEnvelope,
  ...workflowRunStartedPayload,
});

export const workflowStepAppliedRestore = z.object({
  type: z.literal("workflow_step_applied"),
  ...restoreEnvelope,
  ...workflowStepAppliedPayload,
});

export const workflowRunMarkedStaleRestore = z.object({
  type: z.literal("workflow_run_marked_stale"),
  ...restoreEnvelope,
  ...workflowRunMarkedStalePayload,
});

export const workflowRunAbandonedRestore = z.object({
  type: z.literal("workflow_run_abandoned"),
  ...restoreEnvelope,
  ...workflowRunAbandonedPayload,
});

export const eventSchema = z.discriminatedUnion("type", [
  recallEvent,
  rememberEvent,
  stagingResolveEvent,
  stagingListedEvent,
  noteRetireStagedEvent,
  noteRetireResolvedEvent,
  noteReanchorStagedEvent,
  noteReanchorResolvedEvent,
  noteRetagStagedEvent,
  noteRetagResolvedEvent,
  anchorSweepEvent,
  bundleNoteRejectedEvent,
  corpusAdoptedEvent,
  mapSectionPutEvent,
  mapSectionDeletedEvent,
  rebuildEvent,
  rebuildFailedEvent,
  sessionStartEvent,
  sessionEndEvent,
  toolErrorEvent,
  workflowRunStartedEvent,
  workflowStepAppliedEvent,
  workflowRunMarkedStaleEvent,
  workflowRunAbandonedEvent,
  workflowRunFinishedEvent,
]);
