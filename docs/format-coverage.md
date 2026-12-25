# Что какой формат умеет хранить

Какие поля модели aact читает из формата и пишет в него. `✓` — поле
сохраняется, `—` — в формате ему нет места, остальное описано словами.

Чтение и запись:

| Формат        | Чтение | Запись | `check --fix`  |
| ------------- | ------ | ------ | -------------- |
| `plantuml`    | ✓      | ✓      | ✓              |
| `structurizr` | ✓      | ✓ DSL  | ✓ (только DSL) |
| `kubernetes`  | ✓      | ✓      | —              |
| `compose`     | ✓      | ✓      | —              |
| `model-json`  | ✓      | ✓      | —              |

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

| Поле                 | PlantUML | Structurizr                                    | Kubernetes                        |
| -------------------- | -------- | ---------------------------------------------- | --------------------------------- |
| `name`, `label`      | ✓        | ✓                                              | ✓ namespace / `aact.*` аннотации  |
| `kind`               | ✓        | `softwareSystem` или `container` с содержимым  | ✓ `aact.kind`                     |
| `description`        | ✓        | ✓                                              | ✓                                 |
| `technology`, `role` | ✓ ¹      | ✓                                              | —                                 |
| `tags`, `link`       | ✓        | ✓                                              | ✓                                 |
| `properties`         | ✓ ¹      | ✓                                              | —                                 |
| вложенность          | ✓        | контейнеры внутри системы, остальное — `group` | namespace не вкладываются         |
| `relations`          | ✓        | ✓                                              | пишутся, если контейнер развёрнут |

В Compose границ нет.

¹ У макросов `*_Boundary` для этого нет аргументов, поэтому границу с
технологией или ролью `generate` пишет элементом с телом:
`ContainerDb(orders, "Orders", "PostgreSQL") { … }`. Так же читается и
пишется `System_Ext(…) { … }`. Свойства такой границы идут в `AddProperty`,
у остальных границ, пустых и `Enterprise` они теряются, и `generate`
сообщает об этом.

В тегах PlantUML знак `+` — разделитель: внутри тега `generate` пишет вместо
него `_` и сообщает об этом.

Чего `generate` в PlantUML не покрывает:

- Текст вида `Rel(a, b)` или `%date()` внутри подписи. aact читает его
  обратно без изменений, но сам PlantUML его раскрывает: `%date()` станет
  датой, а на `Rel(…)` он может остановиться с ошибкой.
- Подпись с кодом `<U+0022>` как текстом: PlantUML нарисует кавычку.
- Кавычка `"` в `link`: PlantUML ломает на ней разметку ссылки.

## Связь

| Поле                        | PlantUML                        | Structurizr                 | Kubernetes                                            | Compose                                            |
| --------------------------- | ------------------------------- | --------------------------- | ----------------------------------------------------- | -------------------------------------------------- |
| `to`                        | ✓                               | ✓                           | ✓ переменные окружения + `Service`, `aact.depends-on` | ✓ `depends_on`, `links`, `environment`, `env_file` |
| `description`, `technology` | ✓                               | ✓                           | —                                                     | —                                                  |
| `tags`, `link`              | ✓                               | ✓                           | —                                                     | —                                                  |
| `sprite`                    | ✓                               | —                           | —                                                     | —                                                  |
| `properties`                | ✓                               | ✓                           | —                                                     | —                                                  |
| `order`                     | читается (`$index`, `RelIndex`) | — (порядок живёт в `views`) | —                                                     | —                                                  |

Что в Kubernetes и Compose не записать, `aact generate` перечисляет в `issues`:
описание, технологию, теги и ссылку связи (`relation-details-dropped`), имя
workspace без латинских букв и цифр в Compose (`workspace-name-dropped`).
Запятая внутри тега заменяется на `_` (`tags-renamed`).

## Что не раскрывается

Обо всём перечисленном aact предупреждает, кроме того, где сказано обратное.

| Формат      | Не раскрывается                                                                                                                                              |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| PlantUML    | `!include` по URL; обычные стрелки `a --> b` между элементами; вторая и следующие диаграммы файла                                                            |
| Structurizr | `workspace extends` по URL; узлы развёртывания, `!plugin` и `!script` (без предупреждения)                                                                   |
| Kubernetes  | Helm; в Kustomize — удалённые ресурсы, `helmCharts`, `replacements`, `vars`, внешние генераторы и трансформеры; ресурсы без контейнеров (без предупреждения) |
| Compose     | `compose.override.yaml` без `overrides`; переменные shell — вместо них берётся значение по умолчанию (без предупреждения)                                    |

Переменная Compose без значения и без значения по умолчанию остаётся в тексте
ссылкой, как написана: `${NAME}`. `network_mode`, `ipc` и `pid` вида
`service:x`, а также `volumes_from` связей не дают; предупреждения нет.

В `env` Kubernetes `$(NAME)` подставляется, если значение есть в манифестах: из
`value`, ConfigMap, Secret или `fieldRef` на `metadata.namespace`, метку или
аннотацию (`metadata.name` — только у `Pod`). `$(ORDERS_SERVICE_HOST)` и
`$(ORDERS_SERVICE_PORT)` указывают на Service `orders` того же namespace. Прочие
ссылки остаются как написаны.

Если на входе не осталось ни одного элемента, `aact check` завершается с
кодом `2`, а не сообщает, что нарушений нет.

Новый формат — папка `src/formats/<name>/` и строка в
`src/formats/registry.ts`; контракт проверяет `test/formats/registry.test.ts`.
