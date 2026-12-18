---
name: engine-handoff
description: Hand an engine contract to the mneme-plugin skills — when a change in this repository alters a text a plugin skill renders, parses or quotes (a tool answer, a refusal, a staging card line, a phase-file line), write docs/HANDOFF-<NAME>.md with its SHAPE and SKILLS markers, its .gitignore exception and a guard that pins the contract texts verbatim and regenerates the examples through the real engine boundary, proven by mutation → failing-test pairs. Never edits mneme-plugin files.
---

# engine-handoff — hand an engine contract to the mneme-plugin skills

The engine in this repository prints texts the plugin's skills show, parse or quote: tool answers,
refusals, staging cards, phase-file lines. Those skills live in mneme-plugin and a separate agent
edits them. A change to such a text reaches them as a HANDOFF document pinned by a guard: the
document says what changed and what the skills must change, and the guard fails the suite the
moment the document and the engine disagree. Never create, edit or delete a mneme-plugin file from
here — the document is the hand-over, and the user carries it to the plugin agent.

## When

- A phase changes a text a plugin skill shows, reads or quotes, or adds one it must learn.
- In a spec the HANDOFF is its own phase, after the engine change it describes.

## 1. The contract is exported engine constants

- Every engine text the document quotes is a named export of the module that owns it — as
  `PHASE_HEADING_OUTSIDE_GAMEPLAN` and `PHASE_HEADING_PLACEMENT` are in
  `src/workflow/from-spec.ts`. An inline literal the document must quote becomes a constant first,
  and the guard imports it.
- A text that lives in a zod schema at the SDK boundary (`src/workflow/mcp-tools.ts`) stays there:
  the guard reads it with a regex over the source and throws a named error when the regex no longer
  matches, so a moved message breaks the suite loudly instead of leaving it checking nothing.
  Precedent: `tests/handoff-used-notes.test.ts`.

## 2. The document skeleton

`docs/HANDOFF-<NAME>.md`, in Russian like its neighbours; `docs/HANDOFF-GAMEPLAN-NO-LOSS.md` is
the latest complete example.

````markdown
# HANDOFF: <что изменилось> — что меняется для скиллов плагина

Контракт для агента mneme-plugin. <Одна-две фразы: что движок делает теперь.> Скиллы здесь НЕ
пишутся — документ перечисляет, что плагинной стороне нужно отразить, отдельной задачей.

## Что изменилось в движке

- <Правило движка. Каждая цитата его текста — в обратных кавычках, целиком на одной строке.>

## Форма строк <!-- HANDOFF-<NAME>-SHAPE -->

<Откуда примеры: настоящий инструмент над настоящим корпусом, путь корпуса заменён на `<corpus>`.>

```
<ответ движка, строка в строку>
```

## Правки скиллов плагина <!-- HANDOFF-<NAME>-SKILLS -->

Здесь не делаются; номера строк — по mneme-plugin на момент записи.

- **<скилл>, <раздел>** (`plugin/skills/<скилл>/SKILL.md:<строка>`): <что заменить чем>.
````

- A quote of an engine text stays on ONE line inside backticks: the guard finds it by substring,
  and a quote broken by a line wrap is never found.
- An example that carries fences or `## ` lines of its own (a spec, a phase file) goes in a block
  of four backticks. The shared parser reads blocks by the CommonMark rule, so the inner
  three-backtick fences and a `## Tasks` line stay inside the example.
- Every example block is a real answer of the engine, never typed by hand; the guard regenerates
  it (section 4).
- The SKILLS section names the plugin skill, its section and its line in mneme-plugin as read when
  the document is written, and says what replaces what. Read the plugin's files to cite the lines;
  never change them.

## 3. The .gitignore exception

`docs/*` is ignored, so a guarded document needs an exception, or a fresh clone has nothing for its
guard to read. Append it after the last HANDOFF exception in `.gitignore`, the reason line first:

```
# Same reason: tests/handoff-<name>.test.ts pins <what the guard pins>.
!docs/HANDOFF-<NAME>.md
```

## 4. The guard

`tests/handoff-<name>.test.ts`. Its header comment says what it pins: the contract's coverage,
verbatim, and the examples regenerated through the boundary the plugin skill reads. Prose and
numerals are deliberately not asserted.

- The document is read only through the shared parser `tests/handoff-document.ts`:
  `sectionLines` takes a section by its marker, `exampleBlocks` gives all its blocks in order, and
  `firstExampleBlock` gives the one block of a single-example section. A guard that defines its own
  section or example parser fails the source scan of `tests/handoff-document.test.ts`.
- Coverage: every contract text — imported, or read by regex as in section 1 — appears in the
  document verbatim, in backticks; the tool's name and both markers are in the document; and
  `.gitignore` carries the exception line as a whole line.
- Examples: every block equals, line for line, what the engine prints at the boundary the plugin
  skill reads.
  - A tool answer goes through the real MCP server: `createServer` over a temporary git repository
    and corpus home, a fixed `clock`, an embedder stub that answers unavailable, linked by
    `InMemoryTransport` to a `Client` whose `callTool` returns the text; the corpus path is
    replaced by `<corpus>`. A refusal reaches the client with the `Error: ` prefix the server's
    dispatch adds (`src/mcp-server.ts`), so the example carries it too. Precedents:
    `tests/handoff-gameplan-no-loss.test.ts`, `tests/handoff-migrate-replace.test.ts`.
  - A rendered line that is not a whole tool answer (a staging card line, a resolve result) goes
    through the real renderer with sample values. Precedents: `tests/handoff-judge.test.ts`,
    `tests/handoff-resolve-index.test.ts`.
- An example that is an input (a sample spec) is fed to the engine from the document's own block,
  so the document and the test cannot disagree about it.

## 5. Mutation → failing-test pairs

Before the commit, prove the guard tells right from wrong. One mutation per test run; the file is
restored and compared byte for byte (`cmp`) before the next one, and nothing is committed while a
mutation is applied. The minimum set:

1. an engine text the document quotes is changed → the coverage test fails, and the example tests
   too when the examples print that text;
2. one line of an example block is changed → that example's test fails;
3. a quote in the prose is changed → the coverage test fails;
4. the `.gitignore` exception line is removed → the exception test fails;
5. the behaviour behind an example is changed (the line the engine prints, the stop it makes) →
   that example's test fails.

Each pair goes into the phase's harvest as «mutation → failed test». A mutation no test catches is
a hole: close it before the commit.

## 6. Gates

The HANDOFF phase's executable criteria:

```
bun test tests/handoff-<name>.test.ts
bun test tests/handoff-
bun run typecheck
```

The second runs every guard, the shared parser's own spec among them.

## This skill's own guard

`tests/engine-handoff-skill.test.ts` checks this file: the frontmatter, every repository path
named here in backticks, every export of the shared parser named here, and that git tracks this
file while the rest of the .claude folder stays ignored.
