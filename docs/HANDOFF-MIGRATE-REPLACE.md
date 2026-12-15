# HANDOFF: повторный migrate заменяет папку фаз — что меняется для скиллов плагина

Контракт для агента mneme-plugin. Повторный `workflow_migrate` спеки, у которой изменилась или
исчезла фаза, больше не отказывает словом conflict: он заменяет папку фаз целиком, а прежнюю папку
сохраняет на диске и в коммите корпуса. Замена отказывает, только пока спеку держит незавершённый
прогон. Скиллы здесь НЕ пишутся — документ перечисляет, что плагинной стороне нужно отразить,
отдельной задачей.

## Что изменилось в движке

- Действия плана — четыре, по каждой фазе новой спеки и по каждому фазовому файлу папки:
  - `create` — файла фазы нет;
  - `identical` — файл побайтно равен новому тексту, он пропускается;
  - `replace` — файл есть и отличается (новая спека изменила фазу или файл правили руками);
  - `drop` — фазовый файл папки, которому нет фазы в новой спеке (фазу удалили или переименовали).
  Фазовый файл — `phase-*.md` прямо в `workflow/<slug>/`; то же правило читает `workflow_spec` и
  старт по slug. Действия `conflict` больше нет.
- Хотя бы один `replace` или `drop` — замена папки ЦЕЛИКОМ: текущая `workflow/<slug>/` со всеми
  файлами, не-фазовые тоже, переезжает в `workflow-replaced/<slug>/<stamp>/`, на её место встаёт
  папка ровно из фаз новой спеки. Ничего не удаляется: старая папка остаётся на диске и входит в
  тот же коммит корпуса, что новые фазы и архив спеки. Метка — время замены в UTC, форма
  `YYYYMMDDTHHMMSSZ`. Одни `create` и `identical` пишутся на месте, как раньше, без
  `workflow-replaced/`.
- Если папку изменили между dry-run и apply, apply отказывает словами
  `the phase folder changed since the plan; plan again` и ничего не пишет; повторный вызов
  планирует заново.
- Держатель спеки — незавершённый прогон любой ветки (`running`, не stale и не abandoned):
  - прогон, начатый по этому slug (`workflow_start { spec_slug }`), — причина
    `started from it by slug`;
  - прогон без записанной спеки (фазы текстами или старт до схемы v25), у которого хотя бы одна
    фаза равна фазе текущей папки без учёта Knowledge, — причина
    `its phase <id> is a phase of this folder`. Так выглядит прогон, запущенный `/mneme:dev <dir>`;
  - прогон другой спеки по slug не держит.
  Ветку прогона движок проверяет git'ом: ветка есть — держит; git не ответил — держит, к причине
  добавляется `(git could not tell whether the branch exists)`; ветки нет — прогон сирота, не держит
  и лишь показывается. migrate меток stale не пишет: их пишет следующий `workflow_start` или
  `workflow_step`.
- Держатель запрещает ТОЛЬКО замену. Запись из одних `create` и `identical` — например, фаза,
  добавленная в конец спеки, — и перезапись архива идут и под держателем: прогон держит свои фазы и
  Knowledge в событии старта.
- Knowledge спеки больше не копируется в фазовые файлы: её единственный дом — архив
  `specs/<slug>.md`, откуда её читают старт по slug и `workflow_spec`. Правка одной Knowledge даёт
  `identical` на всех фазах. Фазовые файлы, записанные до этой версии, несут копию Knowledge, поэтому
  первый повторный migrate такой спеки заменит все её фазы один раз.
- Ответ apply называет записанные файлы списком `Written:` (раньше `Created:`): в нём и созданные,
  и заменённые. `scripts/migrate.ts` печатает те же строки, что инструмент; код выхода 1 — dry-run,
  где apply откажет, и отказ apply из-за держателей.

## Форма строк <!-- HANDOFF-MIGRATE-REPLACE-SHAPE -->

Примеры — ответы настоящего `workflow_migrate` над настоящим корпусом; путь корпуса заменён на
`<corpus>`, часы зафиксированы. Спека из двух фаз мигрирована, затем первая фаза изменена, вторая
удалена. Три прогона: по slug на ветке `main`, текстом фазы `parse-input` на ветке `texts` и по slug
на ветке `feature`, которой нет.

Dry-run замены: манифест со строками `replace` и `drop`, строка замены, блок держателей, блок сирот
и закрытие, предупреждающее об отказе apply:

