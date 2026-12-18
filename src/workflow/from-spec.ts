import { tokenizeCommand } from "./gate-runner";
import {
  DEFAULT_AGENT_ROLE,
  PhaseGenerationError,
  buildPhaseDescription,
  parsePhaseHeading,
  validateGeneratedGraph,
} from "./phase-generation";
import type { PhaseHeading } from "./phase-generation";
import { BULLET_PREFIX, COMMAND_FENCE, fenceTimeoutSeconds, isFenceOpening } from "./phase-document";
import type { DoneWhenCriterion, ExecutableCriterion, PhaseDocument } from "./phase-document";

const GAMEPLAN_HEADING = "# Gameplan";
const KNOWLEDGE_HEADING = "# Knowledge";
const LEVEL_ONE_HEADING_PREFIX = "# ";
const DONE_WHEN_PREFIX = "**Done when:**";
const EXECUTABLE_DONE_WHEN_MARKER = "**Done when (EXECUTABLE):**";
const AGENT_JUDGED_DONE_WHEN_MARKER = "**Done when (AGENT-JUDGED):**";
const TASK_BULLET_REGEX = /^- \[[ xX]\]\s+(.+)$/;
const PHASE_HEADING_SHAPE_REGEX = /^#{1,3} Phase \d+:/;
const COMMENT_OPENING = "<!--";
const COMMENT_CLOSING = "-->";
const UNCOVERED_LINE_CLIP = 80;

export const PHASE_HEADING_OUTSIDE_GAMEPLAN = "the spec carries a phase heading outside its # Gameplan section";
export const PHASE_HEADING_PLACEMENT =
  "A phase heading is a ## or ### line inside # Gameplan: a # line ends the section, and no phase after it is read.";

// A continuation line belongs to the bullet above it: indented at least the marker's width and
// non-blank. A blank line, a heading, a marker, or an unindented bullet ends the item — the
// markdown list semantics the truncation bug ignored.
function isContinuationLine(line: string): boolean {
  return /^\s/.test(line) && line.trim() !== "";
}

function isCommentOpening(line: string): boolean {
  return line.trim().startsWith(COMMENT_OPENING);
}

function skipCommentBlock(lines: string[], openingIndex: number): number {
  for (let index = openingIndex; index < lines.length; index += 1) {
    if (lineAt(lines, index).includes(COMMENT_CLOSING)) {
      return index + 1;
    }
  }
  throw new PhaseGenerationError("an HTML comment opened in the spec is never closed");
}

function clipLine(line: string): string {
  const trimmed = line.trim();
  return trimmed.length > UNCOVERED_LINE_CLIP ? `${trimmed.slice(0, UNCOVERED_LINE_CLIP - 3)}...` : trimmed;
}

interface SpecPhase {
  heading: PhaseHeading;
  tasks: string[];
  acceptanceProse: string;
  criteria: DoneWhenCriterion[];
}

export function phaseDocumentsFromSpec(specText: string): PhaseDocument[] {
  const specPhases = parseSpecPhases(extractGameplanSection(specText));
  if (specPhases.length === 0) {
    throw new PhaseGenerationError("the # Gameplan section contains no phase headings");
  }
  requireParseableKnowledge(specText);
  const documents: PhaseDocument[] = [];
  let previousId: string | null = null;
  for (const specPhase of specPhases) {
    const document = documentFromSpecPhase(specPhase, previousId);
    documents.push(document);
    previousId = document.id;
  }
  validateGeneratedGraph(documents);
  return documents;
}

function extractGameplanSection(specText: string): string {
  const lines = specText.split("\n");
  const startIndex = lines.indexOf(GAMEPLAN_HEADING);
  if (startIndex === -1) {
    throw new PhaseGenerationError("the spec is missing a # Gameplan section");
  }
  const endIndex = gameplanEndIndex(lines, startIndex);
  requireNoPhaseHeadingAfterGameplan(lines.slice(endIndex));
  return lines.slice(startIndex + 1, endIndex).join("\n");
}

function gameplanEndIndex(lines: string[], startIndex: number): number {
  for (let index = startIndex + 1; index < lines.length; index += 1) {
    if (lineAt(lines, index).startsWith(LEVEL_ONE_HEADING_PREFIX)) {
      return index;
    }
  }
  return lines.length;
}

