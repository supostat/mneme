import { test, expect, describe, afterEach, mock } from "bun:test";
import * as fs from "node:fs";
import { mkdtempSync, appendFileSync, writeFileSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventWriter, readEvents } from "./events";
import { SCHEMA_VERSION } from "./event-schema";

function tempEventsDir(): string {
  return mkdtempSync(join(tmpdir(), "mneme-events-"));
}

interface AppendFileSyncCall {
  path: string;
  data: string;
}

// mock.module outlives this file — mock.restore does not undo it and every later file of the same
// bun test process sees it — so the substitute changes nothing: it always passes the call through to
// the real appendFileSync and only counts calls while a case records them.
const realFs = { ...fs };
let recordedAppends: AppendFileSyncCall[] | null = null;
mock.module("node:fs", () => ({
  ...realFs,
  appendFileSync: (...args: Parameters<typeof fs.appendFileSync>) => {
    if (recordedAppends !== null) recordedAppends.push({ path: String(args[0]), data: String(args[1]) });
    realFs.appendFileSync(...args);
  },
}));

function appendFileSyncCallsDuring(action: () => void): AppendFileSyncCall[] {
  const calls: AppendFileSyncCall[] = [];
  recordedAppends = calls;
  try {
    action();
  } finally {
    recordedAppends = null;
  }
  return calls;
}

// Every read advances the clock by 1 ms, so two reads can never share a ts.
function advancingClock(start: string): () => Date {
  let elapsedMs = 0;
  return () => new Date(Date.parse(start) + elapsedMs++);
}

const writerOptions = {
  sessionId: "session-abc",
  mnemeVersion: "0.1.0",
  clock: () => new Date("2026-03-15T12:00:00.000Z"),
};

describe("EventWriter and readEvents", () => {
  test("stamps and reads back the injected envelope", () => {
    const eventsDir = tempEventsDir();
    const writer = new EventWriter(eventsDir, writerOptions);

    writer.append({ type: "note_written", note_id: "01ARZ3NDEKTSV4RRFFQ69G5FAV" });

    const events = readEvents(eventsDir);
    expect(events.length).toBe(1);
    const event = events[0]!;
    expect(event.session_id).toBe("session-abc");
    expect(event.ts).toBe("2026-03-15T12:00:00.000Z");
    expect(event.mneme_version).toBe("0.1.0");
    expect(event.schema_version).toBe(SCHEMA_VERSION);
    expect(event.type).toBe("note_written");
    expect(event.note_id).toBe("01ARZ3NDEKTSV4RRFFQ69G5FAV");
  });

  test("the injected envelope overrides all four spoofed payload fields", () => {
    const eventsDir = tempEventsDir();
    const writer = new EventWriter(eventsDir, writerOptions);

    writer.append({
      type: "note_written",
      session_id: "spoofed-session",
      ts: "1999-01-01T00:00:00.000Z",
      mneme_version: "9.9.9",
      schema_version: 42,
    });

    const event = readEvents(eventsDir)[0]!;
    expect(event.session_id).toBe("session-abc");
    expect(event.ts).toBe("2026-03-15T12:00:00.000Z");
    expect(event.mneme_version).toBe("0.1.0");
    expect(event.schema_version).toBe(SCHEMA_VERSION);
  });
});

