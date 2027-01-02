/**
 * A query's arguments, or `"skip"` to wait while there are none, as `usePlatformQuery` takes them
 * spread: `usePlatformQuery(platform.movies.titles.search, ...orSkip(typed ? { query } : null))`.
 */
export const orSkip = <Args>(args: Args | null): readonly [Args] | readonly ["skip"] =>
  args === null ? ["skip"] : [args];
