import { describe, expect, test } from "bun:test";
import type { StagedAnchor } from "./anchor-liveness";
import type { SweepReport } from "./anchor-repair";
import type { ReanchorRequest, RetagRequest } from "./curation";
import type { MapSection } from "./map/map-section";
import {
  formatMapAnchors,
  formatMapSection,
  formatNoteShow,
  formatResolve,
  formatRecall,
  formatStagingList,
  formatSweepReport,
} from "./mcp-rendering";
import { NOTE_TYPES } from "./note";
import type { Note, NoteType } from "./note";
import { containsControlOrInvisibleCharacterBesidesLineFeed } from "./response-text";
import type { RecalledNote } from "./recall";
import type { StagingEntry } from "./staging";

// Every anchor below is built from code points: a raw invisible character typed into this file
// would be the very bug under test.
const LINE_SEPARATOR = String.fromCodePoint(0x2028);
const NEXT_LINE = String.fromCodePoint(0x0085);
const RIGHT_TO_LEFT_OVERRIDE = String.fromCodePoint(0x202e);
const ZERO_WIDTH_SPACE = String.fromCodePoint(0x200b);

const DIRTY_ANCHOR = `src/a${LINE_SEPARATOR}b.ts`;
const LABELLED_ANCHOR = "src/a[U+2028]b.ts";
const NOTE_ID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const REQUEST_ID = "01ARZ3NDEKTSV4RRFFQ69G5FB0";
const COMMIT = "1234567890abcdef1234567890abcdef12345678";

function stagedEntry(anchors: StagedAnchor[]): StagingEntry {
  return { id: NOTE_ID, type: "decision", body: "a staged decision", anchors, tags: [], dedup: { kind: "unavailable" } };
}

function linesOf(text: string): string[] {
  return text.split("\n");
}

function expectVisible(text: string): void {
  expect(containsControlOrInvisibleCharacterBesidesLineFeed(text)).toBe(false);
}

describe("staging_list labels every anchor it prints", () => {
  test("the anchors line and each of the three warnings carry the label, clean anchors stay as they were", () => {
    const rendered = formatStagingList(
      [
        stagedEntry([
          { path: "src/clean.ts", liveness: "tracked" },
          { path: DIRTY_ANCHOR, liveness: "missing", everExisted: true },
          { path: `src/c${NEXT_LINE}d.ts`, liveness: "missing", everExisted: false },
          { path: `src/e${RIGHT_TO_LEFT_OVERRIDE}f.ts`, liveness: "known-elsewhere", branches: ["feature"] },
        ]),
      ],
      [],
      [],
    );

    const lines = linesOf(rendered);
    expect(lines).toContain(
      `anchors: src/clean.ts [tracked], ${LABELLED_ANCHOR} [missing], src/c[U+0085]d.ts [missing], ` +
        "src/e[U+202E]f.ts [known-elsewhere]",
    );
    expect(lines).toContain(
      `warning: anchor ${LABELLED_ANCHOR} is not tracked by the project's git, so this note will sink in ` +
        "recall ranking; fix the anchor before accepting it",
    );
    expect(lines).toContain(
      "warning: anchor src/c[U+0085]d.ts was never known to the project's git — likely a concept, not a " +
        "file path; move it to tags or the note will sink in recall ranking",
    );
    expect(lines).toContain(
      "warning: anchor src/e[U+202E]f.ts lives on branch feature, not here; " +
        "the note takes a moderate ranking penalty until the merge",
    );
    expectVisible(rendered);
  });

  test("a clean staged note renders its anchors line byte for byte as before", () => {
    const rendered = formatStagingList([stagedEntry([{ path: "src/a.ts", liveness: "tracked" }])], [], []);

    expect(linesOf(rendered)).toContain("anchors: src/a.ts [tracked]");
  });

  test("re-anchor and retag request lines carry the label", () => {
    const reanchor: ReanchorRequest = {
      requestId: REQUEST_ID,
      targetId: NOTE_ID,
      oldAnchor: `src/a${RIGHT_TO_LEFT_OVERRIDE}b.ts`,
      newAnchor: `src/new${LINE_SEPARATOR}.ts`,
      score: 97,
      source: "sweep",
    };
    const retag: RetagRequest = { requestId: REQUEST_ID, targetId: NOTE_ID, anchor: `Multi${ZERO_WIDTH_SPACE}Select` };

    const rendered = formatStagingList([], [], [reanchor], [retag]);

    const lines = linesOf(rendered);
    expect(lines).toContain("anchor: src/a[U+202E]b.ts -> src/new[U+2028].ts (rename score 97%)");
    expect(lines).toContain(
      "anchor -> tags: Multi[U+200B]Select (a concept, not a path — accept moves it out of anchors into tags)",
    );
    expectVisible(rendered);
  });
});

