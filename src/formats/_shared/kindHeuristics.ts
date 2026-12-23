import type { Boundary, ElementKind } from "../../model";

/**
 * Эвристика kind по `technology` / `name` для форматов без явного C4 macro
 * (Structurizr). Database/Queue detection.
 *
 * Stryker disable next-line — массивы технологий статичные, проверяемые
 * через includes — мутации замены строк observationally equivalent на
 * realistic input'ах.
 */

const DATABASE_TECHS: readonly string[] = Object.freeze([
  "postgresql",
  "postgres",
  "mysql",
  "mariadb",
  "mongodb",
  "mongo",
  "redis",
  "elasticsearch",
  "dynamodb",
  "cassandra",
  "sqlite",
  "oracle",
  "sqlserver",
  "mssql",
  "clickhouse",
  "snowflake",
  "bigquery",
  "database",
  "db",
  "sql server",
  "cosmosdb",
]);

const QUEUE_TECHS: readonly string[] = Object.freeze([
  "kafka",
  "rabbitmq",
  "rabbit",
  "nats",
  "sqs",
  "sns",
  "amqp",
  "activemq",
  "pulsar",
  "kinesis",
  "redpanda",
  "eventbridge",
  "servicebus",
  "service bus",
  "event hubs",
  "pubsub",
  "pub sub",
]);

/** Structurizr idiom: `tags "Database"` paired with a cylinder style,
 * `tags "Queue"` / `"Message Bus"` with a pipe style. Compared
 * case-insensitively against whole tags. */
const DATABASE_TAGS: ReadonlySet<string> = new Set(["database"]);
const QUEUE_TAGS: ReadonlySet<string> = new Set([
  "queue",
  "message queue",
  "message bus",
]);

/**
 * Lower-case `text`, split it into letter runs and re-join them with
 * single spaces, padded at both ends — `"Java/JDBC"` → `" java jdbc "`,
 * `"PostgreSQL 15"` → `" postgresql "`. Patterns then match whole
 * words only, so `db` no longer fires inside `jdbc`.
 */
const words = (text: string): string => {
  const parts = text
    .toLowerCase()
    .split(/[^a-z]+/u)
    .filter(Boolean);
  return ` ${parts.join(" ")} `;
};

/** `PostgreSQL client`, `Kafka consumer`: talks to a store, is not one. */
const USER_OF_A_STORE: ReadonlySet<string> = new Set(
  "client clients consumer consumers driver exporter listener producer producers publisher sdk subscriber worker".split(
    " ",
  ),
);

/** `Oracle DB client`: the store's name goes on after its first word. */
const STORE_NAME_ENDS: ReadonlySet<string> = new Set([
  "database",
  "db",
  "streams",
]);

const isUserOfStore = (store: string, following: string): boolean => {
  // Kafka Streams is a library; Redis and RabbitMQ Streams are the store.
  if (store === "kafka" && following.startsWith("streams ")) return true;
  const next = following.split(" ").find((word) => !STORE_NAME_ENDS.has(word));
  return next !== undefined && USER_OF_A_STORE.has(next);
};

const matchesAny = (text: string, patterns: readonly string[]): boolean => {
  // A list is read item by item: `Node.js, Kafka`; `Pub & Sub` is one item.
  const items = text.replaceAll(/\bpub\s*[&+]\s*sub\b/giu, "pub sub");
  return items.split(/[,;|+&]/u).some((item) => {
    const padded = words(item);
    return patterns.some((p) => {
      const at = padded.indexOf(` ${p} `);
      if (at === -1) return false;
      return !isUserOfStore(p, padded.slice(at + p.length + 2));
    });
  });
};

const hasTag = (
  tags: readonly string[] | undefined,
  wanted: ReadonlySet<string>,
): boolean => (tags ?? []).some((t) => wanted.has(t.trim().toLowerCase()));

/**
 * Определить kind по tags / technology / name. Database/Queue heuristic.
 * Defaults to "Container" для unknown. Используется Structurizr loader'ом.
 *
 * Order: an explicit tag wins, then a whole-word technology match, then
 * the name suffix.
 */
export const inferKindFromTechnology = (
  technology?: string,
  name?: string,
  tags?: readonly string[],
): ElementKind => {
  const tech = technology ?? "";
  const nameLower = name?.toLowerCase() ?? "";

  if (hasTag(tags, DATABASE_TAGS)) return "ContainerDb";
  if (hasTag(tags, QUEUE_TAGS)) return "ContainerQueue";
  if (matchesAny(tech, DATABASE_TECHS)) return "ContainerDb";
  if (matchesAny(tech, QUEUE_TECHS)) return "ContainerQueue";

  // Name-based fallback — "Orders DB" / "user_db" / "events queue"
  if (
    nameLower.endsWith(" db") ||
    nameLower.endsWith("_db") ||
    nameLower.endsWith("-db") ||
    nameLower.endsWith("database")
  ) {
    return "ContainerDb";
  }
  if (
    nameLower.endsWith(" queue") ||
    nameLower.endsWith("_queue") ||
    nameLower.endsWith("-queue") ||
    nameLower.endsWith(" topic") ||
    nameLower.endsWith("_topic")
  ) {
    return "ContainerQueue";
  }

  return "Container";
};

/** The same for a container with nested elements, which is a `Boundary`. */
export const inferBoundaryRole = (
  technology?: string,
  name?: string,
  tags?: readonly string[],
): Boundary["role"] => {
  const kind = inferKindFromTechnology(technology, name, tags);
  if (kind === "ContainerDb") return "database";
  return kind === "ContainerQueue" ? "queue" : undefined;
};

/** The role of a `Container_Boundary`, which has no technology to tell it. */
export const boundaryRoleByName = (
  label: string,
  name: string,
  tags: readonly string[],
): Boundary["role"] =>
  inferBoundaryRole(undefined, label, tags) ??
  inferBoundaryRole(undefined, name, tags);

/** What a boundary keeps of the container it is: see `Boundary.role`. */
export const storeFields = (
  technology: string | undefined,
  label: string,
  tags: readonly string[],
): Pick<Boundary, "role" | "technology"> => {
  const role = inferBoundaryRole(technology, label, tags);
  return { ...(role ? { role } : {}), ...(technology ? { technology } : {}) };
};

/**
 * Component-level twin of `inferKindFromTechnology`: the same tag /
 * technology / name heuristic, mapped onto `ComponentDb` /
 * `ComponentQueue`. Both Structurizr loaders (DSL and JSON) use it, so
 * a component tagged `Database` gets the same kind from either source.
 */
export const inferComponentKind = (
  technology?: string,
  name?: string,
  tags?: readonly string[],
): ElementKind => {
  const inferred = inferKindFromTechnology(technology, name, tags);
  if (inferred === "ContainerDb") return "ComponentDb";
  if (inferred === "ContainerQueue") return "ComponentQueue";
  return "Component";
};