describe("EventWriter one record of several events", () => {
  test("every event of one call shares one ts, and the next call gets a later one", () => {
    const eventsDir = tempEventsDir();
    const writer = new EventWriter(eventsDir, { ...writerOptions, clock: advancingClock("2026-03-15T12:00:00.000Z") });

    writer.append({ type: "note_written", marker: "a" }, { type: "note_written", marker: "b" });
    writer.append({ type: "note_written", marker: "c" });

    expect(readEvents(eventsDir).map((event) => [event.marker, event.ts])).toEqual([
      ["a", "2026-03-15T12:00:00.000Z"],
      ["b", "2026-03-15T12:00:00.000Z"],
      ["c", "2026-03-15T12:00:00.001Z"],
    ]);
  });

  test("one call lands in one monthly file while the clock crosses into the next month", () => {
    const eventsDir = tempEventsDir();
    const writer = new EventWriter(eventsDir, { ...writerOptions, clock: advancingClock("2026-11-30T23:59:59.999Z") });

    writer.append({ type: "note_written", marker: "a" }, { type: "note_written", marker: "b" });

    expect(readdirSync(eventsDir)).toEqual(["2026-11.jsonl"]);
    expect(readEvents(eventsDir).map((event) => event.marker)).toEqual(["a", "b"]);
  });

  test("the lines follow the order of the arguments", () => {
    const eventsDir = tempEventsDir();
    const writer = new EventWriter(eventsDir, writerOptions);

    writer.append(
      { type: "workflow_step_applied", marker: "step" },
      { type: "workflow_run_finished", marker: "finish" },
    );

    const lines = readFileSync(join(eventsDir, "2026-03.jsonl"), "utf8").split("\n");
    expect(lines.slice(0, 2).map((line) => JSON.parse(line).marker)).toEqual(["step", "finish"]);
    expect(lines[2]).toBe("");
  });

  test("every line carries the writer's envelope over spoofed payload fields", () => {
    const eventsDir = tempEventsDir();
    const writer = new EventWriter(eventsDir, writerOptions);
    const spoofed = { session_id: "spoofed-session", ts: "1999-01-01T00:00:00.000Z", mneme_version: "9.9.9", schema_version: 42 };

    writer.append({ type: "note_written", ...spoofed }, { type: "note_written", ...spoofed });

    for (const event of readEvents(eventsDir)) {
      expect(event.session_id).toBe("session-abc");
      expect(event.ts).toBe("2026-03-15T12:00:00.000Z");
      expect(event.mneme_version).toBe("0.1.0");
      expect(event.schema_version).toBe(SCHEMA_VERSION);
    }
  });

  test("a record with an event that cannot be serialized writes nothing", () => {
    const eventsDir = tempEventsDir();
    const writer = new EventWriter(eventsDir, writerOptions);

    expect(() => writer.append({ type: "note_written", marker: "a" }, { type: "note_written", count: 1n })).toThrow();

    expect(readdirSync(eventsDir)).toEqual([]);
  });

  test("one call is one appendFileSync carrying every line of the record", () => {
    const eventsDir = tempEventsDir();
    const writer = new EventWriter(eventsDir, writerOptions);

    const calls = appendFileSyncCallsDuring(() =>
      writer.append({ type: "note_written", marker: "a" }, { type: "note_written", marker: "b" }),
    );

    expect(calls.length).toBe(1);
    expect(calls[0]!.path).toBe(join(eventsDir, "2026-03.jsonl"));
    const lines = calls[0]!.data.split("\n");
    expect(lines.slice(0, 2).map((line) => JSON.parse(line).marker)).toEqual(["a", "b"]);
    expect(lines[2]).toBe("");
  });

  test("a single event is one appendFileSync too", () => {
    const writer = new EventWriter(tempEventsDir(), writerOptions);

    const calls = appendFileSyncCallsDuring(() => writer.append({ type: "note_written" }));

    expect(calls.length).toBe(1);
  });

  test("a call without events does not compile", () => {
    const writer = new EventWriter(tempEventsDir(), writerOptions);
    // @ts-expect-error a record holds at least one event
    const appendNothing = () => writer.append();
    expect(appendNothing).toBeInstanceOf(Function);
  });
});

describe("EventWriter monthly rotation", () => {
  const savedTimeZone = process.env.TZ;
  afterEach(() => {
    if (savedTimeZone === undefined) delete process.env.TZ;
    else process.env.TZ = savedTimeZone;
  });

  test("rotation uses UTC month, not local month", () => {
    process.env.TZ = "America/New_York";
    const eventsDir = tempEventsDir();
    const writer = new EventWriter(eventsDir, {
      sessionId: "s",
      mnemeVersion: "0.1.0",
      clock: () => new Date("2026-02-01T02:00:00.000Z"),
    });

    writer.append({ type: "note_written" });

    expect(readdirSync(eventsDir)).toContain("2026-02.jsonl");
  });

  test("events are read in chronological file order across months", () => {
    const eventsDir = tempEventsDir();
    new EventWriter(eventsDir, {
      sessionId: "s",
      mnemeVersion: "0.1.0",
      clock: () => new Date("2026-02-15T12:00:00.000Z"),
    }).append({ type: "note_written", marker: "february" });
    new EventWriter(eventsDir, {
      sessionId: "s",
      mnemeVersion: "0.1.0",
      clock: () => new Date("2026-01-15T12:00:00.000Z"),
    }).append({ type: "note_written", marker: "january" });

    const events = readEvents(eventsDir);
    expect(events.map((event) => event.marker)).toEqual(["january", "february"]);
  });
});