function recalledNote(tags: string[]): RecalledNote {
  return { id: NOTE_ID, body: "first body line\n  second body line ", tags, cosine: null, ftsRank: 1, lowConfidence: false };
}

function recallNoteBlock(tags: string[]): string[] {
  const lines = linesOf(formatRecall({ notes: [recalledNote(tags)], sections: [], degraded: false, gap: false }));
  const begin = lines.findIndex((line) => line.startsWith("----- BEGIN MNEME NOTE "));
  const end = lines.findIndex((line) => line.startsWith("----- END MNEME NOTE "));
  return lines.slice(begin + 1, end);
}

describe("recall prints a note's tags on their own line right after its id", () => {
  test("a tagged note's block is the id, the tags line and then the body exactly as the note holds it", () => {
    expect(recallNoteBlock(["soft-delete", "MultiSelect"])).toEqual([
      `id: ${NOTE_ID}`,
      "tags: soft-delete, MultiSelect",
      "first body line",
      "  second body line ",
    ]);
  });

  test("a note without tags gets no tags line", () => {
    expect(recallNoteBlock([])).toEqual([`id: ${NOTE_ID}`, "first body line", "  second body line "]);
  });

  test("a tag stored with an invisible character is printed as its label, a clean tag byte for byte", () => {
    const block = recallNoteBlock([`alpha${LINE_SEPARATOR}beta`, "clean-tag"]);
    expect(block[1]).toBe("tags: alpha[U+2028]beta, clean-tag");
    expectVisible(block.join("\n"));
  });
});

describe("resolve answers label the anchor they name", () => {
  test("a re-anchor accept labels both anchors", () => {
    const rendered = formatResolve({
      outcome: "reanchored",
      requestId: REQUEST_ID,
      noteId: NOTE_ID,
      oldAnchor: DIRTY_ANCHOR,
      newAnchor: "src/new.ts",
      commit: COMMIT,
      index: { rebuilt: true },
    });

    expect(rendered).toBe(`Re-anchored note ${NOTE_ID}: ${LABELLED_ANCHOR} -> src/new.ts; committed ${COMMIT}.`);
  });

  test("a retag accept labels the anchor it moved", () => {
    const rendered = formatResolve({
      outcome: "retagged",
      requestId: REQUEST_ID,
      noteId: NOTE_ID,
      anchor: `Multi${LINE_SEPARATOR}Select`,
      commit: COMMIT,
      index: { rebuilt: true },
    });

    expect(rendered).toBe(`Retagged note ${NOTE_ID}: Multi[U+2028]Select moved from anchors to tags; committed ${COMMIT}.`);
  });

  test("clean anchors keep the answers byte for byte", () => {
    expect(
      formatResolve({
        outcome: "reanchored",
        requestId: REQUEST_ID,
        noteId: NOTE_ID,
        oldAnchor: "src/old.ts",
        newAnchor: "src/new.ts",
        commit: COMMIT,
        index: { rebuilt: true },
      }),
    ).toBe(`Re-anchored note ${NOTE_ID}: src/old.ts -> src/new.ts; committed ${COMMIT}.`);
    expect(
      formatResolve({
        outcome: "retagged",
        requestId: REQUEST_ID,
        noteId: NOTE_ID,
        anchor: "MultiSelect",
        commit: COMMIT,
        index: { rebuilt: true },
      }),
    ).toBe(`Retagged note ${NOTE_ID}: MultiSelect moved from anchors to tags; committed ${COMMIT}.`);
  });
});

