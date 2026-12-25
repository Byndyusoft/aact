import type { ElementKind } from "../../model";
import type { ParsedManifest } from "./types";

/**
 * Databases and queues that a widely used operator runs from a custom
 * resource. Such a resource names no image and no pod template, and its
 * Services exist only in the cluster, so both are listed here.
 */
export interface Operator {
  readonly kind: ElementKind;
  readonly technology: string;
  /** Services clients connect to, for a resource called `name`. */
  readonly services: (name: string) => readonly string[];
}

const postgres = (services: Operator["services"]): Operator => ({
  kind: "ContainerDb",
  technology: "PostgreSQL",
  services,
});

/** By API group and kind. */
const OPERATORS: Readonly<Record<string, Operator>> = {
  "postgresql.cnpg.io/Cluster": postgres((name) => [
    `${name}-rw`,
    `${name}-ro`,
    `${name}-r`,
  ]),
  "acid.zalan.do/postgresql": postgres((name) => [
    name,
    `${name}-repl`,
    `${name}-pooler`,
    `${name}-pooler-repl`,
  ]),
  "elasticsearch.k8s.elastic.co/Elasticsearch": {
    kind: "ContainerDb",
    technology: "Elasticsearch",
    services: (name) => [`${name}-es-http`],
  },
  "mongodbcommunity.mongodb.com/MongoDBCommunity": {
    kind: "ContainerDb",
    technology: "MongoDB",
    services: (name) => [`${name}-svc`],
  },
  "kafka.strimzi.io/Kafka": {
    kind: "ContainerQueue",
    technology: "Kafka",
    services: (name) => [`${name}-kafka-bootstrap`, `${name}-kafka-brokers`],
  },
  "rabbitmq.com/RabbitmqCluster": {
    kind: "ContainerQueue",
    technology: "RabbitMQ",
    services: (name) => [name],
  },
};

export const operatorOf = ({
  apiVersion,
  kind,
}: ParsedManifest): Operator | undefined => {
  const key = `${apiVersion.split("/")[0]}/${kind}`;
  return Object.hasOwn(OPERATORS, key) ? OPERATORS[key] : undefined;
};