// A # line ends the Gameplan section, so a phase written as "# Phase N:" — or one under a later
// # section — would vanish with every phase after it. A phase heading past the section's end
// therefore refuses the migration instead of being dropped.
function requireNoPhaseHeadingAfterGameplan(linesAfterGameplan: string[]): void {
  const strayHeading = linesAfterGameplan.find((line) => PHASE_HEADING_SHAPE_REGEX.test(line));
  if (strayHeading !== undefined) {
    throw new PhaseGenerationError(
      `${PHASE_HEADING_OUTSIDE_GAMEPLAN}: "${clipLine(strayHeading)}". ${PHASE_HEADING_PLACEMENT}`,
    );
  }
}

// The spec's Knowledge has one home, its archive specs/<slug>.md: a run started by slug reads it
// there and no phase document carries a copy. Migration still parses it, so a Knowledge no rule
// covers refuses the migration before any write rather than the first start by slug.
function requireParseableKnowledge(specText: string): void {
  knowledgeOfSpec(specText);
}

// Total over its section past the preamble: after the first bullet, every non-blank line must be a
// bullet, a continuation of the bullet above, or an HTML comment — anything else is a silent-loss
// candidate and fails generation. Lines BEFORE the first bullet are the section preamble (the same
// sanctioned skip as the gameplan's). Exported because a run started from a migrated spec carries the
// archive's Knowledge in its start event, extracted by this same rule.
export function knowledgeOfSpec(specText: string): string[] {
  const lines = specText.split("\n");
  const startIndex = lines.indexOf(KNOWLEDGE_HEADING);
  if (startIndex === -1) {
    return [];
  }
  const bullets: string[] = [];
  let index = startIndex + 1;
  while (index < lines.length) {
    const line = lineAt(lines, index);
    if (line.startsWith(LEVEL_ONE_HEADING_PREFIX)) {
      break;
    }
    if (line.startsWith(BULLET_PREFIX)) {
      bullets.push(line.slice(BULLET_PREFIX.length));
      index += 1;
      continue;
    }
    if (isContinuationLine(line) && bullets.length > 0) {
      bullets[bullets.length - 1] += ` ${line.trim()}`;
      index += 1;
      continue;
    }
    if (isCommentOpening(line)) {
      index = skipCommentBlock(lines, index);
      continue;
    }
    if (line.trim() === "" || bullets.length === 0) {
      index += 1;
      continue;
    }
    throw new PhaseGenerationError(
      `the # Knowledge section carries a line no rule covers: "${clipLine(line)}". ` +
        "Reformat it as a top-level bullet or indent it under the bullet it continues.",
    );
  }
  return bullets;
}

function parseSpecPhases(gameplanText: string): SpecPhase[] {
  const lines = gameplanText.split("\n");
  const specPhases: SpecPhase[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lineAt(lines, index);
    const heading = parsePhaseHeading(line);
    if (heading !== null) {
      specPhases.push({ heading, tasks: [], acceptanceProse: "", criteria: [] });
      index += 1;
      continue;
    }
    const current = specPhases[specPhases.length - 1];
    if (current === undefined) {
      index = consumeGameplanPreamble(lines, index);
      continue;
    }
    index = consumePhaseDetail(current, lines, index);
  }
  return specPhases;
}

// The EXPLICIT preamble rule: lines before the FIRST phase heading describe the gameplan, not any
// phase, and are skipped by name (real fixtures open with a prose line under # Gameplan). Inside a
// phase the guard is strict — the preamble is the one sanctioned drop, pinned by test.
function consumeGameplanPreamble(lines: string[], index: number): number {
  const line = lineAt(lines, index);
  if (isCommentOpening(line)) {
    return skipCommentBlock(lines, index);
  }
  return index + 1;
}

// Total over the phase body: every line is consumed by a NAMED rule, and a line no rule covers
// fails generation instead of vanishing. The truncation bug was exactly the silent fallthrough
// this structure retires — a continuation line looked like noise and was skipped, leaving a task
// that read like a task but lied.
function consumePhaseDetail(specPhase: SpecPhase, lines: string[], index: number): number {
  const line = lineAt(lines, index);
  const taskMatch = TASK_BULLET_REGEX.exec(line);
  if (taskMatch !== null) {
    const taskText = taskMatch[1];
    if (taskText === undefined) {
      throw new PhaseGenerationError(`task bullet matched without its capture group: ${line}`);
    }
    specPhase.tasks.push(taskText);
    return collectTaskContinuations(specPhase, lines, index + 1);
  }
  if (line === EXECUTABLE_DONE_WHEN_MARKER) {
    return parseCriteriaBlock(specPhase.heading.id, lines, index + 1, specPhase.criteria);
  }
  if (line.startsWith(AGENT_JUDGED_DONE_WHEN_MARKER)) {
    specPhase.criteria.push(parseAgentJudgedCriterion(line));
    return index + 1;
  }
  if (isFenceOpening(line)) {
    throw new PhaseGenerationError(
      "a fenced done-when command must sit directly inside an executable done-when block, with no blank line separating adjacent criteria",
    );
  }
  if (line.startsWith(DONE_WHEN_PREFIX)) {
    specPhase.acceptanceProse = line.slice(DONE_WHEN_PREFIX.length).trim();
    return index + 1;
  }
  if (isCommentOpening(line)) {
    return skipCommentBlock(lines, index);
  }
  if (line.trim() === "") {
    return index + 1;
  }
  if (isContinuationLine(line)) {
    throw new PhaseGenerationError(
      `phase "${specPhase.heading.id}" carries an indented line with no bullet to continue: ` +
        `"${clipLine(line)}". A blank line ended the item above it; ` +
        "remove the blank line or reformat the text as a top-level bullet.",
    );
  }
  throw new PhaseGenerationError(
    `phase "${specPhase.heading.id}" carries a line no rule covers: "${clipLine(line)}". ` +
      "Every content line must be a task bullet, an indented continuation of one, a done-when " +
      "block, or an HTML comment; reformat it as a top-level bullet or indent it under the " +
      "bullet it continues.",
  );
}

