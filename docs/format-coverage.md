# Что какой формат умеет хранить

Какие поля модели aact читает из формата и пишет в него. `✓` — поле
сохраняется, `—` — в формате ему нет места, остальное описано словами.

Чтение и запись:

| Формат        | Чтение | Запись | `check --fix`                       |
| ------------- | ------ | ------ | ----------------------------------- |
| `plantuml`    | ✓      | ✓      | ✓                                   |
| `structurizr` | ✓      | ✓ DSL  | ✓ (для JSON — в `source.writePath`) |
| `kubernetes`  | ✓      | ✓      | —                                   |
| `compose`     | ✓      | ✓      | —                                   |
| `model-json`  | ✓      | ✓      | —                                   |

`model-json` хранит модель целиком, поэтому в таблицах ниже его нет.

## Элемент

| Поле             | PlantUML        | Structurizr                            | Kubernetes                         | Compose                         |
| ---------------- | --------------- | -------------------------------------- | ---------------------------------- | ------------------------------- |
| `name`           | ✓ псевдоним     | ✓ идентификатор                        | ✓ `metadata.name` / `aact.element` | ✓ ключ сервиса / `aact.element` |
| `label`          | ✓               | ✓                                      | ✓ `aact.label`                     | ✓ `aact.label`                  |
| `kind`           | ✓ имя макроса   | `Db` / `Queue` выводится из технологии | ✓ образ / `aact.kind`              | ✓ образ / `aact.kind`           |
| `external`       | ✓ `_Ext`        | ✓ тег `External` / `location`          | ✓ `Service` типа `ExternalName`    | читается из `aact.external`     |
| `description`    | ✓               | ✓                                      | ✓ `aact.description`               | ✓ `aact.description`            |
| `technology`     | ✓               | ✓                                      | ✓ образ / `aact.technology`        | ✓ образ / `aact.technology`     |
| `tags`           | ✓               | ✓                                      | ✓ `aact.tags`                      | ✓ `aact.tags`                   |
| `link`           | ✓               | ✓ `url`                                | ✓ `aact.link`                      | ✓ `aact.link`                   |
| `sprite`         | ✓               | —                                      | —                                  | —                               |
| `properties`     | ✓ `AddProperty` | ✓, сюда же `group` и `perspectives`    | —                                  | —                               |
| `sourceLocation` | только чтение   | только чтение                          | только чтение                      | только чтение                   |

Людей в Kubernetes и Compose нет: `generate` их не пишет и сообщает об этом.
Внешние системы в Compose — только AI-модели и provider-сервисы.

## Граница

| Поле            | PlantUML | Structurizr                                    | Kubernetes                       |
| --------------- | -------- | ---------------------------------------------- | -------------------------------- |
| `name`, `label` | ✓        | ✓                                              | ✓ namespace / `aact.*` аннотации |
| `kind`          | ✓        | `softwareSystem` или `container` с содержимым  | ✓ `aact.kind`                    |
| `description`   | ✓        | ✓                                              | ✓                                |
| `tags`, `link`  | ✓        | ✓                                              | ✓                                |
| `properties`    | ✓        | ✓                                              | —                                |
| вложенность     | ✓        | контейнеры внутри системы, остальное — `group` | namespace не вкладываются        |

В Compose границ нет.

## Связь

| Поле                        | PlantUML                        | Structurizr                 | Kubernetes                                            | Compose                                |
| --------------------------- | ------------------------------- | --------------------------- | ----------------------------------------------------- | -------------------------------------- |
| `to`                        | ✓                               | ✓                           | ✓ переменные окружения + `Service`, `aact.depends-on` | ✓ `depends_on`, `environment`, `links` |
| `description`, `technology` | ✓                               | ✓                           | —                                                     | —                                      |
| `tags`, `link`              | ✓                               | ✓                           | —                                                     | —                                      |
| `sprite`                    | ✓                               | —                           | —                                                     | —                                      |
| `properties`                | ✓                               | ✓                           | —                                                     | —                                      |
| `order`                     | читается (`$index`, `RelIndex`) | — (порядок живёт в `views`) | —                                                     | —                                      |

## Что не раскрывается

aact читает исходник, а не исполняет его. Обо всём перечисленном он
предупреждает, кроме последней строки.

| Формат      | Не раскрывается                                                                                              |
| ----------- | ------------------------------------------------------------------------------------------------------------ |
| PlantUML    | тела `!procedure` / `!function`, циклы, `!if`; `!include` по URL; обычные стрелки `a --> b` между элементами |
| Structurizr | `workspace extends`; селекторы `!element`, `!elements`, `!relationships`; узлы развёртывания                 |
| Kubernetes  | Helm; в Kustomize всё, кроме `resources`; Argo `Rollout` и другие чужие kinds                                |
| Compose     | `compose.override.yaml` без `overrides`                                                                      |
| Compose     | `.env` и `env_file`: переменная без значения по умолчанию не даёт связи (без предупреждения)                 |

Если на входе не осталось ни одного элемента, `aact check` завершается с
кодом `2`, а не сообщает, что нарушений нет.

Новый формат — папка `src/formats/<name>/` и строка в
`src/formats/registry.ts`; контракт проверяет `test/formats/registry.test.ts`.
