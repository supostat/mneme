import {
  containsControlOrInvisibleCharacter,
  containsControlOrInvisibleCharacterBesidesLineFeed,
} from "../response-text";

export class PhaseDocumentValidationError extends Error {}

// timeoutSeconds is the author's explicit gate limit from the fence info string; null means the
// gate runner's default applies.
export interface ExecutableCriterion {
  kind: "executable";
  description: string;
  command: string;
  timeoutSeconds: number | null;
}

export const MIN_GATE_TIMEOUT_SECONDS = 1;
export const MAX_GATE_TIMEOUT_SECONDS = 3600;

export interface AgentJudgedCriterion {
  kind: "agent-judged";
  description: string;
}

export type DoneWhenCriterion = ExecutableCriterion | AgentJudgedCriterion;

export const AGENT_JUDGED_MARKER = "agent-judged: true";

export interface PhaseDocument {
  id: string;
  deps: string[];
  agentRole: string;
  description: string;
  tasks: string[];
  doneWhen: DoneWhenCriterion[];
  knowledge: string[];
}

export const PHASE_ID_REGEX = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
export const MAX_PHASE_ID_LENGTH = 64;

export function isPhaseId(value: string): boolean {
  return value.length <= MAX_PHASE_ID_LENGTH && PHASE_ID_REGEX.test(value);
}

export const TASKS_HEADER = "## Tasks";
export const DONE_WHEN_HEADER = "## Done-when";
export const KNOWLEDGE_HEADER = "## Knowledge";
export const SECTION_HEADER_PREFIX = "## ";
export const BULLET_PREFIX = "- ";
export const COMMAND_FENCE = "```";

export interface PhaseDocumentCandidate {
  id: unknown;
  deps: unknown;
  agentRole: unknown;
  description: string;
  tasks: string[];
  doneWhen: DoneWhenCriterion[];
  knowledge?: unknown;
}

export function validatePhaseDocument(candidate: PhaseDocumentCandidate): PhaseDocument {
  const id = validateId(candidate.id);
  return {
    id,
    deps: validateDeps(candidate.deps, id),
    agentRole: validateAgentRole(candidate.agentRole),
    description: validateDescription(candidate.description),
    tasks: validateTasks(candidate.tasks),
    doneWhen: validateDoneWhen(candidate.doneWhen),
    knowledge: validateKnowledge(candidate.knowledge),
  };
}

function validateKnowledge(value: unknown): string[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new PhaseDocumentValidationError("knowledge must be an array of bullet lines");
  }
  return value.map(validateKnowledgeBullet);
}

function validateKnowledgeBullet(value: unknown): string {
  if (typeof value !== "string") {
    throw new PhaseDocumentValidationError("each knowledge bullet must be a string");
  }
  return validateSingleLine(value, "knowledge bullet");
}

function validateId(value: unknown): string {
  if (typeof value !== "string" || !isPhaseId(value)) {
    throw new PhaseDocumentValidationError(
      `id must be a kebab-case slug of at most ${MAX_PHASE_ID_LENGTH} characters: ${String(value)}`,
    );
  }
  return value;
}

function validateDeps(value: unknown, id: string): string[] {
  if (!Array.isArray(value)) {
    throw new PhaseDocumentValidationError("deps must be an array of phase ids");
  }
  const deps = value.map(validateDependencyId);
  if (new Set(deps).size !== deps.length) {
    throw new PhaseDocumentValidationError(`deps must not contain duplicates: ${deps.join(", ")}`);
  }
  if (deps.includes(id)) {
    throw new PhaseDocumentValidationError(`phase "${id}" must not depend on itself`);
  }
  return deps;
}

function validateDependencyId(value: unknown): string {
  if (typeof value !== "string" || !isPhaseId(value)) {
    throw new PhaseDocumentValidationError(`dependency must be a valid phase id: ${String(value)}`);
  }
  return value;
}

function validateAgentRole(value: unknown): string {
  if (typeof value !== "string" || !isPhaseId(value)) {
    throw new PhaseDocumentValidationError(
      `agent-role must be a kebab-case slug of at most ${MAX_PHASE_ID_LENGTH} characters: ${String(value)}`,
    );
  }
  return value;
}

