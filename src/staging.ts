import { existsSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { MnemeConfig } from "./config";
import type { Corpus } from "./corpus";
import { commitPaths } from "./corpus-git";
import { planCommitIdentityCapture, writeCommitIdentityCapture } from "./commit-identity-store";
import { runGit } from "./git";
import type { EmbeddingsClient } from "./embeddings";
import type { EventWriter } from "./events";
import { serializeNote, parseNote, isNoteId } from "./note";
import type { Note, NoteFrontmatter, NoteType } from "./note";
import { singleLineProblem } from "./response-text";
import { assertCleanNoteBody } from "./sanitize-body";
import { classifyCandidate } from "./dedup";
import { judgeNeighbor } from "./dedup-judge";
import type { JudgeVerdict } from "./dedup-judge";
import type { JudgeClient } from "./judge";
import type { RebuildDeps } from "./index-db";
import { refreshIndexAfterDecision } from "./index-refresh";
import type { IndexRefresh } from "./index-refresh";
import { createLivenessContext, pathEverExisted, resolveAnchorLiveness } from "./anchor-liveness";
import type { LivenessContext, StagedAnchor } from "./anchor-liveness";
import { sidecarFor, writeSidecar, readSidecar, removeSidecar, dedupSummary } from "./dedup-sidecar";
import type { StagedClassification, DedupSummary } from "./dedup-sidecar";
import { emitRemember, dedupPayload, dedupFromClassification, appendReanchorResolved, appendRetagResolved, appendRetireResolved, appendStagingResolve } from "./staging-resolve";
import type { MenuContext } from "./staging-resolve";
import { countReanchorRequests, countRetagRequests, countRetireRequests, readReanchorRequest, readRetagRequest, readRetireRequest, removeReanchorRequest, removeRetagRequest, removeRetireRequest } from "./curation";
import type { ReanchorRequest, RetagRequest, RetireRequest } from "./curation";
import { isTracked } from "./staleness";

export class StagingError extends Error {}

// The source a remember carries when the agent calls the tool by hand — the harvest stamps its own
// (HARVEST_SOURCE). Exported so the readers that tell the two apart never import the server.
export const REMEMBER_TOOL_SOURCE = "mcp";

export interface StagingDeps {
  corpus: Corpus;
  projectRoot: string;
  config: MnemeConfig;
  clock: () => Date;
  idFactory: () => string;
  embeddings: EmbeddingsClient;
  eventWriter: EventWriter;
  // The System One judge, present exactly when MNEME_JUDGE_API_KEY is configured; without it every
  // dedup verdict is null and staging behaves byte-for-byte as before the judge existed.
  judge?: JudgeClient;
}

export interface RememberInput {
  type: NoteType;
  body: string;
  anchors: string[];
  tags?: string[];
  source: string;
  menu?: MenuContext;
}

export interface StagedRemember {
  outcome: "staged";
  noteId: string;
  type: NoteType;
  dedup: "add" | "supersede_offer";
  nearestId: string | null;
  similarity: number | null;
  degraded: boolean;
  judge: JudgeVerdict | null;
}

export type RememberResult =
  | StagedRemember
  | { outcome: "noop"; noteId: string; existingId: string; similarity: number };

// body is the staged note's WHOLE text: the curator decides on everything the note says, and its
// first line stays the one-line essence because that is where every note front-loads its point.
export interface StagingEntry {
  id: string;
  type: NoteType;
  body: string;
  anchors: StagedAnchor[];
  tags: string[];
  dedup: DedupSummary;
}

export type ResolveDecision = "accept" | "reject" | { supersede: string };

// Every outcome that committed carries index: whether the rebuild after the commit went through.
export type ResolveResult =
  | { outcome: "accepted"; noteId: string; commit: string; index: IndexRefresh }
  | { outcome: "rejected"; noteId: string }
  | { outcome: "superseded"; noteId: string; supersededId: string; commit: string; suggested: boolean; index: IndexRefresh }
  | { outcome: "retired"; requestId: string; noteId: string; commit: string; index: IndexRefresh }
  | { outcome: "retire_rejected"; requestId: string; noteId: string }
  | {
      outcome: "reanchored";
      requestId: string;
      noteId: string;
      oldAnchor: string;
      newAnchor: string;
      commit: string;
      index: IndexRefresh;
    }
  | { outcome: "reanchor_rejected"; requestId: string; noteId: string }
  | { outcome: "retagged"; requestId: string; noteId: string; anchor: string; commit: string; index: IndexRefresh }
  | { outcome: "retag_rejected"; requestId: string; noteId: string };

const NOTE_EXTENSION = ".md";

function notePath(directory: string, id: string): string {
  return join(directory, `${id}${NOTE_EXTENSION}`);
}

export async function remember(deps: StagingDeps, input: RememberInput): Promise<RememberResult> {
  assertCleanNoteBody(input.body);
  requireCleanValues("tag", input.tags ?? []);
  requireCleanValues("anchor", input.anchors);
  const commit = await resolveHead(deps.projectRoot);
  const noteId = deps.idFactory();
  if (!isNoteId(noteId)) {
    throw new StagingError(`idFactory produced an invalid note id: ${noteId}`);
  }
  const classification = await classifyCandidate(deps.corpus.indexPath, deps.embeddings, input.body, deps.config.dedup);
  if (classification.kind === "noop") {
    return dedupeNoop(deps, noteId, input, classification.neighborId, classification.similarity);
  }
  return stageNote(deps, noteId, commit, input, classification);
}

// Tags and anchors reach tool responses (staging_list, the recall body, the bundle header, map and
// sweep lines), so the response rule is held at the door, before dedup and before anything is
// written — and before validateAnchor, whose refusals echo the value. The note grammar stays
// lenient: a value stored before this door existed must still read, retire and render (neutralized).
function requireCleanValues(subject: string, values: string[]): void {
  for (const value of values) {
    const problem = singleLineProblem(subject, value);
    if (problem !== null) {
      throw new StagingError(problem);
    }
  }
}

// The project HEAD every corpus write pins as its drift base — a note's frontmatter commit and a
// map section's alike.
export async function resolveHead(projectRoot: string): Promise<string> {
  const result = await runGit(projectRoot, ["rev-parse", "HEAD"]);
  if (result.exitCode !== 0) {
    throw new StagingError(
      "project has no resolvable HEAD - a repository without commits cannot anchor notes or map sections; " +
        `make the first commit, then retry: ${result.stderr.trim()}`,
    );
  }
  return result.stdout.trim();
}

function dedupeNoop(
  deps: StagingDeps,
  noteId: string,
  input: RememberInput,
  existingId: string,
  similarity: number,
): RememberResult {
  emitRemember(deps, noteId, input, dedupPayload("noop", existingId, similarity, false, deps.config.dedup, null));
  return { outcome: "noop", noteId, existingId, similarity };
}

// The judge is asked after the cosine classification and before anything is written: its verdict
// lands in the sidecar and the event beside the cosine facts, never instead of them.
async function stageNote(
  deps: StagingDeps,
  noteId: string,
  commit: string,
  input: RememberInput,
  classification: StagedClassification,
): Promise<StagedRemember> {
  const frontmatter: NoteFrontmatter = {
    id: noteId,
    type: input.type,
    anchors: input.anchors,
    commit,
    created: deps.clock().toISOString(),
  };
  // The MCP boundary normalizes an empty tags array to key absence — the note schema keeps
  // exactly one spelling of "no tags" (the retired:false precedent).
  if (input.tags !== undefined && input.tags.length > 0) {
    frontmatter.tags = input.tags;
  }
  const serialized = serializeNote({ frontmatter, body: input.body });
  const judge = await judgeNeighbor(
    deps,
    { type: input.type, tags: input.tags ?? [], anchors: input.anchors, body: input.body },
    classification,
  );
  const sidecar = sidecarFor(classification, deps.config.dedup, judge);
  writeFileSync(notePath(deps.corpus.stagingDir, noteId), serialized);
  writeSidecar(deps.corpus, noteId, sidecar);
  emitRemember(deps, noteId, input, dedupFromClassification(classification, deps.config.dedup, judge));
  return {
    outcome: "staged",
    noteId,
    type: input.type,
    dedup: sidecar.dedup,
    nearestId: sidecar.nearest_id,
    similarity: sidecar.similarity,
    degraded: sidecar.degraded,
    judge: sidecar.judge,
  };
}

// The cheap read the workflow boundary needs: how many decisions await review — staged notes AND
// queued retire/re-anchor requests — with no liveness resolution, no sidecar reads and no
// staging_listed event; listing stays the reviewed act.
export function countStagedNotes(corpus: Corpus): number {
  const stagedNotes = readdirSync(corpus.stagingDir).filter((name) => name.endsWith(NOTE_EXTENSION)).length;
  return stagedNotes + countRetireRequests(corpus) + countReanchorRequests(corpus) + countRetagRequests(corpus);
}

export async function stagingList(deps: StagingDeps): Promise<StagingEntry[]> {
  const files = readdirSync(deps.corpus.stagingDir)
    .filter((name) => name.endsWith(NOTE_EXTENSION))
    .sort();
  const entries: StagingEntry[] = [];
  // The branch-tips context is built ONCE for the listing, never per staged note.
  const context = await createLivenessContext(deps.projectRoot);
  for (const file of files) {
    entries.push(await stagingEntry(deps.corpus, context, file));
  }
  deps.eventWriter.append({
    type: "staging_listed",
    count: entries.length,
    liveness: entries.map((entry) => ({ id: entry.id, anchors: entry.anchors })),
  });
  return entries;
}

async function stagingEntry(corpus: Corpus, context: LivenessContext, file: string): Promise<StagingEntry> {
  const id = file.slice(0, -NOTE_EXTENSION.length);
  const note = parseNote(readFileSync(join(corpus.stagingDir, file), "utf8"));
  return {
    id,
    type: note.frontmatter.type,
    body: note.body,
    anchors: await probeMissingAnchors(context, await resolveAnchorLiveness(context, note.frontmatter.anchors)),
    tags: note.frontmatter.tags ?? [],
    dedup: dedupSummary(readSidecar(corpus, id)),
  };
}

// The intake concept-anchor probe runs ONLY for missing anchors of staged notes (a handful at
// most): a path git never saw earns the "likely a concept, not a file" warning downstream.
async function probeMissingAnchors(context: LivenessContext, anchors: StagedAnchor[]): Promise<StagedAnchor[]> {
  return Promise.all(
    anchors.map(async (anchor) =>
      anchor.liveness === "missing"
        ? { ...anchor, everExisted: await pathEverExisted(context.projectRoot, anchor.path) }
        : anchor,
    ),
  );
}

// menu is the digit-menu context of the deciding call; v1 stamps it on NOTE resolutions only —
// request resolutions (retire/reanchor/retag) keep their own event types untouched.
export async function stagingResolve(
  deps: StagingDeps,
  id: string,
  decision: ResolveDecision,
  menu?: MenuContext,
): Promise<ResolveResult> {
  if (!isNoteId(id)) {
    throw new StagingError(`invalid staged note id: ${id}`);
  }
  const retireRequest = readRetireRequest(deps.corpus, id);
  if (retireRequest !== undefined) {
    return resolveRetireRequest(deps, retireRequest, decision);
  }
  const reanchorRequest = readReanchorRequest(deps.corpus, id);
  if (reanchorRequest !== undefined) {
    return resolveReanchorRequest(deps, reanchorRequest, decision);
  }
  const retagRequest = readRetagRequest(deps.corpus, id);
  if (retagRequest !== undefined) {
    return resolveRetagRequest(deps, retagRequest, decision);
  }
  if (decision === "reject") {
    return rejectNote(deps, id, menu ?? null);
  }
  if (decision === "accept") {
    return acceptNote(deps, id, menu ?? null);
  }
  return supersedeNote(deps, id, decision.supersede, menu ?? null);
}

// The retire decision resolves like any staged item: accept rewrites the note's frontmatter
// (retired: true) in place — the file stays in notes/ as history — commits the corpus, and rebuilds
// so recall and dedup stop seeing it; reject just drops the request. Both outcomes are logged.
async function resolveRetireRequest(
  deps: StagingDeps,
  request: RetireRequest,
  decision: ResolveDecision,
): Promise<ResolveResult> {
  if (decision !== "accept" && decision !== "reject") {
    throw new StagingError(`a retire request resolves with accept or reject only: ${request.requestId}`);
  }
  if (decision === "reject") {
    removeRetireRequest(deps.corpus, request.requestId);
    appendRetireResolved(deps, request.requestId, request.targetId, "reject", null);
    return { outcome: "retire_rejected", requestId: request.requestId, noteId: request.targetId };
  }
  markNoteRetired(deps.corpus, request.targetId);
  const commit = await commitPaths(
    deps.corpus,
    [notesRelPath(request.targetId)],
    `Retire note ${shortId(request.targetId)}`,
  );
  removeRetireRequest(deps.corpus, request.requestId);
  appendRetireResolved(deps, request.requestId, request.targetId, "accept", commit);
  const index = await refreshIndexAfterDecision(rebuildDeps(deps), deps.corpus.corpusDir);
  return { outcome: "retired", requestId: request.requestId, noteId: request.targetId, commit, index };
}

// The re-anchor decision resolves like a retire: accept re-checks the new path is still tracked
// (the tree may have moved between staging and the decision — a failure keeps the request queued),
// rewrites the note's anchors in place, commits the corpus, and rebuilds; reject drops the request.
async function resolveReanchorRequest(
  deps: StagingDeps,
  request: ReanchorRequest,
  decision: ResolveDecision,
): Promise<ResolveResult> {
  if (decision !== "accept" && decision !== "reject") {
    throw new StagingError(`a re-anchor request resolves with accept or reject only: ${request.requestId}`);
  }
  if (decision === "reject") {
    removeReanchorRequest(deps.corpus, request.requestId);
    appendReanchorResolved(deps, request.requestId, request.targetId, "reject", null);
    return { outcome: "reanchor_rejected", requestId: request.requestId, noteId: request.targetId };
  }
  if (!(await isTracked(deps.projectRoot, request.newAnchor))) {
    throw new StagingError(
      `new anchor ${request.newAnchor} is no longer tracked by the project's git; ` +
        `request ${request.requestId} stays queued — restore the path or reject the request`,
    );
  }
  markNoteReanchored(deps.corpus, request);
  const commit = await commitPaths(
    deps.corpus,
    [notesRelPath(request.targetId)],
    `Re-anchor note ${shortId(request.targetId)}`,
  );
  removeReanchorRequest(deps.corpus, request.requestId);
  appendReanchorResolved(deps, request.requestId, request.targetId, "accept", commit);
  const index = await refreshIndexAfterDecision(rebuildDeps(deps), deps.corpus.corpusDir);
  return {
    outcome: "reanchored",
    requestId: request.requestId,
    noteId: request.targetId,
    oldAnchor: request.oldAnchor,
    newAnchor: request.newAnchor,
    commit,
    index,
  };
}

// The retag decision resolves like a re-anchor: accept moves the string out of anchors[] into
// tags[] in place (the address list shrinks, the topic list grows, the body never changes), commits
// the corpus, and rebuilds; reject drops the request.
async function resolveRetagRequest(
  deps: StagingDeps,
  request: RetagRequest,
  decision: ResolveDecision,
): Promise<ResolveResult> {
  if (decision !== "accept" && decision !== "reject") {
    throw new StagingError(`a retag request resolves with accept or reject only: ${request.requestId}`);
  }
  if (decision === "reject") {
    removeRetagRequest(deps.corpus, request.requestId);
    appendRetagResolved(deps, request.requestId, request.targetId, "reject", null);
    return { outcome: "retag_rejected", requestId: request.requestId, noteId: request.targetId };
  }
  markNoteRetagged(deps.corpus, request);
  const commit = await commitPaths(
    deps.corpus,
    [notesRelPath(request.targetId)],
    `Retag note ${shortId(request.targetId)}`,
  );
  removeRetagRequest(deps.corpus, request.requestId);
  appendRetagResolved(deps, request.requestId, request.targetId, "accept", commit);
  const index = await refreshIndexAfterDecision(rebuildDeps(deps), deps.corpus.corpusDir);
  return {
    outcome: "retagged",
    requestId: request.requestId,
    noteId: request.targetId,
    anchor: request.anchor,
    commit,
    index,
  };
}

// Retry-convergent like markNoteReanchored: a note already carrying the string in tags skips the
// write, so a crash between the rewrite and the commit re-runs cleanly.
function markNoteRetagged(corpus: Corpus, request: RetagRequest): void {
  const path = notePath(corpus.notesDir, request.targetId);
  if (!existsSync(path)) {
    throw new StagingError(`no note to retag: ${request.targetId}`);
  }
  const note = parseNote(readFileSync(path, "utf8"));
  const tags = note.frontmatter.tags ?? [];
  if (!note.frontmatter.anchors.includes(request.anchor)) {
    if (tags.includes(request.anchor)) return;
    throw new StagingError(`note ${request.targetId} does not anchor ${request.anchor}`);
  }
  const frontmatter: NoteFrontmatter = {
    ...note.frontmatter,
    anchors: note.frontmatter.anchors.filter((anchor) => anchor !== request.anchor),
    tags: tags.includes(request.anchor) ? tags : [...tags, request.anchor],
  };
  writeFileSync(path, serializeNote({ frontmatter, body: note.body }));
}

// Retry-convergent, the resolve non-atomicity discipline: a crash after the rewrite but before the
// commit re-runs cleanly — anchors already carrying the new path skip the write, and commitPaths
// returns the existing HEAD on an empty diff.
function markNoteReanchored(corpus: Corpus, request: ReanchorRequest): void {
  const path = notePath(corpus.notesDir, request.targetId);
  if (!existsSync(path)) {
    throw new StagingError(`no note to re-anchor: ${request.targetId}`);
  }
  const note = parseNote(readFileSync(path, "utf8"));
  if (!note.frontmatter.anchors.includes(request.oldAnchor)) {
    if (note.frontmatter.anchors.includes(request.newAnchor)) return;
    throw new StagingError(`note ${request.targetId} does not anchor ${request.oldAnchor}`);
  }
  const anchors = [
    ...new Set(note.frontmatter.anchors.map((anchor) => (anchor === request.oldAnchor ? request.newAnchor : anchor))),
  ];
  writeFileSync(path, serializeNote({ frontmatter: { ...note.frontmatter, anchors }, body: note.body }));
}

function markNoteRetired(corpus: Corpus, targetId: string): void {
  const path = notePath(corpus.notesDir, targetId);
  if (!existsSync(path)) {
    throw new StagingError(`no note to retire: ${targetId}`);
  }
  const note = parseNote(readFileSync(path, "utf8"));
  writeFileSync(path, serializeNote({ frontmatter: { ...note.frontmatter, retired: true }, body: note.body }));
}

async function acceptNote(deps: StagingDeps, id: string, menu: MenuContext | null): Promise<ResolveResult> {
  const pending = readPendingNote(deps.corpus, id);
  const capture = await planCommitIdentityCapture(deps, [pending.note.frontmatter.commit]);
  const accepted = settlePendingNote(deps.corpus, id, pending, (frontmatter) => frontmatter);
  const identityPaths = await writeCommitIdentityCapture(deps.corpus, capture);
  const commit = await commitPaths(deps.corpus, [notesRelPath(id), ...identityPaths], `Add note ${shortId(id)}`);
  appendStagingResolve(deps, id, "accept", {
    commit,
    superseded_id: null,
    suggested: null,
    ...acceptedMeasures(accepted),
    menu,
  });
  removeSidecar(deps.corpus, id);
  const index = await refreshIndexAfterDecision(rebuildDeps(deps), deps.corpus.corpusDir);
  return { outcome: "accepted", noteId: id, commit, index };
}

async function supersedeNote(deps: StagingDeps, id: string, target: string, menu: MenuContext | null): Promise<ResolveResult> {
  validateSupersedeTarget(deps.corpus, id, target);
  const suggested = readSidecar(deps.corpus, id)?.nearest_id === target;
  const pending = readPendingNote(deps.corpus, id);
  const capture = await planCommitIdentityCapture(deps, [pending.note.frontmatter.commit]);
  const accepted = settlePendingNote(deps.corpus, id, pending, (frontmatter) => ({ ...frontmatter, supersedes: target }));
  const identityPaths = await writeCommitIdentityCapture(deps.corpus, capture);
  const commit = await commitPaths(
    deps.corpus,
    [notesRelPath(id), ...identityPaths],
    `Supersede ${shortId(target)} with ${shortId(id)}`,
  );
  appendStagingResolve(deps, id, "supersede", {
    commit,
    superseded_id: target,
    suggested,
    ...acceptedMeasures(accepted),
    menu,
  });
  removeSidecar(deps.corpus, id);
  const index = await refreshIndexAfterDecision(rebuildDeps(deps), deps.corpus.corpusDir);
  return { outcome: "superseded", noteId: id, supersededId: target, commit, suggested, index };
}

// The accepted note's measures at accept time, stamped into the resolve event so the edit
// heuristic compares two records of one log. Code-point length mirrors emitRemember's body_len.
function acceptedMeasures(note: Note): { accepted_body_len: number; accepted_anchors_n: number } {
  return {
    accepted_body_len: [...note.body].length,
    accepted_anchors_n: note.frontmatter.anchors.length,
  };
}

function validateSupersedeTarget(corpus: Corpus, id: string, target: string): void {
  if (!isNoteId(target)) {
    throw new StagingError(`supersede target is not a valid note id: ${target}`);
  }
  if (target === id) {
    throw new StagingError(`a note cannot supersede itself: ${id}`);
  }
  if (!existsSync(notePath(corpus.notesDir, target))) {
    throw new StagingError(`supersede target does not exist in notes: ${target}`);
  }
}

function rejectNote(deps: StagingDeps, id: string, menu: MenuContext | null): ResolveResult {
  const stagingPath = notePath(deps.corpus.stagingDir, id);
  if (!existsSync(stagingPath)) {
    if (existsSync(notePath(deps.corpus.archiveDir, id))) {
      removeSidecar(deps.corpus, id);
      return { outcome: "rejected", noteId: id };
    }
    throw new StagingError(`no staged note to reject: ${id}`);
  }
  renameSync(stagingPath, notePath(deps.corpus.archiveDir, id));
  removeSidecar(deps.corpus, id);
  appendStagingResolve(deps, id, "reject", {
    commit: null,
    superseded_id: null,
    suggested: null,
    accepted_body_len: null,
    accepted_anchors_n: null,
    menu,
  });
  return { outcome: "rejected", noteId: id };
}

interface PendingNote {
  note: Note;
  settled: boolean;
}

// The note a resolve acts on: the staged file, or the one already in notes/ when a crash moved it
// before the commit — the retry-convergent re-run.
function readPendingNote(corpus: Corpus, id: string): PendingNote {
  const stagingPath = notePath(corpus.stagingDir, id);
  if (existsSync(stagingPath)) return { note: parseNote(readFileSync(stagingPath, "utf8")), settled: false };
  const settledPath = notePath(corpus.notesDir, id);
  if (existsSync(settledPath)) return { note: parseNote(readFileSync(settledPath, "utf8")), settled: true };
  throw new StagingError(`no staged note to resolve: ${id}`);
}

// Returns the note as written to notes/, so the caller can stamp the accepted measures without a
// second read of its own.
function settlePendingNote(
  corpus: Corpus,
  id: string,
  pending: PendingNote,
  transform: (frontmatter: NoteFrontmatter) => NoteFrontmatter,
): Note {
  if (pending.settled) return pending.note;
  const resolved: Note = { frontmatter: transform(pending.note.frontmatter), body: pending.note.body };
  writeFileSync(notePath(corpus.notesDir, id), serializeNote(resolved));
  rmSync(notePath(corpus.stagingDir, id), { force: true });
  return resolved;
}

export function rebuildDeps(deps: StagingDeps): RebuildDeps {
  return {
    indexPath: deps.corpus.indexPath,
    notesDir: deps.corpus.notesDir,
    mapDir: deps.corpus.mapDir,
    commitIdentitiesDir: deps.corpus.commitIdentitiesDir,
    projectRoot: deps.projectRoot,
    embeddings: deps.embeddings,
    eventWriter: deps.eventWriter,
    clock: deps.clock,
  };
}

function notesRelPath(id: string): string {
  return `notes/${id}${NOTE_EXTENSION}`;
}

function shortId(id: string): string {
  return id.slice(0, 8);
}
