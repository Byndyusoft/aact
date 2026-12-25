/**
 * Which hosts an environment variable points at. Compose and Kubernetes
 * wire services together through variables (`DATABASE_URL`,
 * `KAFKA_BROKERS`, `ORDERS_HOST`), so this is where most of the real
 * dependencies are written.
 *
 * The caller matches hosts against the services it knows, so an unknown
 * host is simply not a relation.
 */

/** Variables naming who may call the service, or how it is seen from
 *  outside: the arrow would point the wrong way. */
const REVERSE_VAR_RE =
  /(?:^|_)(?:ORIGINS?|CORS|CALLBACK|REDIRECT|WEBHOOK|ALLOWED|TRUSTED|NO_PROXY|ADVERTISED|LISTENERS?)(?:_|$)/iu;

/** `POSTGRES_IMAGE=postgres:16` looks like `host:port` but is not; a URL
 *  is one under any name (`IMAGE_SERVICE_URL=http://image-service`). */
const IMAGE_VAR_RE = /(?:^|_)(?:IMAGE|TAG|VERSION)(?:_|$)/iu;

/** What is left of `ORDERS_URL` after the name of the service. */
const ADDRESS_WORDS =
  "HOST HOSTS HOSTNAME URL URLS URI ENDPOINT SERVICE SVC SERVER SERVERS ADDR ADDRESS BROKER BROKERS NODES DSN GRPC";
const ADDRESS_RE = new RegExp(
  `^_(?:${ADDRESS_WORDS.replaceAll(" ", "|")})$`,
  "iu",
);

/** A bare word counts as a host only when the name says so. */
const HOST_VAR_RE =
  /(?:^|_)(?:HOST|HOSTS|HOSTNAME|URL|URI|ENDPOINT|SERVICE|SVC|SERVER|SERVERS|ADDR(?:ESS)?|BROKER|BROKERS|NODES)$/iu;

const HOST = String.raw`[\w-]+(?:\.[\w-]+)*`;
/** `scheme://user:pass@host:port/path`, `jdbc:` prefix allowed. */
const URL_RE = /^(?:jdbc:)?[a-z][\w+.-]*:\/\/([^/?#;]*)/iu;
/** A variable nobody gave a value: `$P`, `${P}`, or `$(P)` in Kubernetes. */
const VARIABLE = String.raw`\$(?:\w+|\{\w+\}|\([^()]*\))`;
const PORT_RE = new RegExp(String.raw`:(?:\d|${VARIABLE})*$`, "u");
const HOST_PORT_RE = new RegExp(
  String.raw`^(${HOST}):(?:\d{2,5}|(${VARIABLE}))(?:/.*)?$`,
  "u",
);
/** `db:${DB_PORT}` holds an address, `postgres:${PG_VERSION}` an image. */
const PORT_NAME_RE = /(?:[^a-z]port(?![a-z]))|(?:port\W*$)/iu;
const BARE_RE = new RegExp(String.raw`^${HOST}$`, "u");
/** ADO.NET / libpq (`Host=db;Port=5432`) and Go MySQL (`@tcp(db:3306)`). */
const KEY_VALUE_RE = new RegExp(
  String.raw`(?:^|[;\s])(?:host|server|data source)\s*=\s*(?:tcp:)?(${HOST})`,
  "iu",
);
const GO_DSN_RE = new RegExp(String.raw`@tcp\((${HOST})`, "u");

const hostOf = (
  item: string,
  bareAllowed: boolean,
  isUrlList: boolean,
): string | undefined => {
  const authority = URL_RE.exec(item)?.[1];
  if (authority !== undefined) {
    const host = authority.slice(authority.lastIndexOf("@") + 1);
    return host.replace(PORT_RE, "") || undefined;
  }
  const direct = HOST_PORT_RE.exec(item);
  if (direct) {
    const [, host, variable] = direct;
    return !variable || isUrlList || PORT_NAME_RE.test(variable)
      ? host
      : undefined;
  }
  return bareAllowed && BARE_RE.test(item) ? item : undefined;
};

const envKey = (text: string): string =>
  text.toUpperCase().replaceAll(/[^A-Z0-9]+/gu, "_");

/** `WEBHOOK_GATEWAY_URL` is the address of `webhook-gateway-svc`, not a
 *  webhook setting: the service's name and a word for an address. */
const isNamedAfter = (variable: string, host: string): boolean => {
  const service = host.split(".")[0];
  const key = envKey(variable);
  return [service, service.replace(/-(?:svc|service)$/iu, "")].some((name) => {
    const prefix = envKey(name);
    return key.startsWith(prefix) && ADDRESS_RE.test(key.slice(prefix.length));
  });
};

/**
 * Hosts `value` refers to. A URL or `host:port` counts whatever the
 * variable is called; a bare name only under `*_HOST`, `*_URL` and the
 * like. Lists (`kafka-1:9092,kafka-2:9092`) give one host per entry.
 */
export const hostsInEnvVar = (
  name: string,
  value: string,
): readonly string[] => {
  const connection = KEY_VALUE_RE.exec(value) ?? GO_DSN_RE.exec(value);
  const bareAllowed = HOST_VAR_RE.test(name);
  const isImage = IMAGE_VAR_RE.test(name);
  // `mongodb://m1:$P,m2:$P/db`: the scheme is that of every entry.
  const isUrlList = URL_RE.test(value.trim());
  const hosts = connection
    ? [connection[1]]
    : value
        .split(",")
        .map((item) => item.trim())
        .map((item) => ({ item, host: hostOf(item, bareAllowed, isUrlList) }))
        .filter(
          ({ item, host }) =>
            host !== undefined &&
            (!isImage || URL_RE.test(item) || isNamedAfter(name, host)),
        )
        .map(({ host }) => host!);
  const isReverse = REVERSE_VAR_RE.test(name);
  return [...new Set(hosts)].filter(
    (host) => !isReverse || isNamedAfter(name, host),
  );
};