// Collected with a single space (the phase-document grammar renders one line per task), nested
// sub-bullets included: an indented "- sub" line is a continuation by the marker-width rule, so
// the once-dropped nested lists now land inside their parent item instead of vanishing.
function collectTaskContinuations(specPhase: SpecPhase, lines: string[], index: number): number {
  while (index < lines.length && isContinuationLine(lineAt(lines, index))) {
    specPhase.tasks[specPhase.tasks.length - 1] += ` ${lineAt(lines, index).trim()}`;
    index += 1;
  }
  return index;
}

// An agent-judged criterion is a single marker line whose prose IS the criterion: there is no
// command to fence, so the fence-first block grammar of executable criteria does not apply.
function parseAgentJudgedCriterion(line: string): DoneWhenCriterion {
  const prose = line.slice(AGENT_JUDGED_DONE_WHEN_MARKER.length).trim();
  if (prose === "") {
    throw new PhaseGenerationError(
      "an agent-judged done-when must carry its prose on the marker line",
    );
  }
  return { kind: "agent-judged", description: prose };
}

function parseCriteriaBlock(
  phaseId: string,
  lines: string[],
  startIndex: number,
  criteria: DoneWhenCriterion[],
): number {
  const countBeforeBlock = criteria.length;
  let index = startIndex;
  while (index < lines.length && isFenceOpening(lineAt(lines, index))) {
    index = parseFenceFirstCriterion(phaseId, lines, index, criteria);
  }
  if (criteria.length === countBeforeBlock) {
    throw new PhaseGenerationError(
      "an executable done-when block must contain at least one fenced criterion",
    );
  }
  return index;
}

function parseFenceFirstCriterion(
  phaseId: string,
  lines: string[],
  fenceIndex: number,
  criteria: DoneWhenCriterion[],
): number {
  const fencedCommand = readFencedSpecCommand(phaseId, lines, fenceIndex);
  const trailingProse = readTrailingProse(lines, fencedCommand.nextIndex);
  criteria.push({
    kind: "executable",
    description: trailingProse.description,
    command: fencedCommand.command,
    timeoutSeconds: fencedCommand.timeoutSeconds,
  });
  return trailingProse.nextIndex;
}

interface FencedSpecCommand {
  command: string;
  timeoutSeconds: number | null;
  nextIndex: number;
}

function readFencedSpecCommand(phaseId: string, lines: string[], openingIndex: number): FencedSpecCommand {
  let closingIndex = openingIndex + 1;
  while (closingIndex < lines.length && lineAt(lines, closingIndex) !== COMMAND_FENCE) {
    closingIndex += 1;
  }
  if (closingIndex >= lines.length) {
    throw new PhaseGenerationError("unclosed fenced command block in an executable done-when");
  }
  if (closingIndex !== openingIndex + 2) {
    throw new PhaseGenerationError(
      "a fenced executable done-when command must contain exactly one line",
    );
  }
  return {
    command: lineAt(lines, openingIndex + 1),
    timeoutSeconds: specFenceTimeout(phaseId, lineAt(lines, openingIndex)),
    nextIndex: closingIndex + 1,
  };
}

function specFenceTimeout(phaseId: string, openingLine: string): number | null {
  try {
    return fenceTimeoutSeconds(openingLine);
  } catch (error) {
    const problem = error instanceof Error ? error.message : String(error);
    throw new PhaseGenerationError(`phase "${phaseId}" done-when ${problem}`);
  }
}

