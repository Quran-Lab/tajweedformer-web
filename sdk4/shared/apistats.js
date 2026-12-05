// API calls as learners see them: which route a request of the
// `api` role is (37.2), and the buckets of its times (37.3 item 3, 37.5 item 4). Replayed by test/v4/api_counts.test.mjs
// against vectors/api_40.json `routes` and `buckets`.

/** 37.2: the routes, in the server's order. */
export const API_ROUTES = Object.freeze(['config', 'challenge', 'attest', 'assert', 'register', 'lease', 'events', 'issues', 'sharing']);
/** 37.3 item 3: total_ms and connect_ms, 9 counts: under 50, each bound up to the next, then 5000 or more. */
export const TOTAL_MS_BOUNDS = Object.freeze([50, 100, 200, 300, 500, 1000, 2000, 5000]);
/** 37.5 item 4: ready, 9 counts (seconds). */
export const READY_S_BOUNDS = Object.freeze([1, 2, 5, 10, 30, 60, 120, 300]);
/** 37.4: at most 12 (host, route) a UTC day, 4 (to, why) per entry. */
export const API_MAX = 12;
export const API_MOVES_MAX = 4;

/** A time's bucket: a time equal to a bound goes in the bucket above it. */
export function bucketOf(v, bounds) {
  const i = bounds.findIndex((b) => v < b);
  return i < 0 ? bounds.length : i;
}

/** 37.2: the route of a request (its method and path, with or without the query), or null: not counted. */
export function apiRouteOf(method, path) {
  const m = String(method || 'GET').toUpperCase();
  const p = String(path).split('?')[0];
  if (p === '/v1/config' && m === 'GET') return 'config';
  if (p === '/v1/attest/challenge' && m === 'GET') return 'challenge';
  if (p === '/v1/attest' && m === 'POST') return 'attest';
  if (p === '/v1/attest/assert' && m === 'POST') return 'assert';
  if (p === '/v1/register' && m === 'POST') return 'register';
  if (p === '/v1/model-key' && m === 'POST') return 'lease';
  if (p === '/v1/events' && m === 'POST') return 'events';
  if (p === '/v1/issues' && m === 'POST') return 'issues';
  for (const s of ['/v1/uploads', '/v1/contributions']) if (p === s || p.startsWith(s + '/')) return 'sharing';
  return null;
}
