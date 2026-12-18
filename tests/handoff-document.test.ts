import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { exampleBlocks, firstExampleBlock, sectionLines } from "./handoff-document";

// The one parser of docs/HANDOFF-*.md sections and their example blocks. Every guard reads its
// document through it, so a guard that grew its own copy would bring back the bug the module ends:
// a section cut short at a "## " line that belongs to an example.

const TESTS_DIR = import.meta.dir;
const MODULE_SPEC_FILE = "handoff-document.test.ts";
const GUARD_FILE = /^handoff-.+\.test\.ts$/;
const LOCAL_PARSER_DEFINITION = /function\s+\w*(?:[sS]ectionLines|[eE]xampleBlocks?)\s*\(/;
const MARKER = "<!-- HANDOFF-SAMPLE-SHAPE -->";
const THREE = "```";
const FOUR = "````";

function guardsWithLocalParser(): string[] {
  return readdirSync(TESTS_DIR)
    .filter((name) => GUARD_FILE.test(name) && name !== MODULE_SPEC_FILE)
    .filter((name) => LOCAL_PARSER_DEFINITION.test(readFileSync(join(TESTS_DIR, name), "utf8")));
}

describe("sectionLines", () => {
  test("the section starts after the line carrying the marker", () => {
    const document = ["# Title", `## Shape ${MARKER}`, "first", "second"].join("\n");

    expect(sectionLines(document, MARKER)).toEqual(["first", "second"]);
  });

  test("the section ends before the next ## heading outside an example", () => {
    const document = [`## Shape ${MARKER}`, "inside", "## Next", "outside"].join("\n");

    expect(sectionLines(document, MARKER)).toEqual(["inside"]);
  });

  test("a ## line inside a four-backtick example does not end the section", () => {
    const document = [`## Shape ${MARKER}`, FOUR, "## Tasks", "- read the input", FOUR, "after", "## Next"].join("\n");

    expect(sectionLines(document, MARKER)).toEqual([FOUR, "## Tasks", "- read the input", FOUR, "after"]);
  });

  test("with no following heading the section runs to the end of the document", () => {
    const document = ["## Earlier", `## Shape ${MARKER}`, "last", "lines"].join("\n");

    expect(sectionLines(document, MARKER)).toEqual(["last", "lines"]);
  });

  test("a document without the marker is refused by the marker's name", () => {
    expect(() => sectionLines("## Shape\ntext", MARKER)).toThrow(`the handoff document has no ${MARKER} section`);
  });
});

describe("exampleBlocks", () => {
  test("every block comes back in document order as its lines between the fences", () => {
    const lines = ["prose", THREE, "one", THREE, "between", THREE, "two", "lines", THREE];

    expect(exampleBlocks(lines)).toEqual([["one"], ["two", "lines"]]);
  });

  test("a four-backtick block holds three-backtick fences as its content", () => {
    const lines = [FOUR, "**Done when (EXECUTABLE):**", THREE, "bun test src/parse.test.ts", THREE, FOUR];

    expect(exampleBlocks(lines)).toEqual([["**Done when (EXECUTABLE):**", THREE, "bun test src/parse.test.ts", THREE]]);
  });

  test("an opening fence may carry an info string", () => {
    expect(exampleBlocks([`${THREE}text`, "shown", THREE])).toEqual([["shown"]]);
  });

  test("a block that is never closed is refused, not dropped", () => {
    expect(() => exampleBlocks(["prose", FOUR, "open", THREE])).toThrow("the example block opened on line 2 is never closed");
  });
});

describe("firstExampleBlock", () => {
  test("it is the first of several blocks", () => {
    expect(firstExampleBlock([THREE, "first", THREE, THREE, "second", THREE])).toEqual(["first"]);
  });

  test("a section without a block is refused", () => {
    expect(() => firstExampleBlock(["only prose"])).toThrow("the section shows no example block");
  });
});

describe("the guards read their documents through this module", () => {
  test("the scan sees a local parser definition", () => {
    expect(LOCAL_PARSER_DEFINITION.test("function shapeSectionLines(document: string): string[] {")).toBe(true);
    expect(LOCAL_PARSER_DEFINITION.test("function exampleBlock(sectionLines: string[]): string[] {")).toBe(true);
    expect(LOCAL_PARSER_DEFINITION.test("const blocks = exampleBlocks(sectionLines(document, MARKER));")).toBe(false);
  });

  test("no handoff guard defines its own section or example parser", () => {
    expect(guardsWithLocalParser()).toEqual([]);
  });
});
