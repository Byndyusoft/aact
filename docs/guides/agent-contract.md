# Контракт для агентов

AI-агент работает с aact **не парся текст**, а через стабильный JSON-envelope и
exit-коды. aact в этой связке — **детерминированная** обратная связь: агент
переводит намерение в C4, а aact проверяет результат — без LLM в петле валидации.
Цикл: `model` → рассуждение → правка → `check` → повтор.

В таком цикле вызывай установленный aact — `pnpm exec aact`,
`./node_modules/.bin/aact` или глобальный `aact`, — а не `npx aact`. Сам `npx`
добавляет 150–300 мс к каждому вызову: это дольше, чем `aact check` работает на
типичной модели (около 0,1 с).

## Стабильный конверт: `--json`

Любая команда с `--json` отдаёт один и тот же `CliEnvelope` (`schemaVersion: 1`,
заморожен на GA — меняется только при breaking-переименованиях). Меняются лишь
`data` и набор диагностик:

```jsonc
{
  "schemaVersion": 1,
  "command": "check", // check | model | analyze | diff | rule list | …
  "ok": false, // === (exitCode === 0)
  "exitCode": 1, // 0 чисто · 1 нарушения/изменения · 2 ошибка инструмента
  "data": {/* пер-командная форма (см. ниже) */},
  "diagnostics": [/* проблемы загрузчика / инструмента */],
  "meta": {
    "aactVersion": "3.3.0", // версия установленного aact
    "durationMs": 33,
    "configPath": null, // абсолютный путь к aact.config.ts или null
    "source": "/abs/path/architecture.dsl",
  },
}
```

## Exit-коды — гейт без парсинга

Контракт: **`0`** чисто · **`1`** нарушения (или structural/semantic-изменения в
`diff`) · **`2`** ошибка инструмента (конфиг невалиден, источник не найден,
парсинг упал, неизвестный флаг или пропущенный аргумент — диагностика
`cli.usage`). Агент **ветвится на коде**, а не на тексте — и не схлопывает
`1` и `2` в «не ноль».

## Инспекция модели: `aact model --json`

Главная поверхность для агента. Возвращает нормализованный C4-граф — **ту же
Model, что видят правила**, — так что reasoning агента согласован с тем, что
скажет `check`. Это надёжнее, чем парсить `.puml` / `.dsl` руками.

```jsonc
"data": {
  "model": {
    "elements": { /* по имени: { name, kind, external, technology, tags, relations[…] } */ },
    "boundaries": { /* по имени: { kind, elementNames[], boundaryNames[], relations?[] } */ },
    "rootBoundaryNames": ["shop"]
  },
  "issues": [ /* типизированные проблемы загрузчика: dangling-relation, … */ ]
}
```

`relations` есть у boundary, когда связь написана на самой системе или контейнере
со вложенными элементами (`shop → crm`). `to` любой связи может указывать и на
элемент, и на boundary.

Источник — **позиционно**: `aact model architecture.dsl` или `aact model ./k8s/`
(директория автодетектится как kubernetes), конфиг не нужен.

## Проверка: `aact check --json`

```jsonc
"data": {
  "summary": { "passed": 7, "failed": 1, "violations": 1 },
  "violations": [
    {
      "ruleId": "crud",
      "target": "orders",
      "targetKind": "element",     // "element" | "boundary" — какую таблицу смотреть
      "severity": "error",         // "error" | "warning" | "info"
      "message": "directly accesses database orders-db — add a repo or relay",
      "sourceLocation": {
        "file": "/abs/path/architecture.dsl",              // абсолютный путь
        "start": { "line": 9, "col": 9, "offset": 259 },   // offset — UTF-16 code units
        "end":   { "line": 9, "col": 43, "offset": 293 }
      },
      "relatedLocations": [                                 // вторичные якоря (↳ в тексте)
        { "message": "database: orders-db", "sourceLocation": { "file": "/abs/path/architecture.dsl", … } }
      ]
    }
  ],
  "rules": [ /* RuleMetadata по каждому правилу */ ],
  "suggestedFixes": [ /* range-based правки, применимые через --fix */ ]
}
```

С `--dry-run` в `data` есть `fixPlan` — к чему приведёт `--fix`:
`violations[i].outcome` (`resolved` / `changed` / `unchanged`, индексы те же, что у
`data.violations`), `introduced` (новые нарушения от самих правок) и `result`
(`rolledBack` — `--fix` откажется от плана и ничего не запишет). Поля нет, когда
применять нечего.

`summary.passed`/`failed` считают **правила**, `violations` — **находки**.
`ruleId` совпадает с `result.ruleId` в SARIF и с `rules[].ruleId` — джойнить по
одному ключу, не по тексту. `sourceLocation` точно указывает на проблемное место
(агент чинит ровно там). `file` в `sourceLocation` — абсолютный путь, даже если
источник передан относительным.

## Узнать правила: `aact rule list` / `rule explain`

`rule list --json` → `RuleMetadata` по каждому (встроенному + кастомному):

```jsonc
{
  "ruleId": "crud",
  "description": "Direct database access only through repo/relay …",
  "source": "built-in",
  "enabled": true,
  "hasFix": true,
  "helpUri": "https://github.com/Byndyusoft/aact/blob/main/ADRs/Database%20per%20CRUD-service.md",
}
```

`rule explain <name> --json` добавляет `rationale`, `examples` (good/bad-сниппеты)
и `adrPath` — агент использует `rationale` как контекст, когда предлагает фикс,
вместо того чтобы выдумывать обоснование.

## SARIF и аннотации CI

`--sarif` у `check` / `model` — SARIF v2.1.0 для GitHub Code Scanning (тот же
`ruleId`, `helpUri` из ADR). Подробнее — [CI: SARIF → Code
Scanning](./ci-github-code-scanning.md).

## Скилл `aact-architect`

Чтобы агент **знал, когда и как** звать aact, поставьте agent skill — он несёт
каталог C4-паттернов, ADR-шаблоны и CLI-обёртки:

```bash
npx aact skill install --claude   # ~/.claude/skills/aact-architect
npx aact skill install --codex    # ~/.agents/skills/aact-architect (Codex/Cursor/Copilot)
npx aact skill install --all
npx aact skill install --claude --ref <tag>    # закрепить версию скилла
```

Скилл не входит в npm-пакет aact: `skill install` клонирует его через `git` из
[ChS23/aact-architect-skill](https://github.com/ChS23/aact-architect-skill)
(по умолчанию ветка `main`), так что нужны `git` и доступ к GitHub. `--ref`
закрепляет ветку или тег, `--repo` подменяет репозиторий (например, на внутреннее
зеркало или форк). Повторный `skill install` обновляет установленную копию.

Скилл держит **всё рассуждение о паттернах в markdown** и **делегирует проверку
детерминированному CLI** — ровно разделение из этого гайда: агент переводит
намерение в C4 + ADR, aact проверяет.

## Дальше

- Все режимы `check` и автофикс — [Запуск проверки](./check.md).
- Те же примитивы из кода (без CLI) — [aact как библиотека](./library-api.md).
- С нуля для человека — [Быстрый старт](./getting-started.md).
