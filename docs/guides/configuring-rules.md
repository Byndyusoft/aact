# Настройка правил в конфиге

Встроенные правила — **opt-in**: если есть `aact.config.ts`, `aact check`
запускает только те, что вы явно в нём перечислили. Конфиг без ключа `rules` или
с пустым `rules: {}` не включает ни одного встроенного правила — `check`
завершается с `No violations found.` и кодом `0`, но предупреждает
`config.noRulesEnabled`: ничего не проверено. Так конфиг всегда показывает,
что именно применяется, без невидимых дефолтов.

Что запускается в зависимости от того, есть ли конфиг:

| Запуск                                              | Какие правила работают                                  |
| --------------------------------------------------- | ------------------------------------------------------- |
| `aact check` с `aact.config.ts`                     | перечисленные в `rules` + `customRules` (кроме `false`) |
| `aact check architecture.puml` с `aact.config.ts`   | то же; позиционный аргумент заменяет только `source`    |
| `aact check architecture.puml` без `aact.config.ts` | все встроенные правила с опциями по умолчанию           |
| `aact check` без `aact.config.ts` и без аргумента   | ничего: ошибка `No aact config found`, код `2`          |

## Включить, выключить, посмотреть

Правило в `rules` — это `true` (включить с дефолтами), объект опций (включить с
настройкой) или `false` (явно выключить). Не перечислили — значит выключено.

```ts
import { defineConfig } from "aact";

export default defineConfig({
  source: "./architecture.puml",
  rules: {
    crud: { repoTags: ["repo", "dao"] }, // включено, с опциями
    acl: true, // включено, дефолты
    dbPerService: true,
    acyclic: false, // выключено явно
    // apiGateway, cohesion, stableDependencies, commonReuse
    // не перечислены — значит не работают
  },
});
```

Итоговый набор всегда виден через `aact rule list`:

```text
Built-in
  ●  acl                 Containers calling external systems must be tagged as ACL (Anti-corruption Layer) [fix]
  ○  acyclic             Dependency graph between our containers must be acyclic (no cycles); async relations and people / external systems don't count
  ○  apiGateway          ACL containers calling external systems must route through an API Gateway
  ●  crud                Direct database access only through repo/relay containers; repos must access databases only [fix]
  ●  dbPerService        Each database container must have a single owner (one repo/relay per DB) [fix]
  ○  cohesion            Each boundary should be more cohesive than coupled; parent boundaries less cohesive than inner ones
  ○  stableDependencies  Dependencies should point toward more stable containers (instability calculation)
  ○  commonReuse         Consumers using part of a boundary's public surface should use all of it

3/8 rules enabled · ● enabled · ○ disabled
```

`npx aact init` сразу выписывает все встроенные правила явно — так что после `init`
конфиг уже самодокументирован, останется убрать ненужное.

## Опции правил

Часть правил настраивается — передайте объект вместо `true`. Что значат теги и
имена — в гайде [Моделирование под aact](./modeling.md).

| Правило                                         | Опции (дефолт)                                                                                                               |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `crud`                                          | `repoTags` (`["repo","relay"]`), `repoNamePatterns` (по умолчанию ловит `*Repository`/`*Storage`/`*DAO`/`*Store` — см. ниже) |
| `acl`                                           | `tag` (`"acl"`), `namePatterns` (по умолчанию `*Adapter`/`*Wrapper`/`*Connector`/… — см. ниже)                               |
| `apiGateway`                                    | `aclTag` (`"acl"`), `gatewayPattern` (`/gateway/i`), `aclNamePatterns` (дефолты как у `acl`)                                 |
| `dbPerService`                                  | `ownerTags` (`["repo","relay"]`), `ownerNamePatterns` (дефолты как у `crud`)                                                 |
| `acyclic`                                       | `includeAsync` (`false`) — учитывать и связи с тегом `async`                                                                 |
| `cohesion`, `stableDependencies`, `commonReuse` | без опций                                                                                                                    |

```ts
rules: {
  // у вас репозитории зовутся иначе — переопределите теги и имена
  crud: { repoTags: ["repo", "dao"], repoNamePatterns: ["*_store", "*Gateway"] },
  acl: { tag: "adapter", namePatterns: ["*_ext"] },
  apiGateway: { gatewayPattern: /gw|edge/i },
  dbPerService: { ownerNamePatterns: ["*_repo"] },
}
```

`defineConfig` дженерик: TypeScript подсказывает имена правил и форму их опций
прямо в `rules: { crud: { ←tab } }`. Подробности по конкретному правилу —
`npx aact rule explain crud` или [справочник правил](../reference/rules/).

### Определение роли по имени

`crud` / `dbPerService` / `acl` / `apiGateway` определяют роль контейнера
(репозиторий, ACL, gateway) двумя путями — срабатывает **любой**:

1. **тег** (`repoTags` / `acl.tag` / `ownerTags`), либо
2. **имя** контейнера (его alias, не label) по `*NamePatterns`.

Теги ролей сравниваются **без учёта регистра** во всех правилах (`$tags="Repo"` = `repo`, `$tags="ACL"` = `acl`).
Имя-паттерны — это **picomatch-globs с brace-expansion** и «умным» регистром:
паттерн в нижнем регистре матчится **регистронезависимо**, а паттерн с
заглавной буквой — **с учётом регистра** (заглавная отмечает границу слова в
camelCase):

- `*_{repo,repository,dao,store}` → `user_repo`, `Order_Repository`
- `*{Repository,Storage,DAO}` → `UserRepository`, `OrderStorage`, но не `userrepository`

**Дефолты уже включены** — даже без тегов и без конфига `crud` / `dbPerService`
распознают `*Repo` / `*Repository` / `*Storage` / `*DAO` / `*Store` (и
snake_case / kebab-case-варианты: `*_store`, `*-store`; `restore` репозиторием
не считается), а `acl` / `apiGateway` — `*Adapter` / `*Wrapper` / `*Connector` /
`*Integration`. `*Client` в дефолтах нет: `web_client` и `mobile-client` в C4
обычно фронтенды, а не ACL — добавьте паттерн явно, если ваши ACL так
называются. Relay распознаётся по `*_relay` / `*-relay` / `*Relay`, пока
`relay` есть среди `repoTags` / `ownerTags`. Так роли видны в legacy- и
AI-сгенерённых диаграммах без явной разметки тегами.

Под свои конвенции — **переопределите** (значение **заменяет дефолт целиком**,
не дополняет; включите нужные паттерны явно):

```ts
crud: { repoNamePatterns: ["*_{store,gateway}", "*Repo"] },
acl:  { namePatterns: ["*_ext", "*{Acl,Facade}"] },
```

## Свои правила

Кастомные правила подключаются через `customRules` и **авто-включаются** (их
регистрация и есть opt-in). Как их писать — в гайде
[Свои правила](./custom-rules.md).

## Метрики: блок `analyze`

`aact analyze` настраивается отдельным блоком (на правила он не влияет):

```ts
analyze: {
  // подстроки в technology, по которым связь считается sync / async,
  // когда на ней нет явного тега sync/async
  syncTechnologies: ["rest", "http", "grpc"],
  asyncTechnologies: ["kafka", "rabbitmq"],
  // что исключить из hotspot-рейтингов (структурные метрики — по всему графу)
  exclude: { tags: ["legacy"], namePatterns: ["*_proxy"] },
  topN: 10, // размер списка hotspot'ов (дефолт 5)
}
```

## Дальше

- Что значат теги/имена, которые читают правила — [Моделирование под aact](./modeling.md).
- Полный список правил с обоснованием и примерами — [справочник](../reference/rules/).