function validateDescription(description: string): string {
  if (description === "") {
    return description;
  }
  if (containsControlOrInvisibleCharacterBesidesLineFeed(description)) {
    throw new PhaseDocumentValidationError(
      "description must not contain control or invisible characters other than newline",
    );
  }
  const descriptionLines = description.split("\n");
  const firstLine = descriptionLines[0];
  const lastLine = descriptionLines[descriptionLines.length - 1];
  if (firstLine === undefined || lastLine === undefined) {
    throw new Error("a non-empty description must split into at least one line");
  }
  if (firstLine.trim() === "" || lastLine.trim() === "") {
    throw new PhaseDocumentValidationError("description must not start or end with a blank line");
  }
  for (const line of descriptionLines) {
    if (line.startsWith(SECTION_HEADER_PREFIX)) {
      throw new PhaseDocumentValidationError(
        `description must not contain a section header line: ${line}`,
      );
    }
  }
  return description;
}

function validateTasks(tasks: string[]): string[] {
  if (tasks.length === 0) {
    throw new PhaseDocumentValidationError(`${TASKS_HEADER} must contain at least one task bullet`);
  }
  return tasks.map((task) => validateSingleLine(task, "task"));
}

function validateDoneWhen(doneWhen: DoneWhenCriterion[]): DoneWhenCriterion[] {
  if (doneWhen.length === 0) {
    throw new PhaseDocumentValidationError(
      `${DONE_WHEN_HEADER} must contain at least one criterion`,
    );
  }
  return doneWhen.map(validateCriterion);
}

function validateCriterion(criterion: DoneWhenCriterion): DoneWhenCriterion {
  if (criterion.kind === "agent-judged") {
    return {
      kind: "agent-judged",
      description: normalizedCriterionDescription(criterion.description),
    };
  }
  if (criterion.kind === "executable") {
    const description = normalizedCriterionDescription(criterion.description);
    const command = validateSingleLine(criterion.command, "done-when command");
    if (command.startsWith(COMMAND_FENCE)) {
      throw new PhaseDocumentValidationError(
        `done-when command must not start with a fence: ${command}`,
      );
    }
    const timeoutSeconds = validateTimeout(criterion.timeoutSeconds);
    return { kind: "executable", description, command, timeoutSeconds };
  }
  throw new PhaseDocumentValidationError(
    `done-when criterion has an unknown kind: ${String((criterion as { kind?: unknown }).kind)}`,
  );
}

function validateTimeout(timeoutSeconds: number | null): number | null {
  if (timeoutSeconds === null) {
    return null;
  }
  if (
    !Number.isInteger(timeoutSeconds) ||
    timeoutSeconds < MIN_GATE_TIMEOUT_SECONDS ||
    timeoutSeconds > MAX_GATE_TIMEOUT_SECONDS
  ) {
    throw new PhaseDocumentValidationError(
      `done-when timeout must be a whole number of seconds from ${MIN_GATE_TIMEOUT_SECONDS} to ` +
        `${MAX_GATE_TIMEOUT_SECONDS}: ${timeoutSeconds}`,
    );
  }
  return timeoutSeconds;
}

// The serializer prefixes every criterion with its own "- " bullet, so a description that ARRIVES
// carrying one (a bulleted prose line in a source spec) would render as "- - ". The leading marker
// is grammar leakage, not content: it is stripped until gone, at this single validation point both
// serialize and parse funnel through, so old doubled files parse clean and new files never double.
function normalizedCriterionDescription(description: string): string {
  let stripped = description;
  while (stripped.startsWith(BULLET_PREFIX)) {
    stripped = stripped.slice(BULLET_PREFIX.length);
  }
  return validateSingleLine(stripped, "criterion description");
}

function validateSingleLine(value: string, label: string): string {
  if (value.trim() === "") {
    throw new PhaseDocumentValidationError(`${label} must be non-empty`);
  }
  if (containsControlOrInvisibleCharacter(value)) {
    throw new PhaseDocumentValidationError(
      `${label} must be a single line without control or invisible characters`,
    );
  }
  return value;
}