describe("readEvents tolerance and forward compatibility", () => {
  test("skips a torn line in the middle of a file", () => {
    const eventsDir = tempEventsDir();
    const writer = new EventWriter(eventsDir, writerOptions);
    writer.append({ type: "note_written", marker: "first" });
    appendFileSync(join(eventsDir, "2026-03.jsonl"), "{ this line is torn garbage\n");
    writer.append({ type: "note_written", marker: "second" });

    const events = readEvents(eventsDir);
    expect(events.length).toBe(2);
    expect(events.map((event) => event.marker)).toEqual(["first", "second"]);
  });

  test("coerces a non-string type to empty string, preserving schema_version", () => {
    const eventsDir = tempEventsDir();
    appendFileSync(
      join(eventsDir, "2020-02.jsonl"),
      JSON.stringify({ type: 123, schema_version: 5 }) + "\n",
    );

    const event = readEvents(eventsDir)[0]!;
    expect(event.type).toBe("");
    expect(event.schema_version).toBe(5);
  });

  test("skips a valid-JSON primitive line between two valid events", () => {
    const eventsDir = tempEventsDir();
    const writer = new EventWriter(eventsDir, writerOptions);
    writer.append({ type: "note_written", marker: "before" });
    appendFileSync(join(eventsDir, "2026-03.jsonl"), "42\n");
    writer.append({ type: "note_written", marker: "after" });

    const events = readEvents(eventsDir);
    expect(events.length).toBe(2);
    expect(events.map((event) => event.marker)).toEqual(["before", "after"]);
  });

  test("normalizes a pre-stamp line to schema_version 0 with null envelope", () => {
    const eventsDir = tempEventsDir();
    appendFileSync(
      join(eventsDir, "2020-01.jsonl"),
      JSON.stringify({ type: "legacy_event", payload: 123 }) + "\n",
    );

    const event = readEvents(eventsDir)[0]!;
    expect(event.schema_version).toBe(0);
    expect(event.mneme_version).toBeNull();
    expect(event.session_id).toBeNull();
    expect(event.ts).toBeNull();
    expect(event.type).toBe("legacy_event");
  });

  test("reads pre-stamp schema-v1 legacy write-path lines as schema_version 0 without throwing", () => {
    const eventsDir = tempEventsDir();
    const legacyLines = [
      { type: "note_staged", note_id: "n1", note_type: "pattern" },
      { type: "note_accepted", note_id: "n1", commit: "abc1234" },
      { type: "note_deduped", note_id: "n2", existing_id: "n1", similarity: 0.99 },
    ];
    for (const line of legacyLines) {
      appendFileSync(join(eventsDir, "2020-03.jsonl"), JSON.stringify(line) + "\n");
    }

    const events = readEvents(eventsDir);

    expect(events.map((event) => event.type)).toEqual(["note_staged", "note_accepted", "note_deduped"]);
    for (const event of events) {
      expect(event.schema_version).toBe(0);
      expect(event.session_id).toBeNull();
      expect(event.ts).toBeNull();
      expect(event.mneme_version).toBeNull();
    }
  });
});

describe("readEvents file selection", () => {
  test("ignores non-.jsonl files alongside a real event log", () => {
    const eventsDir = tempEventsDir();
    const writer = new EventWriter(eventsDir, writerOptions);
    writer.append({ type: "note_written", marker: "real" });
    writeFileSync(join(eventsDir, "foo.txt"), "not an event line\n");
    writeFileSync(join(eventsDir, "index.db"), "binary sidecar\n");

    const events = readEvents(eventsDir);
    expect(events.length).toBe(1);
    expect(events[0]!.marker).toBe("real");
  });

  test("returns an empty array for an empty events directory", () => {
    const eventsDir = tempEventsDir();
    expect(readEvents(eventsDir)).toEqual([]);
  });
});
