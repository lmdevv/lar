/** Rewrites an advertised media URL (such as `http://media.test/...`) onto the local test server. */
export const local = (baseUrl: string, url: string): string => {
  const parsed = new URL(url);

  return `${baseUrl}${parsed.pathname}${parsed.search}`;
};