```
Phase-file plan -> <corpus>/workflow/sample-spec
  replace   workflow/sample-spec/phase-parse-input.md (179 bytes)
  drop      workflow/sample-spec/phase-store-records.md (absent from the spec)

Replacing workflow/sample-spec/: the current folder moves to workflow-replaced/sample-spec/20261215T101500Z/; nothing is deleted.

Unfinished runs holding this spec:
- run 01ARZ3NDEKTSV4RRFFQ69G5FA0 [branch "main"]: started from it by slug
- run 01ARZ3NDEKTSV4RRFFQ69G5FA1 [branch "texts"]: its phase parse-input is a phase of this folder

Orphaned runs (branch gone, not holding):
- run 01ARZ3NDEKTSV4RRFFQ69G5FA2 [branch "feature"]: started from it by slug

Full paths (dry-run):
  <corpus>/workflow/sample-spec/phase-parse-input.md

Phase graph:
  parse-input deps: [] done-when: executable

Nothing was written. apply would REFUSE the replacement: 2 unfinished run(s) hold this spec.
```

Без держателей dry-run закрывается прежней строкой
`Nothing was written. Call workflow_migrate again with apply: true to write these files.`, блок
сирот при этом остаётся. Когда никто не держит и сирот нет, обоих блоков нет; когда план без
`replace` и `drop`, нет и строки `Replacing …`.

Apply под держателями — ошибка инструмента (`isError`), одна строка с id и веткой каждого
держателя:

```
Error: refusing to replace workflow/sample-spec/: 2 unfinished run(s) hold this spec: 01ARZ3NDEKTSV4RRFFQ69G5FA0 [branch "main"], 01ARZ3NDEKTSV4RRFFQ69G5FA1 [branch "texts"]. Finish or abandon each run, then migrate again.
```

Apply после того, как оба держателя отменены `workflow_abandon`: строка итога, строка сохранённой
папки, сироты, список записанного, граф и команда запуска:

```
Migrated into <corpus>/workflow/sample-spec: wrote 1, skipped 0 identical.

The previous folder is kept at <corpus>/workflow-replaced/sample-spec/20261215T101500Z.

Orphaned runs (branch gone, not holding):
- run 01ARZ3NDEKTSV4RRFFQ69G5FA2 [branch "feature"]: started from it by slug

Written:
  <corpus>/workflow/sample-spec/phase-parse-input.md

Phase graph:
  parse-input deps: [] done-when: executable

Run it with:
  /mneme:dev <corpus>/workflow/sample-spec/phase-parse-input.md
```

Apply без замены строки `The previous folder is kept at …` не несёт.

## Правки скиллов плагина <!-- HANDOFF-MIGRATE-REPLACE-SKILLS -->

Здесь не делаются; номера строк — по mneme-plugin на момент записи.

- **migrate, Step 1** (`plugin/skills/migrate/SKILL.md:44`): dry-run классифицирует фазы как
  `create`, `identical`, `replace` или `drop`; при замене ответ несёт строку
  `Replacing workflow/<slug>/: …` — её показать как есть.
- **migrate, Step 2** (`plugin/skills/migrate/SKILL.md:48-58`):
  - «чисто» теперь значит «в dry-run нет `apply would REFUSE`»; замена идёт тем же движением
    validate → apply, без отдельной остановки — её видно в строках dry-run, а спеку человек уже
    одобрил;
  - выход «снести подпапку `<corpusDir>/workflow/<spec-slug>/` руками» уходит целиком: движок сам
    переносит её в `workflow-replaced/<slug>/<stamp>/`;
  - отказ из-за держателей — меню по цифре: довести прогон (`/mneme:dev` на его ветке), отменить его
    (`workflow_abandon { run_id, reason }` только по цифре человека, по прогону на цифру), отказаться
    от миграции. Id и ветки держателей брать из блока `Unfinished runs holding this spec:`;
  - сироты из блока `Orphaned runs (branch gone, not holding):` замене не мешают — показать как
    сведения.
- **migrate, строка исхода и GRAPH-MAP** (`plugin/skills/migrate/SKILL.md:103-107`, `:134-138`):
  счётчики `create: N · identical: M · conflict: K` становятся
  `create: N · identical: M · replace: R · drop: D`; ветка «на conflict» уходит; после apply с
  заменой GRAPH-MAP несёт строку `The previous folder is kept at <путь>.` дословно.
- **plan, Step 7** (`plugin/skills/plan/SKILL.md:288`): пункт CONFLICT заменяется отказом из-за
  держателя с тем же меню, что у migrate Step 2; правка одной Knowledge спеки больше не
  конфликтует — фазы `identical`, перезаписывается архив. Счётчики финала
  (`plugin/skills/plan/SKILL.md:573`) — та же замена, что у migrate.
- **dev** (`plugin/skills/dev/SKILL.md:777`): пример VERDICT migrate — те же новые счётчики. Путь
  `/mneme:dev <dir>` не видит Knowledge в фазовых файлах — её там больше нет, SPEC-FRAME такого
  прогона печатает `knowledge: none — phases were passed as text`, поэтому предпочтителен slug.
  Прежняя версия фаз из `workflow-replaced/<slug>/<stamp>/` запускается только путём; такой прогон
  держит живую папку, лишь когда хотя бы одна его фаза равна её фазе, и тогда следующая замена этой
  спеки ждёт его завершения или отмены.
