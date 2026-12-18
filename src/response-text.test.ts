import { describe, expect, test } from "bun:test";
import {
  containsControlOrInvisibleCharacter,
  containsControlOrInvisibleCharacterBesidesLineFeed,
  neutralizeForResponse,
  singleLineProblem,
} from "./response-text";

// Every character under test is built from its code point, so no raw invisible character lands in
// this file.
const character = (codePoint: number): string => String.fromCodePoint(codePoint);

const LINE_FEED = character(0x000a);
const TAB = character(0x0009);
const LINE_SEPARATOR = character(0x2028);
const NEXT_LINE = character(0x0085);
const RIGHT_TO_LEFT_OVERRIDE = character(0x202e);
const TAG_LATIN_CAPITAL_A = character(0xe0041);

const BLANK_PROBLEM = "reason must not be blank";
const CHARACTER_PROBLEM = "reason must be a single line free of control and invisible characters";

// The edges of every range of the set: a class that lost or shortened a range misses one of them.
const RANGE_EDGES = [
  0x0000, 0x0009, 0x000a, 0x001f, 0x007f, 0x009f, 0x00ad, 0x061c, 0x180e, 0x200b, 0x200f, 0x2028,
  0x202e, 0x2060, 0x2064, 0x2066, 0x2069, 0xfeff, 0xfff9, 0xfffb, 0xe0000, 0xe007f,
];

// Neighbours just outside the ranges, and ordinary text the tags and reasons really carry.
const CLEAN_TEXTS = [
  "Tickets::FindSimilarGroup",
  "ticket_groups.terminal_at",
  "мягкое удаление участников",
  `a${character(0x00a0)}b`,
  `a${character(0x202f)}b`,
  `a${character(0x2010)}b`,
  `a${character(0x205f)}b`,
];

const PROBE_REASON = `first${LINE_SEPARATOR}second${NEXT_LINE}third${RIGHT_TO_LEFT_OVERRIDE}evil`;

describe("singleLineProblem", () => {
  test("an empty or whitespace-only text is refused as blank", () => {
    expect(singleLineProblem("reason", "")).toBe(BLANK_PROBLEM);
    expect(singleLineProblem("reason", "   ")).toBe(BLANK_PROBLEM);
  });

  test("a character from either edge of every range is refused", () => {
    for (const codePoint of RANGE_EDGES) {
      expect(singleLineProblem("reason", `a${character(codePoint)}b`)).toBe(CHARACTER_PROBLEM);
    }
  });

  test("a separator at the very start or end is refused for the character, not as blank", () => {
    expect(singleLineProblem("reason", `${LINE_SEPARATOR}a`)).toBe(CHARACTER_PROBLEM);
    expect(singleLineProblem("reason", `a${LINE_SEPARATOR}`)).toBe(CHARACTER_PROBLEM);
  });

  test("characters outside the set pass", () => {
    for (const text of CLEAN_TEXTS) {
      expect(singleLineProblem("reason", text)).toBeNull();
    }
  });

  test("the refusal names the subject it was given", () => {
    expect(singleLineProblem("tag", `alpha${LINE_SEPARATOR}beta`)).toBe(
      "tag must be a single line free of control and invisible characters",
    );
  });
});

describe("neutralizeForResponse", () => {
  test("every character of the set becomes a visible label in place", () => {
    expect(neutralizeForResponse(PROBE_REASON)).toBe("first[U+2028]second[U+0085]third[U+202E]evil");
    expect(neutralizeForResponse(`x${TAB}y`)).toBe("x[U+0009]y");
  });

  test("a character beyond the basic plane takes one label for its code point", () => {
    expect(neutralizeForResponse(`tag${TAG_LATIN_CAPITAL_A}`)).toBe("tag[U+E0041]");
  });

  test("a clean text comes back unchanged", () => {
    for (const text of CLEAN_TEXTS) {
      expect(neutralizeForResponse(text)).toBe(text);
    }
  });

  test("a neutralized text no longer carries a character of the set", () => {
    const allEdges = RANGE_EDGES.map(character).join("");

    expect(containsControlOrInvisibleCharacter(neutralizeForResponse(allEdges))).toBe(false);
  });
});

describe("repeated calls", () => {
  test("the check and the neutralization answer the same on the same text twice", () => {
    expect(singleLineProblem("reason", PROBE_REASON)).toBe(singleLineProblem("reason", PROBE_REASON));
    expect(neutralizeForResponse(PROBE_REASON)).toBe(neutralizeForResponse(PROBE_REASON));
    expect(containsControlOrInvisibleCharacter(PROBE_REASON)).toBe(true);
    expect(containsControlOrInvisibleCharacter(PROBE_REASON)).toBe(true);
  });
});

describe("containsControlOrInvisibleCharacterBesidesLineFeed", () => {
  test("a line feed passes and every other character of the set is caught", () => {
    expect(containsControlOrInvisibleCharacterBesidesLineFeed(`first line${LINE_FEED}second line`)).toBe(false);
    for (const codePoint of RANGE_EDGES.filter((edge) => edge !== 0x000a)) {
      expect(containsControlOrInvisibleCharacterBesidesLineFeed(`a${character(codePoint)}b`)).toBe(true);
    }
  });
});
