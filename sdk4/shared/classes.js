// Why a request failed: one class mapper for the
// `models` role's `hosts` counts and the `api` role's counts (API_40.md 37.3 item 2): a class is only ever added at the
// end, and a request counts in at most one, by the first row of the table that fits.
//
//   offline    no status, and the device had no network then (web: navigator.onLine false when it failed)
//   dns        no status, the name not resolved (a browser never says so: no_answer; Node's ENOTFOUND, EAI_AGAIN)
//   connect    no status and no connection (refused, reset, no route; Node's ECONNREFUSED, ECONNRESET, ...)
//   tls        no status, the TLS handshake or the certificate failed (Node's ERR_TLS_*, CERT_*)
//   timeout    no status when a bound ran out (28.3 item 6's, the web's own timer)
//   no_answer  no status, for another reason or one the platform does not give (a browser's TypeError while online)
//   http_3xx, http_403, http_404, http_429, http_4xx, http_503, http_5xx   the status (a refusal with a JSON error too)
//   cut        after a 2xx status, the body ended before its length (reset, closed early, 30 s of silence)
//   bad_body   a 2xx that is not what was asked, or a file whose SHA-256 is wrong at its end

/** 34.9.1's classes in the server's order (steering_40.json `telemetry.fail_keys`). */
export const FAIL_KEYS = Object.freeze(['offline', 'dns', 'connect', 'tls', 'timeout', 'no_answer', 'http_3xx', 'http_403', 'http_404', 'http_429',
  'http_4xx', 'http_503', 'http_5xx', 'cut', 'bad_body']);
/** The HTTP versions (`proto_keys`). */
export const PROTO_KEYS = Object.freeze(['h1', 'h2', 'h3']);

/** The class of an answer with a status that failed (a 2xx is not a failure: null). */
export function statusClass(status) {
  const s = Number(status);
  if (!Number.isInteger(s)) return 'no_answer';
  if (s < 200 || (s >= 300 && s < 400)) return 'http_3xx';
  if (s < 300) return null;
  if (s === 403) return 'http_403';
  if (s === 404) return 'http_404';
  if (s === 429) return 'http_429';
  if (s < 500) return 'http_4xx';
  if (s === 503) return 'http_503';
  return 'http_5xx';
}

const NODE_CODES = [
  ['dns', /^(ENOTFOUND|EAI_AGAIN|EAI_FAIL|EAI_NONAME|EAI_NODATA)$/],
  ['connect', /^(ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|ENETDOWN|EPIPE|ECONNABORTED|EADDRNOTAVAIL|UND_ERR_SOCKET|UND_ERR_CLOSED)$/],
  ['tls', /^(ERR_TLS_|ERR_SSL_|CERT_|UNABLE_TO_|SELF_SIGNED_|DEPTH_ZERO_|ERR_OSSL_)/],
  ['timeout', /^(ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|ESOCKETTIMEDOUT)$/],
];

/**
 * The class of a request that got no status: `e` the failure (fetch's TypeError, its `cause` in Node, the SDK's stall
 * `{ stall: true }` or a TimeoutError of its own bound), `online` the platform's word (web: navigator.onLine; Node:
 * null, it cannot tell).
 */
export function errorClass(e, online = defaultOnline()) {
  if (online === false) return 'offline';
  if (e && (e.stall || e.name === 'TimeoutError')) return 'timeout';
  for (let x = e, i = 0; x && i < 4; x = x.cause, i++) {
    const code = typeof x.code === 'string' ? x.code : '';
    for (const [cls, re] of NODE_CODES) if (code && re.test(code)) return cls;
    const msg = String(x.message || '');
    if (/certificate|TLS|SSL/i.test(msg) && !/redirect/i.test(msg)) return 'tls';
  }
  return 'no_answer';
}

function defaultOnline() {
  try {
    const n = globalThis.navigator;
    if (n && typeof n.onLine === 'boolean' && typeof globalThis.process === 'undefined') return n.onLine;
  } catch (_) { /* none */ }
  return null;
}

/** 34.9.1 item 4: the HTTP version a platform's word names (`nextHopProtocol`), or null when it names none. */
export function protoOf(name) {
  const p = String(name || '').toLowerCase();
  if (p === 'http/1.0' || p === 'http/1.1') return 'h1';
  if (p === 'h2') return 'h2';
  if (p === 'h3' || p.startsWith('h3-')) return 'h3';
  return null;
}
