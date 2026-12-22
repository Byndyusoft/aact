# Моделирование под aact

aact строит из вашего C4-as-code нормализованную модель и проверяет правила
по тому, что в ней «видит». Роли контейнеров — репозиторий, ACL, база — он
определяет по тегам и именам. Опишете их неверно — проверки будут врать.
Здесь — как описать архитектуру, чтобы правила срабатывали правильно.

## Что aact видит

Из `.puml` aact собирает граф: элементы, границы, связи. Посмотреть, что
именно распарсилось:

```bash
npx aact model          # человекочитаемо
npx aact model --json   # нормализованный граф для агентов / CI
```

Виды элементов: `Person`, `System`, `Container`, `ContainerDb`,
`ContainerQueue`, `Component`, `ComponentDb`, `ComponentQueue`. Базой данных
считается `ContainerDb` / `ComponentDb`. Внешние системы (`System_Ext`,
`Container_Ext` и т.д.) — это флаг `external`, а не отдельный вид: он покрывает
все `_Ext`-варианты одним полем.

## Роли — через тег или имя

Роль контейнера правило определяет двумя путями: явный тег `$tags="..."` **или**
имя по конвенции (запасной вариант для легаси- и AI-сгенерённых диаграмм без тегов).

| Роль            | Тег                   | Имя (запасной вариант)                                                                | Кто читает                                           |
| --------------- | --------------------- | ------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| Репозиторий     | `repo`, `relay`       | `*_repo`, `*_repository`, `*_storage`, `*_dao`, `*_store` (+ kebab-case и PascalCase) | `crud`, `dbPerService`                               |
| ACL             | `acl`                 | `*_adapter`, `*_wrapper`, `*_connector`, `*_integration` (+ kebab-case и PascalCase)  | `acl`, `apiGateway`                                  |
| База данных     | — (вид `ContainerDb`) | —                                                                                     | `crud`, `dbPerService` (внешние базы не проверяются) |
| Внешняя система | — (`System_Ext`)      | —                                                                                     | `acl`, `apiGateway`                                  |

Теги сравниваются без учёта регистра. Люди (`Person`) и внешние системы — не
наши сервисы: `acyclic`, `commonReuse`, `stableDependencies`, `crud` и
`dbPerService` их не учитывают.

Теги в PlantUML задаются через `$tags`, несколько — через `+`:

```plantuml
Container(orders_repo, "Orders Repo", $tags="repo+owner:orders-team")
```

## Разбор на минимальной модели

`npx aact init` кладёт такую же стартовую модель (с пояснительными комментариями) —
здесь та же модель без них (`architecture.puml`):

```plantuml
@startuml
!include https://raw.githubusercontent.com/plantuml-stdlib/C4-PlantUML/master/C4_Container.puml

System_Boundary(checkout, "Checkout") {
  Container(orders, "Orders Service")
  Container(orders_repo, "Orders Repo", "PostgreSQL driver")
  ContainerDb(orders_db, "Orders DB")
}

Rel(orders_repo, orders_db, "reads/writes", "PostgreSQL")
Rel(orders, orders_db, "reads orders", "PostgreSQL")
@enduml
```

Как диаграмма:

![Checkout: orders и orders_repo ходят в orders_db](assets/modeling/starter.svg)

Правила — **opt-in**: `aact check` запускает только те, что включены в
`aact.config.ts`. `npx aact init` выписывает `crud`, `dbPerService` и остальные
явно — на них и срабатывает:

`npx aact check` на этой модели (в файле от `aact init` номера строк больше
из-за комментариев):

```text
  architecture.puml:11:1  error  crud          orders: directly accesses database orders_db — add a repo or relay
                          ↳ database: orders_db: architecture.puml:7:3
  architecture.puml:7:3   error  dbPerService  orders_db: shared between orders, orders_repo — each database should have a single owner
                          ↳ accessor: orders: architecture.puml:11:1
                          ↳ accessor: orders_repo: architecture.puml:10:1


 ╭───────────────✗ check──────────────────╮
 │                                        │
 │  2 violations in 2 rules               │
 │  1 rule has auto-fix — run with --fix  │
 │                                        │
 ╰────────────────────────────────────────╯
```

Два нарушения:

- **crud** — `orders` ходит в `orders_db` напрямую (строка 11). Прямой доступ к
  БД разрешён только репозиториям.
- **dbPerService** — у `orders_db` два владельца: `orders` и `orders_repo`.

Обратите внимание: `orders_repo` распознан как репозиторий **без тега** — по
суффиксу `_repo`. Это и есть распознавание по имени из таблицы выше.

