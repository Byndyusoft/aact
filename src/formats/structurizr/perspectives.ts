/**
 * Whether `key` holds the value or the url of a perspective that `props`
 * has (`perspective.Security.url`), not a perspective of its own.
 */
export const isPerspectiveDetail = (
  props: Readonly<Record<string, string>>,
  key: string,
): boolean => {
  const owner = /^(perspective\..+)\.(?:value|url)$/s.exec(key)?.[1];
  return owner !== undefined && owner in props;
};
