import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { resolveCorpus } from "../src/corpus";
import { EMBEDDING_DIMENSION, EMBEDDING_MODEL } from "../src/embeddings";
import type { EmbeddingsClient } from "../src/embeddings";
import { eventSchema } from "../src/event-schema";
import { initRepo, runGit } from "../src/git";
import { createServer } from "../src/mcp-server";
import type { DoneWhenCriterion } from "../src/workflow/phase-document";
import { serializePhaseDocument } from "../src/workflow/phase-document";

// The wire test of the run's finish, end to end on the real modules through the MCP surface of a real
// server: three runs on one branch reach complete, escalated and failed. Each one's finish is the line
// right after the step that finished it in the monthly file, with that step's ts — so one append wrote
// both — no other step of the run writes one, every logged event passes the producer schema, and the
// survey and the diary, which read the status off the fold, agree with the event. The clock advances
// 1 ms per read, so two lines share a ts only when one append wrote them. The only stand-in is the
// embedder.

setDefaultTimeout(60_000);

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const MONTHLY_FILE = "2026-11.jsonl";
const GREEN: DoneWhenCriterion[] = [{ kind: "executable", description: "always green", command: "true", timeoutSeconds: null }];
const RED: DoneWhenCriterion[] = [{ kind: "executable", description: "always red", command: "false", timeoutSeconds: null }];
const temporaryDirectories: string[] = [];

