import pm from "picomatch";

/**
 * Naming-convention helpers for role detection.
 *
 * Rules historically identified container roles ("this is a repo",
 * "this is an ACL") through explicit tags only. Real-world C4
 * archives — especially legacy projects predating aact or
 * agent-generated diagrams — encode the same intent in **names**
 * (`user_repository`, `payment_adapter`, `*Gateway`). Adding
 * name-pattern detection lets rules pick up those implicit signals
 * without requiring an explicit tag pass.
 *
 * Patterns are picomatch globs with brace expansion:
 *
 *   "*_{repo,repository,storage,dao}"  → matches *_repo, *_repository, *_storage, *_dao
 *   "*{Repository,Storage,DAO}"        → PascalCase variants
 *   "user_repo"                        → exact match (case-insensitive)
 *
 * picomatch is the gold-standard glob matcher (used by Jest, Vitest,
 * Astro, fast-glob, chokidar — 5M+ projects). It handles edge cases
 * (escape, nested braces, empty alternatives) that a hand-rolled
 * implementation would miss. Already a transitive dep via vitest, so
 * promoting it to direct is near-zero cost.
 */

/**
 * Default name patterns for repository / data-access containers.
 * Each role word has to stand as its own word at the end of the name:
 * `_store` (snake), `-store` (kebab) or `Store` (camel / Pascal — the
 * capital is the word boundary, so these patterns are case-sensitive,
 * see `matchesAnyName`). `restore` or `datastore` is not a store.
 */
export const DEFAULT_REPO_NAME_PATTERNS: readonly string[] = Object.freeze([
  "*_{repo,repository,storage,dao,store}",
  "*-{repo,repository,storage,dao,store}",
  "*{Repo,Repository,Storage,DAO,Dao,Store}",
]);

/**
 * Default name patterns for Anti-corruption Layer containers —
 * wrappers / adapters / connectors around external systems.
 *
 * `client` is deliberately not a default: in C4 diagrams `web_client`,
 * `mobile-client` or `DesktopClient` are frontends, not translation
 * layers. Projects that name their ACLs `*_client` add the pattern
 * explicitly.
 */
export const DEFAULT_ACL_NAME_PATTERNS: readonly string[] = Object.freeze([
  "*_{adapter,wrapper,connector,integration}",
  "*-{adapter,wrapper,connector,integration}",
  "*{Adapter,Wrapper,Connector,Integration}",
]);

/**
 * Default name patterns for transactional-outbox relays — the process
 * that reads the outbox table next to the owning repo and publishes to
 * a broker.
 */
export const DEFAULT_RELAY_NAME_PATTERNS: readonly string[] = Object.freeze([
  "*_relay",
  "*-relay",
  "*Relay",
]);

const hasUppercase = (pattern: string): boolean => /[A-Z]/u.test(pattern);

// picomatch compiles a pattern on every `pm()` call; rules test every
// element against the same few patterns, so keep the compiled matchers.
const matchers = new Map<string, (name: string) => boolean>();
const matcherFor = (pattern: string): ((name: string) => boolean) => {
  let matcher = matchers.get(pattern);
  if (!matcher) {
    matcher = pm(pattern, { nocase: !hasUppercase(pattern) });
    matchers.set(pattern, matcher);
  }
  return matcher;
};

/**
 * Returns true if `name` matches any picomatch pattern in `patterns`.
 * Smart case: a pattern written in lowercase matches case-insensitively
 * (`user_repo` matches `User_Repo`); a pattern with an uppercase letter
 * matches case-sensitively, because the capital marks a camelCase word
 * boundary — `*Store` matches `OrderStore`, not `restore`. Compiled
 * matchers are cached per pattern.
 */
export const matchesAnyName = (
  name: string,
  patterns: readonly string[],
): boolean => patterns.some((p) => matcherFor(p)(name));
