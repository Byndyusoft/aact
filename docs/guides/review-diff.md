# Ревью архитектуры в PR

Когда PR меняет архитектуру, `git diff` по `.puml` показывает правки текста.
`aact diff` показывает, что изменилось **в модели**: добавленные и убранные
элементы и связи, смену технологии — и распознанные «группы изменений» вроде
«введён слой репозитория». `aact view --diff` — то же самое визуально.

## CLI: `aact diff`

```bash
# PR-ветка против main
npx aact diff main:architecture.puml architecture.puml
```

`baseline` и `current` — это файл, git-ref `<ref>:<path>`, директория (для
kubernetes) или `-` (stdin). `current` можно опустить — тогда берётся `source`
из `aact.config.ts`.

Git-ref читается целиком на этом ref'е: относительные `!include`, `!include`
в Structurizr DSL, `include:`, `.env` и `env_file` в compose, базы и патчи
kustomize берутся из того же коммита, а не из рабочей копии. Путь после `:` — от корня
репозитория, `./` и `../` — от текущего каталога (как в `git show`). Include'ы
могут подниматься через `../` куда угодно внутри репозитория; выход за его
корень — ошибка.

aact достаёт с ref'а только то, что реально читает загрузчик: сам файл (или
файлы директории для kubernetes) и по одному каждый include, до которого
дошёл разбор. Checkout не делается — фильтры (Git LFS), преобразование
концов строк и хуки не запускаются, а размер репозитория на скорость не
влияет. Ошибки называют путь на ref'е, например
`HEAD:docs/common/people.puml`. Ref, начинающийся с `-`, отклоняется.

Когда `current` берётся из `aact.config.ts`, baseline читается так же:
`source.type` подставляется, если формат не определяется по пути, а
`source.options` (например, `naming`) применяются к baseline того же формата —
иначе неизменённый файл «переименовывался» бы сам в себя.

Вывод на примере «между orders и БД ввели репозиторий и сменили PostgreSQL на
MySQL»:

```text
aact diff main:architecture.puml architecture.puml

  +1 element, +2 relations, -1 relation, 1 technology change [structural]

  ~ Group    Repository layer introduced between orders and orders_db (confidence 0.95)

  - Relation orders → orders_db (PostgreSQL)
  + Element orders_repo                  (Container)
  + Relation orders_repo → orders_db (MySQL)
  + Relation orders → orders_repo
  ~ Boundary checkout                     elementNames +[orders_repo]
  ~ Element orders_db                    technology: PostgreSQL → MySQL

  5 structural / 1 semantic / 0 cosmetic
```

Две вещи, которые отличают это от сырого diff:

- **Группы изменений** — `aact diff` узнаёт намерение за набором правок.
  Добавленный контейнер + переключённые связи он сворачивает в «введён слой
  репозитория (confidence 0.95)», а не вываливает четыре несвязанных строки.
- **Классификация** — каждое изменение это `structural` (граф поменялся),
  `semantic` (поменялся смысл — технология, теги) или `cosmetic` (подписи,
  описания, ссылки, метаданные workspace). Внизу — сводка.

## Визуально: `aact view --diff`

```bash
npx -p aact -p @aact/view aact view --diff main:architecture.puml
```

Открывается workbench: текущая модель с цветным наложением поверх — добавленное
зелёным, изменённое янтарным, убранное красным — и боковая панель с группами и
списком изменений.

![aact view --diff: наложение + панель изменений](assets/review-diff/view-diff.png)

`aact view` живёт в отдельном пакете `@aact/view` (чтобы CI и `aact check` не
тянули фронтенд). Поэтому запуск — через `npx -p aact -p @aact/view`,
либо поставьте локально (`pnpm add -D aact @aact/view`) и тогда просто
`npx aact view`.

## В CI и для PR-ботов

Exit-код `aact diff` — готовый гейт «архитектура поменялась?»:

| Код | Когда                                                           |
| --- | --------------------------------------------------------------- |
| `0` | изменений нет или только косметические                          |
| `1` | есть structural / semantic изменения (или любые при `--strict`) |
| `2` | ошибка инструмента                                              |

`--json` отдаёт стабильный envelope; `data` содержит `summary`
(`bySeverity` / `byAction` / `byEntity`), `changes`, `groups`, `baseline`,
`current`. Предупреждения загрузчика с обеих сторон попадают в `diagnostics`,
а `context.side` называет источник стороны, к которой они относятся. Флаг
`--with-patch` добавляет `patch[]` — RFC 6902, применимый к нормализованной
модели:

```jsonc
{
  "op": "replace",
  "path": "/elements/orders_db/technology",
  "value": "MySQL",
}
```

## Опции

- `--rename-threshold <0..1>` — порог похожести для детекции переименований.
  Пара с нулевой похожестью (разные kind'ы, несвязанные имена и label'ы) не
  считается переименованием даже при `0`.
- `--no-rename-detection` — выключить эвристику, показывать как add + remove.
  На очень больших изменениях (больше ~250 000 пар «удалён × добавлен» одного
  kind'а) переименования ищутся только по совпадающему имени или label'у, а
  diff сообщает об этом диагностикой `diff.renameDetectionLimited` (`info`).
- `--strict` — валить (`exit 1`) даже на косметических изменениях.
- `--baseline-format` / `--current-format` — переопределить формат (нужно для
  stdin или нестандартных расширений).

## Дальше

- Как описать модель, которую diff сравнивает — [Моделирование под aact](./modeling.md).
- Завязать на diff CI-гейт рядом с линтом — [CI: SARIF → Code Scanning](./ci-github-code-scanning.md).