Оба нарушения чинятся одной правкой:

```bash
npx aact check --fix
```

aact перенаправляет `orders → orders_db` через уже существующий `orders_repo`
(новый контейнер не создаёт — переиспользует найденный по имени). После этого у
`orders_db` один владелец, прямого доступа из `orders` нет — оба правила
зелёные.

## Связь с системой целиком

У связи может не быть «адреса» внутри: `customer → shop`, хотя в `shop` есть
контейнеры. Для контекстной диаграммы это нормальная запись, и aact её проверяет:

- **Контейнер с компонентами** правила читают как обычный контейнер. `api → db`
  нарушает `crud`, даже если `api` расписан на компоненты. Исключение — внутри
  есть репозиторий (для `acl` — адаптер): связь может идти через него.
- **Компонент** получает роль своего контейнера: внутри репозитория или
  адаптера ещё один репозиторий или адаптер не нужен.
- **Система с контейнерами** проверяется так же, как система без них.
- **База с таблицами внутри** (`db = container "DB" { … }`) остаётся базой:
  `crud` и `dbPerService` проверяют обращения и к ней, и к таблицам. `--fix`
  такие связи не переписывает, только сообщает о них. В PlantUML у
  `Container_Boundary` нет технологии, поэтому база узнаётся по названию
  (`Orders DB`) или по `$tags="Database"`.
- **Связь на двух уровнях** (`shop → crm` и `shop.api → crm.web`) считается один
  раз, на нижнем. Исключение — цикл: если `shop ⇄ crm` нарисован между системами,
  а между их контейнерами цикла нет, `acyclic` сообщит о системах.
- **Связность (`cohesion`)** самого контейнера по таким связям не меряется: они
  ничего не говорят о том, как связаны его части. Для системы вокруг него они
  считаются как обычно.
- **Связи самих компонентов** `cohesion`, `commonReuse` и `stableDependencies`
  меряют на уровне компонентов: они оценивают границы такими, какими вы их
  нарисовали. Если перенести связь с контейнера на его компонент, их результат
  может измениться.

Если связь не говорит, какой именно ваш контейнер или компонент участвует, aact
подсказывает это строкой `model.relationsNotDetailed`. На код выхода она не
влияет: вложенный элемент стоит назвать, чтобы связь появилась и на диаграмме
контейнеров. Про внутренности **чужой** системы подсказки не будет: в C4 чужую
систему на диаграмме контейнеров показывают целиком, а связь с её контейнером
привязывает вас к тому, как она устроена.

Связь между родителем и его же частью (`shop → shop.api`) — ошибка: Structurizr
такую схему не загрузит, а aact отбросит связь с предупреждением.

## Связи: sync / async

`aact analyze` различает синхронные и асинхронные связи. Признак
берётся в таком порядке: явный тег `sync` / `async` на связи, иначе — подстрока в
поле technology, сверяемая со списками `analyze.syncTechnologies` /
`analyze.asyncTechnologies`.

Правило `acyclic` не учитывает связи с тегом `async` — так обратный вызов через
очередь не считается циклом. Ему важен только явный тег: technology (`Kafka`) на
него не влияет. Чтобы ловить и «пинг-понг» событий между сервисами, включите
`acyclic: { includeAsync: true }`. Учтите: если брокер нарисован узлом со
стрелками и к нему, и от него, цикл через брокер получит каждый сервис, который
и публикует, и читает. Остальные правила считают все связи одинаково.

```plantuml
Rel(orders, billing, "charge", $tags="async")
Rel(orders, billing, "charge", "Kafka")
```

Во втором случае `Kafka` попадёт в async, если `kafka` есть в
`analyze.asyncTechnologies`.

## Подстройка распознавания

Если в проекте другие конвенции именования или тегов — переопределите в
`aact.config.ts`. Опции читаются и для тегов, и для имён:

```ts
import { defineConfig } from "aact";

export default defineConfig({
  source: "./architecture.puml",
  rules: {
    crud: {
      repoTags: ["repo", "dao"],
      repoNamePatterns: ["*_store", "*Gateway"],
    },
    acl: { tag: "adapter", namePatterns: ["*_ext"] },
    dbPerService: { ownerNamePatterns: ["*_repo"] },
  },
});
```

## Дальше

- Зачем эти правила нужны — [patterns.md](../../patterns.md) и [ADRs/](../../ADRs).
- Что именно проверяет конкретное правило: `npx aact rule explain crud`.