interface TrailingProse {
  description: string;
  nextIndex: number;
}

function readTrailingProse(lines: string[], startIndex: number): TrailingProse {
  const proseLines: string[] = [];
  let index = startIndex;
  while (index < lines.length) {
    const line = lineAt(lines, index);
    if (line.trim() === "" || opensPhaseElement(line)) {
      break;
    }
    proseLines.push(line.trim());
    index += 1;
  }
  if (proseLines.length === 0) {
    throw new PhaseGenerationError(
      "a fenced executable done-when criterion must be followed by a prose description",
    );
  }
  return { description: proseLines.join(" "), nextIndex: index };
}

// A criterion's description ends at the line that opens the next element of the phase, as a task
// ends at the next bullet; consumePhaseDetail then reads that line by its own rule. Gluing it into
// the description instead lost a task outright and left the executable marker inside the text.
// A marker line is matched by its prefix, so a malformed one still leaves the description and is
// refused by name there rather than swallowed here.
function opensPhaseElement(line: string): boolean {
  return (
    parsePhaseHeading(line) !== null ||
    isFenceOpening(line) ||
    line.startsWith(EXECUTABLE_DONE_WHEN_MARKER) ||
    line.startsWith(AGENT_JUDGED_DONE_WHEN_MARKER) ||
    line.startsWith(DONE_WHEN_PREFIX) ||
    TASK_BULLET_REGEX.test(line) ||
    isCommentOpening(line)
  );
}

function documentFromSpecPhase(specPhase: SpecPhase, previousId: string | null): PhaseDocument {
  if (specPhase.tasks.length === 0) {
    throw new PhaseGenerationError(`phase "${specPhase.heading.id}" has no task bullets`);
  }
  requireExecutableCriterion(specPhase);
  for (const criterion of specPhase.criteria) {
    if (criterion.kind === "executable") {
      requireSpawnableCommand(specPhase.heading.id, criterion);
    }
  }
  return {
    id: specPhase.heading.id,
    deps: previousId === null ? [] : [previousId],
    agentRole: DEFAULT_AGENT_ROLE,
    description: buildPhaseDescription(specPhase.heading.title, specPhase.acceptanceProse),
    tasks: specPhase.tasks,
    doneWhen: [...specPhase.criteria],
    knowledge: [],
  };
}

// Policy A holds with agent-judged criteria in the mix: every phase still needs at least one
// EXECUTABLE criterion — verdicts complement the green suite, they never replace it.
function requireExecutableCriterion(specPhase: SpecPhase): void {
  if (!specPhase.criteria.some((criterion) => criterion.kind === "executable")) {
    throw new PhaseGenerationError(
      `phase "${specPhase.heading.id}" has no executable done-when criterion`,
    );
  }
}

// The gate-runner spawns a done-when command as ONE argv process, never a shell: quotes throw at
// tokenize time, and shell operators survive tokenization as literal arguments only to burn a run
// attempt at gate time — the command is frozen into the run's event log, so a retry is doomed by
// construction. Generation is the last moment the author can still fix the spec, which is why a
// command carrying a shell construction fails HERE, named, with the cure.
const SHELL_CONSTRUCTIONS: ReadonlyArray<{ marker: string; name: string }> = [
  { marker: "$(", name: "command substitution $()" },
  { marker: '"', name: "double quotes" },
  { marker: "'", name: "single quotes" },
  { marker: "&&", name: "the && chain" },
  { marker: "||", name: "the || chain" },
  { marker: "|", name: "the | pipe" },
  { marker: ";", name: "the ; separator" },
];

function requireSpawnableCommand(phaseId: string, criterion: ExecutableCriterion): void {
  const construction = SHELL_CONSTRUCTIONS.find((candidate) =>
    criterion.command.includes(candidate.marker),
  );
  if (construction !== undefined) {
    throw new PhaseGenerationError(
      `phase "${phaseId}" done-when command uses ${construction.name}: ${criterion.command}. ` +
        "The gate-runner spawns one argv command without a shell, so the construction can never run. " +
        'If the criterion needs a shell, wrap it in a package.json script and call it as "bun run <name>".',
    );
  }
  try {
    tokenizeCommand(criterion.command);
  } catch (error) {
    const problem = error instanceof Error ? error.message : String(error);
    throw new PhaseGenerationError(`phase "${phaseId}" done-when command is not spawnable: ${problem}`);
  }
}

function lineAt(lines: string[], index: number): string {
  const line = lines[index];
  if (line === undefined) {
    throw new PhaseGenerationError(`spec line index ${index} is out of bounds`);
  }
  return line;
}
