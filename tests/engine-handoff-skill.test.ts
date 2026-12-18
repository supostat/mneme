import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runGit } from "../src/git";
import * as handoffDocument from "./handoff-document";

// The project skill .claude/skills/engine-handoff/SKILL.md is the recipe for handing an engine
// contract to the mneme-plugin skills. It names this repository's files and the shared parser's
// functions, so a rename on either side would leave the recipe pointing at nothing. This guard pins
// those names, the skill's frontmatter, and the ignore rules that keep the skill in git while the
// rest of the .claude folder stays local.

const REPO_ROOT = join(import.meta.dir, "..");
const SKILL_PATH = ".claude/skills/engine-handoff/SKILL.md";
const LOCAL_SETTINGS_PATH = ".claude/settings.local.json";
const FRONTMATTER_FENCE = "---";
const SKILL_NAME_LINE = "name: engine-handoff";
// The description's value runs on through the indented lines of a folded or literal block.
const DESCRIPTION_FIELD = /^description:(.*(?:\n[ \t]+.*)*)/m;
const BLOCK_SCALAR_INDICATOR = /^\s*[>|][+-]?/;
const BACKTICKED_SPAN = /`([^`\n]+)`/g;
const LINE_REFERENCE = /:\d+(?:-\d+)?$/;
// A span with whitespace, a placeholder or a glob is a template or a command, not a path to check.
const NOT_A_PLAIN_PATH = /[\s<>*]/;
const GIT_CHECK_IGNORE_FAILED = 1;
const NO_GLOBAL_EXCLUDES = ["-c", "core.excludesFile=/dev/null"];

function skillText(): string {
  return readFileSync(join(REPO_ROOT, SKILL_PATH), "utf8");
}

function frontmatter(text: string): string {
  const lines = text.split("\n");
  if (lines[0] !== FRONTMATTER_FENCE) {
    throw new Error("the skill does not open with a frontmatter fence");
  }
  const end = lines.indexOf(FRONTMATTER_FENCE, 1);
  if (end === -1) {
    throw new Error("the skill's frontmatter is never closed");
  }
  return lines.slice(1, end).join("\n");
}

function descriptionText(frontmatterText: string): string {
  const field = DESCRIPTION_FIELD.exec(frontmatterText)?.[1];
  if (field === undefined) {
    throw new Error("the skill's frontmatter has no description");
  }
  return field.replace(BLOCK_SCALAR_INDICATOR, "").trim();
}

function firstSegment(path: string): string {
  const slash = path.indexOf("/");
  return slash === -1 ? path : path.slice(0, slash);
}

// A backticked span is a repository path when its first segment is an entry of the repository's
// root, so a path of another repository (mneme-plugin's skills) is never taken for one of ours.
function namedRepositoryPaths(text: string): string[] {
  const rootEntries = new Set(readdirSync(REPO_ROOT));
  return [...text.matchAll(BACKTICKED_SPAN)]
    .flatMap(([, span]) => (span === undefined ? [] : [span.replace(LINE_REFERENCE, "")]))
    .filter((span) => !NOT_A_PLAIN_PATH.test(span) && rootEntries.has(firstSegment(span)));
}

// The repository's own rules only: a developer's global excludes file (core.excludesFile) may ignore
// .claude/settings.local.json by itself, and a fresh clone in CI has no such file.
async function ignoredByGit(path: string): Promise<boolean> {
  const result = await runGit(REPO_ROOT, [...NO_GLOBAL_EXCLUDES, "check-ignore", "--no-index", "--quiet"], [path]);
  if (result.exitCode > GIT_CHECK_IGNORE_FAILED) {
    throw new Error(`git check-ignore failed on ${path}: ${result.stderr.trim()}`);
  }
  return result.exitCode === 0;
}

describe("the engine-handoff project skill", () => {
  test("its frontmatter names the skill and carries a description", () => {
    const header = frontmatter(skillText());

    expect(header.split("\n")).toContain(SKILL_NAME_LINE);
    expect(descriptionText(header).length).toBeGreaterThan(0);
  });

  test("the path scan sees the shared parser the skill names", () => {
    expect(namedRepositoryPaths(skillText())).toContain("tests/handoff-document.ts");
  });

  test("every repository path the skill names exists", () => {
    const missing = namedRepositoryPaths(skillText()).filter((path) => !existsSync(join(REPO_ROOT, path)));

    expect(missing).toEqual([]);
  });

  test("every export of the shared parser is named in the skill", () => {
    const exportNames = Object.keys(handoffDocument);
    const text = skillText();

    expect(exportNames.length).toBeGreaterThan(0);
    expect(exportNames.filter((name) => !text.includes(`\`${name}\``))).toEqual([]);
  });

  test("git does not ignore the skill, so a fresh clone carries it", async () => {
    expect(await ignoredByGit(SKILL_PATH)).toBe(false);
  });

  test("git ignores the rest of the .claude folder, local settings included", async () => {
    expect(await ignoredByGit(LOCAL_SETTINGS_PATH)).toBe(true);
  });
});