describe("map_list labels section anchors and terms", () => {
  const section: MapSection = {
    frontmatter: {
      id: "billing",
      kind: "domain",
      anchors: ["src/a.ts", DIRTY_ANCHOR],
      depends_on: ["orders"],
      terms: ["invoice", "ledger"],
      commit: "abc1234",
    },
    body: "Billing issues invoices.",
  };

  test("the anchors form labels every anchor on the section's line", () => {
    const rendered = formatMapAnchors([
      { id: "billing", kind: "domain", commit: "abc1234", anchors: ["src/a.ts", DIRTY_ANCHOR] },
      { id: "orders", kind: "domain", commit: "abc1234", anchors: [] },
    ]);

    expect(linesOf(rendered)).toEqual([
      `billing [domain] commit abc1234 anchors: src/a.ts, ${LABELLED_ANCHOR}`,
      "orders [domain] commit abc1234 anchors: (none)",
    ]);
  });

  test("the whole-section form labels the anchors line, clean depends_on and terms stay byte for byte", () => {
    const lines = linesOf(formatMapSection(section));

    expect(lines).toContain(`anchors: src/a.ts, ${LABELLED_ANCHOR}`);
    expect(lines).toContain("depends_on: orders");
    expect(lines).toContain("terms: invoice, ledger");
    expectVisible(lines.join("\n"));
  });

  test("the whole-section form labels a term stored with an invisible character", () => {
    const lines = linesOf(
      formatMapSection({
        ...section,
        frontmatter: { ...section.frontmatter, terms: ["invoice", `in${RIGHT_TO_LEFT_OVERRIDE}voice`] },
      }),
    );

    expect(lines).toContain("terms: invoice, in[U+202E]voice");
    expectVisible(lines.join("\n"));
  });
});

describe("notes_list by id labels the note's anchors", () => {
  test("the anchors line carries the label", () => {
    const note: Note = {
      frontmatter: {
        id: NOTE_ID,
        type: "decision",
        anchors: [DIRTY_ANCHOR, "src/b.ts"],
        commit: COMMIT,
        created: "2026-07-06T10:00:00.000Z",
      },
      body: "a decision anchored before anchors were checked",
    };

    const rendered = formatNoteShow(note);

    expect(linesOf(rendered)).toContain(`anchors: ${LABELLED_ANCHOR}, src/b.ts`);
    expectVisible(rendered);
  });
});

describe("the anchor sweep report labels every anchor and candidate path", () => {
  function typeCounts(): Record<NoteType, number> {
    const counts = {} as Record<NoteType, number>;
    for (const type of NOTE_TYPES) counts[type] = 0;
    counts.decision = 6;
    return counts;
  }

  test("all six kinds of finding line carry labels", () => {
    const report: SweepReport = {
      staged: [
        { noteId: NOTE_ID, type: "decision", oldAnchor: DIRTY_ANCHOR, newAnchor: `src/n${NEXT_LINE}.ts`, score: 97, requestId: REQUEST_ID },
      ],
      ambiguous: [
        {
          noteId: NOTE_ID,
          type: "decision",
          oldAnchor: DIRTY_ANCHOR,
          candidates: [
            { path: `src/x${RIGHT_TO_LEFT_OVERRIDE}.ts`, score: 60 },
            { path: "src/y.ts", score: 55 },
          ],
        },
      ],
      parked: [{ noteId: NOTE_ID, type: "decision", oldAnchor: DIRTY_ANCHOR, branches: ["feature"] }],
      unknownToGit: [{ noteId: NOTE_ID, type: "decision", oldAnchor: DIRTY_ANCHOR, requestId: REQUEST_ID }],
      noSuccessor: [{ noteId: NOTE_ID, type: "decision", oldAnchor: DIRTY_ANCHOR }],
      untracked: [{ noteId: NOTE_ID, type: "decision", oldAnchor: DIRTY_ANCHOR }],
      skippedNeutralN: 0,
      missingByType: typeCounts(),
      branchesChecked: 1,
    };

    const rendered = formatSweepReport(report);

    const lines = linesOf(rendered);
    expect(lines).toContain(
      `  ${NOTE_ID} [decision]: ${LABELLED_ANCHOR} -> src/n[U+0085].ts (rename score 97%) — request ${REQUEST_ID}`,
    );
    expect(lines).toContain(`  ${NOTE_ID} [decision]: ${LABELLED_ANCHOR} — candidates: src/x[U+202E].ts (60%), src/y.ts (55%)`);
    expect(lines).toContain(`  ${NOTE_ID} [decision]: ${LABELLED_ANCHOR} — lives on: feature`);
    expect(lines).toContain(`  ${NOTE_ID} [decision]: ${LABELLED_ANCHOR} -> tags — request ${REQUEST_ID}`);
    expect(lines).toContain(`  ${NOTE_ID} [decision]: ${LABELLED_ANCHOR}`);
    expect(lines).toContain(
      `  ${NOTE_ID} [decision]: ${LABELLED_ANCHOR} — consider note_retire { id: "${NOTE_ID}", reason: "<...>" }`,
    );
    expectVisible(rendered);
  });
});
