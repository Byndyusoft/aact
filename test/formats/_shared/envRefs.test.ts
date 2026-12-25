import { hostsInEnvVar } from "../../../src/formats/_shared/envRefs";
import { interpolate } from "../../../src/formats/_shared/interpolate";

describe("hostsInEnvVar", () => {
  it.each([
    [
      "DATABASE_URL",
      "postgresql://user:p@ss@orders-db:5432/orders",
      ["orders-db"],
    ],
    ["DSN", "postgres://orders-db/orders", ["orders-db"]],
    [
      "SPRING_DATASOURCE",
      "jdbc:postgresql://orders-db:5432/orders",
      ["orders-db"],
    ],
    ["MSSQL", "jdbc:sqlserver://sql:1433;database=x", ["sql"]],
    ["KAFKA_BOOTSTRAP", "kafka-1:9092, kafka-2:9092", ["kafka-1", "kafka-2"]],
    ["MONGO", "mongodb://m1:27017,m2:27017/db?replicaSet=rs", ["m1", "m2"]],
    ["ConnectionStrings__Main", "Host=pg;Port=5432;Database=x", ["pg"]],
    ["ConnectionStrings__Sql", "Server=tcp:sql,1433;Database=x", ["sql"]],
    ["MYSQL_DSN", "root:secret@tcp(mysql:3306)/app", ["mysql"]],
    ["REDIS_HOST", "redis", ["redis"]],
    // The port is a variable without a value.
    ["DATABASE_URL", "postgres://u:p@db:${DB_PORT}/app", ["db"]],
    ["Q_URL", "http://q:$P", ["q"]],
    ["Q_URL", "http://q:$(P)/x", ["q"]],
    ["REDIS_ADDR", "cache:${REDIS_PORT}", ["cache"]],
    ["REDIS_ADDR", "cache:$(REDIS_SERVICE_PORT_TCP)/0", ["cache"]],
    ["REDIS_ADDR", "cache:$REDISPORT", ["cache"]],
    ["MONGO", "mongodb://m1:$P,m2:$P/db", ["m1", "m2"]],
    [
      "ORDERS_SVC",
      "orders.shop.svc.cluster.local",
      ["orders.shop.svc.cluster.local"],
    ],
  ])("%s=%s", (name, value, expected) => {
    expect(hostsInEnvVar(name, value)).toEqual(expected);
  });

  it.each([
    // The arrow would point the wrong way.
    ["CORS_ORIGIN", "http://web:3000"],
    ["ALLOWED_HOSTS", "web"],
    ["OAUTH_CALLBACK_URL", "http://web:3000/cb"],
    ["KAFKA_ADVERTISED_LISTENERS", "PLAINTEXT://kafka:9092"],
    ["NO_PROXY", "orders"],
    // Not a host.
    ["POSTGRES_IMAGE", "postgres:16"],
    ["DB", "postgres:${PG_VERSION}"],
    ["DB", "postgres:$(TAG)"],
    ["EXPORTER", "node-exporter:${NODE_EXPORTER_VERSION}"],
    ["POSTGRES_DB", "orders"],
    ["LOG_LEVEL", "info"],
    ["DATABASE_URL", ""],
  ])("%s=%s is not a dependency", (name, value) => {
    expect(hostsInEnvVar(name, value)).toEqual([]);
  });
});

describe("interpolate", () => {
  it.each([
    ["${REG:-docker.io}/postgres:${V-16}", "docker.io/postgres:16"],
    ["${A:-${B:-x}}", "x"],
    ["app:${TAG:?set it}", "app:${TAG}"],
    ["app${SUFFIX:+-debug}", "app"],
    ["app:${TAG}", "app:${TAG}"],
    ["$PLAIN", "$PLAIN"],
  ])("%s → %s", (input, expected) => {
    expect(interpolate(input)).toBe(expected);
  });
});