afterAll(() => {
  for (const directory of temporaryDirectories) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function tempDir(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

function sequentialIds(): () => string {
  let counter = 0;
  return () => {
    const n = counter++;
    return "01ARZ3NDEKTSV4RRFFQ69G5F" + CROCKFORD[Math.floor(n / 32) % 32]! + CROCKFORD[n % 32]!;
  };
}

function tickingClock(): () => Date {
  let elapsedMs = 0;
  return () => new Date(Date.parse("2026-11-18T10:00:00.000Z") + elapsedMs++);
}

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
  return { model: EMBEDDING_MODEL, embed: async (inputs) => ({ available: true, embeddings: inputs.map(bagVector), retries: 0 }) };
}

function phaseText(id: string, deps: string[], doneWhen: DoneWhenCriterion[]): string {
  return serializePhaseDocument({
    id,
    deps,
    agentRole: "coder",
    description: `Work on ${id}`,
    tasks: ["do the work"],
    doneWhen,
    knowledge: [],
  });
}

async function buildProject(): Promise<string> {
  const projectRoot = tempDir("mneme-run-finished-e2e-proj-");
  await initRepo(projectRoot);
  mkdirSync(join(projectRoot, "src"), { recursive: true });
  writeFileSync(join(projectRoot, "src", "a.ts"), "export const a = 1;\n");
  await runGit(projectRoot, ["add", "."]);
  const committed = await runGit(projectRoot, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "init"]);
  if (committed.exitCode !== 0) throw new Error(committed.stderr);
  return projectRoot;
}

async function connect(projectRoot: string, corpusHome: string): Promise<Client> {
  const server = createServer({ projectRoot, corpusHome, embeddings: bagClient(), idFactory: sequentialIds(), clock: tickingClock() });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

async function callText(client: Client, name: string, args: Record<string, unknown>): Promise<string> {
  const result = await client.callTool({ name, arguments: args });
  expect(result.isError).toBeFalsy();
  return (result.content as Array<{ type: string; text: string }>).map((part) => part.text).join("\n");
}

async function startRun(client: Client, phases: string[], steps: unknown[], maxIterations: number): Promise<string> {
  const text = await callText(client, "workflow_start", { phases, steps, max_iterations: maxIterations });
  const match = /Started workflow run (\S+) on branch/.exec(text);
  if (match === null) throw new Error(`workflow_start did not report a run id:\n${text}`);
  return match[1]!;
}

function submitStep(client: Client, runId: string, phaseId: string, outcome: "success" | "failure"): Promise<string> {
  return callText(client, "workflow_step", {
    run_id: runId,
    step_result: { phase_id: phaseId, step_id: "implement", attempt: 1, outcome },
  });
}

// The log as its one monthly file holds it, line by line: the clock never leaves November, so a second
// file would mean an append split a record across months.
function monthlyLog(eventsDir: string): Array<Record<string, unknown>> {
  expect(readdirSync(eventsDir).filter((name) => name.endsWith(".jsonl"))).toEqual([MONTHLY_FILE]);
  const lines = readFileSync(join(eventsDir, MONTHLY_FILE), "utf8").split("\n").filter((line) => line !== "");
  return lines.map((line) => JSON.parse(line) as Record<string, unknown>);
}

interface Finish {
  ts: string;
}

// The run's one finish sits right after its last step application, in the same record; every event
// of the whole log passes the producer schema.
function expectOneFinishRightAfterItsLastStep(eventsDir: string, runId: string, status: string): Finish {
  const log = monthlyLog(eventsDir);
  for (const event of log) {
    const parsed = eventSchema.safeParse(event);
    if (!parsed.success) throw new Error(`event ${String(event.type)} failed schema: ${JSON.stringify(parsed.error.issues)}`);
  }
  const ofRun = log.flatMap((event, index) => (event.run_id === runId ? [{ event, index }] : []));
  const finishes = ofRun.filter(({ event }) => event.type === "workflow_run_finished");
  expect(finishes).toHaveLength(1);
  const finish = finishes[0]!;
  const step = log[finish.index - 1]!;
  const lastStep = ofRun.filter(({ event }) => event.type === "workflow_step_applied").at(-1)!;
  expect(finish.event).toMatchObject({ type: "workflow_run_finished", run_id: runId, branch: "main", status });
  expect(step).toBe(lastStep.event);
  expect(step.ts).toBe(finish.event.ts);
  return { ts: String(finish.event.ts) };
}

// The survey and the diary read the status off the fold, never off the finish; they must agree with it.
async function expectSurveyAndDiaryAgree(client: Client, runId: string, status: string, finish: Finish): Promise<void> {
  const survey = await callText(client, "workflow_survey", {});
  expect(survey.split("\n")).toContain(`Last terminal run on this branch: ${runId} [${status}].`);
  const diary = (await callText(client, "diary_facts", { run_id: runId })).split("\n");
  expect(diary[1]).toStartWith(`status ${status} · `);
  expect(diary[1]).toContain(` · ended ${finish.ts} · `);
}

describe("a run's finish, end to end", () => {
  test("three runs reach complete, escalated and failed, each with one finish in the record of its last step", async () => {
    const projectRoot = await buildProject();
    const corpusHome = tempDir("mneme-run-finished-e2e-home-");
    const eventsDir = (await resolveCorpus(projectRoot, { corpusHome })).eventsDir;
    const branch = (await runGit(projectRoot, ["branch", "--show-current"])).stdout.trim();
    expect(branch).toBe("main");
    const client = await connect(projectRoot, corpusHome);
    const singleAttempt = [{ id: "implement", max_attempts: 1, on_fail: { action: "escalate" } }];

    // 1. Two phases with green gates: the harvest that closes the last phase finishes the run.
    const completeRun = await startRun(
      client,
      [phaseText("first-phase", [], GREEN), phaseText("second-phase", ["first-phase"], GREEN)],
      singleAttempt,
      20,
    );
    for (const phaseId of ["first-phase", "second-phase"]) {
      expect(await callText(client, "workflow_step", {})).toContain(`phase: ${phaseId}`);
      expect(await submitStep(client, completeRun, phaseId, "success")).toContain(
        `Gate verdict for ${phaseId}/implement (attempt 1): PASS`,
      );
      const closed = await callText(client, "workflow_step", { run_id: completeRun, harvest_artifacts: [], used_notes: [] });
      expect(closed.includes("RUN COMPLETE")).toBe(phaseId === "second-phase");
    }
    const completed = expectOneFinishRightAfterItsLastStep(eventsDir, completeRun, "complete");
    await expectSurveyAndDiaryAgree(client, completeRun, "complete", completed);

    // 2. A red gate on the only attempt of an escalating step finishes the run as escalated.
    const escalatedRun = await startRun(client, [phaseText("red-phase", [], RED)], singleAttempt, 20);
    await callText(client, "workflow_step", {});
    expect(await submitStep(client, escalatedRun, "red-phase", "success")).toContain("RUN ESCALATED at red-phase/implement");
    const escalated = expectOneFinishRightAfterItsLastStep(eventsDir, escalatedRun, "escalated");
    await expectSurveyAndDiaryAgree(client, escalatedRun, "escalated", escalated);

    // 3. A failure that spends the run's only iteration finishes it as failed, an attempt still left.
    const retrying = [{ id: "implement", max_attempts: 2, on_fail: { action: "escalate" } }];
    const failedRun = await startRun(client, [phaseText("short-phase", [], GREEN)], retrying, 1);
    await callText(client, "workflow_step", {});
    expect(await submitStep(client, failedRun, "short-phase", "failure")).toContain("RUN FAILED");
    const failed = expectOneFinishRightAfterItsLastStep(eventsDir, failedRun, "failed");
    await expectSurveyAndDiaryAgree(client, failedRun, "failed", failed);

    // Three runs, three finishes: the earlier runs gained none from the later ones.
    expect(monthlyLog(eventsDir).filter((event) => event.type === "workflow_run_finished").map((event) => event.run_id)).toEqual([
      completeRun,
      escalatedRun,
      failedRun,
    ]);
  });
});
