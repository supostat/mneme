# HANDOFF: разбор спеки больше не теряет строк Gameplan — что меняется для скиллов плагина

Контракт для агента mneme-plugin. `workflow_migrate` больше не теряет молча ни одной строки
`# Gameplan`: строка сразу под описанием исполняемого критерия читается как то, что она открывает,
а заголовок фазы, который секция не может удержать, отказывает всю миграцию. Скиллы здесь НЕ
пишутся — документ перечисляет, что плагинной стороне нужно отразить, отдельной задачей.

## Что изменилось в движке

- Описание исполняемого критерия кончается на пустой строке или на первой строке, открывающей
  элемент фазы: заголовок фазы, fence, строка, начинающаяся с `**Done when (EXECUTABLE):**`,
  `**Done when (AGENT-JUDGED):**` или `**Done when:**`, задача `- [ ]` / `- [x]`, комментарий
  `<!--`. Эта строка разбирается своим правилом:
  - задача становится задачей фазы;
  - маркер открывает новый критерий;
  - `**Done when:**` даёт приёмочный текст фазы;
  - комментарий пропускается целиком.
  Строка, которая не открывает элемент, по-прежнему продолжает описание, с отступом и без. Пустая
  строка между описанием и следующим элементом больше не нужна. Раньше такая строка приклеивалась
  к описанию: задача пропадала из фазы, маркер оседал в тексте описания.
- Маркер с хвостом на той же строке (`**Done when (EXECUTABLE):** текст`) из описания выходит и
  отказывает миграцию прежней строкой `phase "<id>" carries a line no rule covers: …`. Раньше он
  молча приклеивался.
- Элемент сразу за закрывающим fence оставляет критерий без описания — прежний отказ
  `a fenced executable done-when criterion must be followed by a prose description`.
- Заголовок фазы — `## Phase <N>: …` или `### Phase <N>: …` внутри `# Gameplan`. Строка
  `# Phase <N>: …` заголовком фазы больше не считается: строка `# ` заканчивает секцию.
- Строка вида заголовка фазы уровня 1-3 после конца секции — `# Phase 2: …` в плане или
  `### Phase 9: …` под более поздней `# Appendix` — отказывает всю миграцию до записи: нет ни
  фазовых файлов, ни архива спеки. Раньше такая фаза молча отбрасывалась вместе со всем, что после
  неё. Ответ — ошибка инструмента (`isError`), одна строка: `Error: `, затем
  `the spec carries a phase heading outside its # Gameplan section`
  и сама строка в кавычках, затем
  `A phase heading is a ## or ### line inside # Gameplan: a # line ends the section, and no phase after it is read.`
- Другая секция `# …` после Gameplan без заголовков фаз, как и прежде, просто его заканчивает.
  Строки до `# Gameplan` не проверяются. Предел: строка вида заголовка фазы внутри fenced-блока
  после Gameplan тоже отказывает — разбор не следит за fence вне секции.
- Уже мигрированные фазы не меняются. Описания с приклеенным маркером
  (`… (exit 0). **Done when (EXECUTABLE):**` — 189 мест в живых корпусах) остаются, пока спеку не
  мигрируют повторно; повторный `workflow_migrate` покажет у таких фаз `replace`.

## Форма строк <!-- HANDOFF-GAMEPLAN-NO-LOSS-SHAPE -->

Примеры — ответы настоящего `workflow_migrate` над настоящим корпусом; путь корпуса заменён на
`<corpus>`. Спека `sample-spec.md` — фаза, где маркер EXECUTABLE стоит сразу под описанием первого
критерия, а задача — сразу под описанием второго:

````
# Gameplan

### Phase 1: parse input — read the raw text

- [ ] read the input

**Done when (EXECUTABLE):**
```
bun test src/parse.test.ts
```
the parse suite is green.
**Done when (EXECUTABLE):**
```
bun test src/empty.test.ts
```
the empty-input suite is green.
- [ ] reject an empty input
````

После apply фазовый файл `<corpus>/workflow/sample-spec/phase-parse-input.md` несёт обе задачи и
оба критерия с чистыми описаниями:

````
## Tasks
- read the input
- reject an empty input

## Done-when
- the parse suite is green.
```
bun test src/parse.test.ts
```
- the empty-input suite is green.
```
bun test src/empty.test.ts
```
````

Спека `broken-spec.md` — та же первая фаза, без второго критерия и без второй задачи, и за ней
вторая фаза, записанная `# Phase 2: store records — persist them`. Apply отказывает, папки
`workflow/broken-spec/` и архива `specs/broken-spec.md` нет:

````
Error: the spec carries a phase heading outside its # Gameplan section: "# Phase 2: store records — persist them". A phase heading is a ## or ### line inside # Gameplan: a # line ends the section, and no phase after it is read.
````

Dry-run той же спеки отвечает той же строкой: разбор идёт раньше плана записи.

## Правки скиллов плагина <!-- HANDOFF-GAMEPLAN-NO-LOSS-SKILLS -->

Здесь не делаются; номера строк — по mneme-plugin на момент записи. Тексты plan и fix совпадают,
правка одна на оба.

- **plan, SPEC-LINE-SHAPES, исполняемые критерии** (`plugin/skills/plan/SKILL.md:430`) и **fix**
  (`plugin/skills/fix/SKILL.md:138`): фраза «a blank line closes the block — a line right after the
  description (a marker, a task, a comment) is glued into it silently» заменяется правилом конца
  описания: описание кончается на пустой строке или на следующей строке, открывающей элемент
  (маркер, задача, комментарий, fence, заголовок фазы), и эта строка читается своим правилом;
  строка, не открывающая элемент, продолжает описание. Маркер с текстом на той же строке —
  ошибка формы, а не приклейка.
- **plan, SPEC-LINE-SHAPES, заголовок фазы** (`plugin/skills/plan/SKILL.md:420`) и **fix**
  (`plugin/skills/fix/SKILL.md:128`): рекомендованная форма `### Phase <N>: <id> — <title>`
  остаётся; движок принимает и `##`. Заголовок фазы вне `# Gameplan` — `# Phase <N>:` или фаза под
  более поздней секцией `# …` — отказывает всю миграцию строкой выше.
