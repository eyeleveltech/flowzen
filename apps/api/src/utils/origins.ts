/**
 * The origins allowed to call the app's own API from a browser, with the
 * session cookie. CORS_ORIGIN lists them (comma separated); without it, the
 * web app's own address. Never "any origin": that let any site a signed-in
 * person visited read their Flowzen data.
 *
 * The public API (/api/v1, /api/mcp) is not covered: it is called with keys,
 * not cookies, and sets its own headers.
 */
export const allowedOrigins = (): string[] => {
  const listed = process.env.CORS_ORIGIN?.split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  if (listed && listed.length) return listed;
  return [(process.env.NEXT_PUBLIC_APP_URL || process.env.APP_URL || 'http://localhost:3000').replace(/\/+$/, '')];
};
