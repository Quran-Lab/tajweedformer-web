// Quran Lab's hosts and failover. One module for every
// part of the web SDK that talks to Quran Lab: the npm wrapper (the loader's hosts), the hosted loader (the frame's
// hosts, the origin check), the frame's Worker and the Node path (the API, the model files, the engine files).
//
//   28.1  ROLES and the allow-list (hostAllowed)
//   28.2  roleList: a signed config's `endpoints` reorders, disables and adds hosts of the allow-list (at most 8 per
//         role), only while that config is in force; web_frame is never taken from a config
//   28.3  Role: the sticky host P, the order (P first, the probe back to the first host after 30 minutes), and
//         Endpoints.request: one request across the hosts, each answer read as taken, refused, slow_down (a 429: no
//         other host is asked) or unreachable (the next host at once)
//   28.12 (4.0.5) the hedged connect: fetch does not show the connect, so a host is never cut for being slow. While the
//         request has no status, each 10 s since the last start the next host starts beside it: the request itself for
//         the models and web_frame roles and the four safe GETs; a GET /v1/health for every other api route, the
//         request moving there only once that answers 2xx. A budget of 30 s (or 10 s after the last start) ends it
//   28.4  baseOf: a lease's base on any allowed host; its path is fetched through the models order
//   28.7  diagnose(): the host each role asks first, and the last request whose first host was unreachable
//   share/adopt: on the web one page has more than one endpoint set (the frame's Worker, the host page's sharing
//         link); they keep one sticky host per role for the page by telling each other P (28.3: P is kept for the page
//         load), so a host one part of the page found unreachable is not waited for again by another part
//
//   37    (4.0.5) every request of the `api` role, each host asked, counted when it ends (onApiRequest, onApiMove): its
//         route, its class (34.9.1's mapper), its time to the whole answer (read here, within the API's bound), and
//         the platform's word on its connection and version (timings: the frame Worker's collector)
//
// A test build may replace a role's hosts (the SDK's test seams): `hosts` names them and `origins` says where each
// is served (http://127.0.0.1:<port> for a local stand-in). A released build uses the built-in lists, over https.
import { apiRouteOf } from './apistats.js';
import { errorClass, statusClass } from './classes.js';
import { isRejected, hop as makeHop } from './checks.js';

// 28.1: the first hosts, then the backup hosts, in this order; a later name never moves an earlier one
export const ROLES = Object.freeze({
  api: Object.freeze(['api.quranlab.ai', 'api-b.tajweedformer.com', 'api-g.tajweedformer.com', 'api-a.tajweedformer.com']),
  models: Object.freeze(['cdn.quranlab.ai', 'cdn-b.tajweedformer.com', 'cdn-g.tajweedformer.com', 'cdn-a.tajweedformer.com']),
  web_frame: Object.freeze(['web.quranlab.ai', 'web2.quranlab.ai', 'web-b.tajweedformer.com', 'web-g.tajweedformer.com', 'web-a.tajweedformer.com']),
});
/** The roles a signed config may change (28.2). */
export const CONFIG_ROLES = Object.freeze(['api', 'models']);
/** The roles whose P the parts of one page share (Endpoints.share): the frame is the page's own (28.6). */
export const SHARED_ROLES = CONFIG_ROLES;
export const SUFFIXES = Object.freeze(['quranlab.ai', 'tajweedformer.com', 'quran-lab.com']);
/** Entries per role in a config's endpoints; a longer list is refused whole (28.2). */
export const MAX_CONFIG_HOSTS = 8;
/** 28.12 item 2 (4.0.5): HEDGE_S where the platform cannot see the connect (a browser's and Node's fetch): the next host
 * starts after this long without a status since the last start. Until 4.0.5 it was 28.3 item 6's bound, which cut the
 * host; nothing is cut for it now. */
export const HEAD_MS = 10_000;
/** 28.12 item 6: BUDGET_S. No host starts and none waits for its status past this from the request's start, or past
 * HEAD_MS after the last host's start when that is later (40 s with four hosts). */
export const BUDGET_MS = 30_000;
/** 28.12 item 4: the api routes sent at once to each host started (safe to send twice); every other api route moves to
 * a host only after its health probe answers 2xx. */
export const SAFE_GETS = Object.freeze(['/v1/config', '/v1/attest/challenge', '/v1/sdk/latest', '/v1/origin-check']);
/** 28.12 item 13: NO_PROGRESS_S, a model file's time without a new byte across its requests. */
export const NO_PROGRESS_MS = 60_000;
/** 28.12 item 4, 28.9 item 1: the health probe's path, served by every api host. */
export const HEALTH_PATH = '/v1/health';
/** 24.3 (28.12, contract 4774a27): the report's reason of a request that got no HTTP answer at all: `connect_timeout`
 * when its first host had no status by the hedge or the budget (where the connect cannot be seen, no status is no
 * connection), else `network`. Both are no answer: needs_connection with nothing on the device (24.4 rule 1), and a
 * silent one is not reported. */
export function noStatusReason(e) {
  return e && typeof e === 'object' && e.qlReason === 'connect_timeout' ? 'connect_timeout' : 'network';
}
/** After P became preferred, one request asks the first host first again (28.3 item 1). */
export const PROBE_MS = 1_800_000;
/** The npm wrapper: the next loader host when one has not loaded (28.6). */
export const LOADER_SWITCH_MS = 4_000;
/** The loader: the next frame host after each 4 s without a hello (web at 0, web2 at 4 s, ... the fifth at 16 s); no
 * hello at 24 s, 8 s after the last host started: the origin check says why (28.6). */
export const FRAME_SWITCH_MS = 4_000;
export const FRAME_TIMEOUT_MS = 24_000;
/** The API requests' own bound once the answer began (30 s, as before 4.0.1 and as the C SDK). */
export const API_BODY_MS = 30_000;

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** ASCII lowercase only (a non-ASCII letter stays as it is, and the label rule then refuses it). */
export const asciiLower = (s) => String(s).replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));

/** 28.1: a host is Quran Lab's: ASCII labels of a-z 0-9 -, at most 253 characters, one of SUFFIXES or under one. */
export function hostAllowed(host) {
  if (typeof host !== 'string' || host.length < 1 || host.length > 253) return false;
  const h = asciiLower(host);
  if (!h.split('.').every((x) => LABEL.test(x))) return false;
  return SUFFIXES.some((s) => h === s || h.endsWith('.' + s));
}

/**
 * 28.2: a role's hosts. While the config is in force, its list for the role: allowed hosts only, in ASCII lowercase,
 * repeats dropped (it may reorder, disable and add hosts of the allow-list); else, and for more than 8 entries or
 * nothing left, the built-in list. web_frame is never taken from a config.
 */
export function roleList(role, endpoints, inForce = true, builtIn = ROLES[role]) {
  const built = [...builtIn];
  const list = endpoints && typeof endpoints === 'object' && !Array.isArray(endpoints) ? endpoints[role] : undefined;
  if (!inForce || !CONFIG_ROLES.includes(role) || !Array.isArray(list) || list.length > MAX_CONFIG_HOSTS) return built;
  const out = [];
  for (const h of list) {
    if (typeof h !== 'string' || !hostAllowed(h)) continue;
    const l = asciiLower(h);
    if (!out.includes(l)) out.push(l);
  }
  return out.length ? out : built;
}

/**
 * 28.4: { host, path } of a lease answer's base, or null when it is no base: https, an allowed host with no port or
 * user information, a path that starts and ends with "/", printable ASCII, at most 511 characters, no query,
 * fragment, backslash, space or "..".
 */
export function baseParts(base) {
  if (typeof base !== 'string' || base.length < 9 || base.length > 511 || !base.startsWith('https://') || !base.endsWith('/')) return null;
  for (let i = 0; i < base.length; i++) { const c = base.charCodeAt(i); if (c < 0x21 || c > 0x7e) return null; }
  if (/[?#@\\]/.test(base) || base.includes('..')) return null;
  const rest = base.slice(8);
  const i = rest.indexOf('/');
  const host = rest.slice(0, i), path = rest.slice(i);
  if (host.includes(':') || !hostAllowed(host)) return null;
  return { host: asciiLower(host), path };
}

/** SPLIT_40.md 35.6, ENDPOINTS_40.md 28.3 item 5 (SDK 4.0.5): the connection types P is kept per. */
export const CONN_TYPES = Object.freeze(['wifi', 'cellular', 'wired', 'other']);

/** The connection type of a browser (NetworkInformation's `type`, where the browser gives it: never a network's name),
 * else `other` (most desktop browsers, Safari, Firefox, Node). Only `type` is read: never a reason to wait (33). */
export function connTypeOf(nav = globalThis.navigator) {
  let t = null;
  try { const c = nav && nav.connection; t = c && typeof c.type === 'string' ? c.type : null; } catch (_) { t = null; }
  return t === 'wifi' ? 'wifi' : t === 'cellular' ? 'cellular' : t === 'ethernet' ? 'wired' : 'other';
}

/**
 * 28.3: one role's hosts in force and its sticky host P, on a clock of milliseconds. `p` is the host the next request
 * asks first; `since` the time it became preferred (null while it is the first host). From SDK 4.0.5 (28.3 item 5) P
 * and its time are kept per connection type (`conn`, a function: wifi, cellular, wired, other), so a P found on the
 * mobile network is not the one asked first on Wi-Fi; a list that changes starts every type again at its first host.
 */
export class Role {
  constructor(name, hosts, conn = null) {
    this.name = name;
    this.hosts = [...hosts];
    this.conn = typeof conn === 'function' ? conn : () => 'other';
    this._slots = new Map();
    /** (role) => void: P moved by an answer (settle); not by a list change or by adopt */
    this.onChange = null;
  }

  // this connection type's P and its time, made at the role's first host
  _slot() {
    let c = 'other';
    try { const x = this.conn(); if (CONN_TYPES.includes(x)) c = x; } catch (_) { c = 'other'; }
    let s = this._slots.get(c);
    if (!s) { s = { p: this.hosts[0], since: null }; this._slots.set(c, s); }
    return s;
  }
  get p() { return this._slot().p; }
  set p(h) { this._slot().p = h; }
  get since() { return this._slot().since; }
  set since(t) { this._slot().since = t; }

  /** A list that changes (28.2) starts again at its first host, on every connection type. */
  setHosts(hosts) {
    if (hosts.length === this.hosts.length && hosts.every((h, i) => h === this.hosts[i])) return false;
    this.hosts = [...hosts];
    this._slots.clear();
    return true;
  }

  /** { order, probe }: the hosts a request at `now` asks, in order, and whether it is the probe back. */
  order(now) {
    if (this.p !== this.hosts[0] && now - this.since >= PROBE_MS) return { order: [...this.hosts], probe: true };
    return { order: [this.p, ...this.hosts.filter((h) => h !== this.p)], probe: false };
  }

  /** The host whose answer was taken, refused or a slow down becomes P; its time is now when it was not P or the
   * request was the probe. A host that is not one of the role's (a base's own host) never becomes P. */
  settle(h, now, probe) {
    if (this.hosts.includes(h) && (h !== this.p || probe)) {
      const moved = h !== this.p;
      this.p = h;
      this.since = h === this.hosts[0] ? null : now;
      if (moved && typeof this.onChange === 'function') { try { this.onChange(this.name); } catch (_) { /* never in the way */ } }
    }
  }

  /** { hosts, p, age }: this role's P and how long it has been P (ms; null for the first host), for another part of
   * the page (a clock of another realm may differ, so an age, never a time). */
  share(now) {
    return { hosts: [...this.hosts], p: this.p, age: this.since === null ? null : Math.max(0, now - this.since) };
  }

  /** Another part of the page's P for the same list in force: taken as this role's (its probe time kept). A state for
   * another list (a config of its own in force there) or a host not in the list changes nothing. */
  adopt(st, now) {
    if (!st || typeof st !== 'object' || !Array.isArray(st.hosts) || typeof st.p !== 'string') return false;
    if (st.hosts.length !== this.hosts.length || !st.hosts.every((h, i) => h === this.hosts[i]) || !this.hosts.includes(st.p)) return false;
    if (st.p === this.hosts[0]) { this.p = st.p; this.since = null; return true; }
    const age = Number.isFinite(st.age) && st.age >= 0 ? st.age : 0;
    this.p = st.p;
    this.since = now - age;
    return true;
  }
}

/** The stage of an API path in the error reports (ERRORS_40.md 24.3), or null for a route without a stage of 28.7
 * (the issues route, the origin check, sdk/latest). */
export function stageOfPath(path) {
  const p = String(path);
  if (p.startsWith('/v1/config')) return 'config';
  if (p.startsWith('/v1/register')) return 'register';
  // (40.6, 4.0.5: the challenge is the lease's, as on the other SDKs)
  if (p.startsWith('/v1/model-key') || p.startsWith('/v1/attest/challenge')) return 'lease';
  if (p.startsWith('/v1/attest')) return 'attest';
  if (p.startsWith('/v1/events')) return 'events';
  if (p.startsWith('/v1/issues') || p.startsWith('/v1/origin-check') || p.startsWith('/v1/sdk/')) return null;
  return 'sharing';
}

/** The JSON `error` string of a 4xx body, or null (a proxy's page, an empty body, an error that is not a string). */
async function apiError(res) {
  try {
    const j = JSON.parse(await res.text());
    return j && typeof j === 'object' && typeof j.error === 'string' && j.error !== '' ? j.error : null;
  } catch (_) { return null; }
}

/** 28.11 item 4 (SDK 4.0.2): after a 429 on optional traffic, the wait when the answer gives no Retry-After, and the
 * most the doubling reaches (seconds). */
export const STEP_BACK_S = 300;
export const STEP_BACK_MAX_S = 3600;
/** 28.11 item 3 (SDK 4.0.2): a kept time more than this far ahead of the clock at start (a clock that moved back) is
 * read as ending now; also the most a Retry-After is read as (seconds). */
export const HOLD_MAX_S = 21600;

/** A kept time (ms) read back at start: null when gone, the clock's now when more than HOLD_MAX_S ahead. */
const keptUntil = (until, now) => (!Number.isFinite(until) || until <= now ? null : until - now > HOLD_MAX_S * 1000 ? now : until);

/**
 * 28.11 item 4 (SDK 4.0.2): one optional route's step back after 429s (telemetry, error reports, shared-recording
 * uploads). Its next attempt waits the larger of the answer's Retry-After (300 s when it has none) and its own next send
 * point, and the wait doubles at each 429 in a row, up to 3600 s (never below a Retry-After); an accepted answer ends
 * the row. Nothing is dropped for it: the route's queue keeps its own limits. `keep` ({ get(), set(v) }, the SDK's
 * state): the row and its time are kept there and read back at the next start (28.11 item 3); none: this process only.
 */
export class StepBack {
  constructor(clock = () => Date.now(), keep = null) {
    this.clock = clock; this.keep = keep; this.row = 0; this.until = 0;
    let v = null;
    try { v = keep ? keep.get() : null; } catch (_) { v = null; }
    if (v && Number.isInteger(v.row) && v.row > 0) {
      this.row = Math.min(v.row, 32);
      this.until = keptUntil(v.until, this.clock()) || 0;
    }
  }
  _save() {
    if (!this.keep) return;
    try { this.keep.set(this.row ? { row: this.row, until: this.until } : null); } catch (_) { /* this process only */ }
  }
  /** A 429 (`retryAfter` in seconds, or null): the wait it starts, in seconds. */
  slowDown(retryAfter = null) {
    this.row += 1;
    const ra = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, HOLD_MAX_S) : null;
    const wait = Math.max(ra || 0, Math.min(STEP_BACK_MAX_S, (ra || STEP_BACK_S) * 2 ** (this.row - 1)));
    this.until = Math.max(this.until, this.clock() + wait * 1000);
    this._save();
    return wait;
  }
  /** An accepted answer: the row ends. */
  ok() { if (this.row) { this.row = 0; this._save(); } }
  /** Milliseconds before the route may be asked again (0: now). */
  left() { return Math.max(0, this.until - this.clock()); }
}

/** A Retry-After header in seconds (a number of seconds, or an HTTP date), or null. */
export function retryAfterOf(res, nowMs = Date.now()) {
  let h = null;
  try { h = res && res.headers && typeof res.headers.get === 'function' ? res.headers.get('retry-after') : null; } catch (_) { h = null; }
  if (typeof h !== 'string' || !h.trim()) return null;
  const t = h.trim();
  if (/^\d+$/.test(t)) return Number(t);
  const d = Date.parse(t);
  return Number.isFinite(d) ? Math.max(0, Math.ceil((d - nowMs) / 1000)) : null;
}

const unref = (t) => { if (t && typeof t.unref === 'function') t.unref(); return t; };
// the answer a held route stands on (28.11 item 2): the status and error token of the answer that held it, and the time left
const heldAnswer = (h) => new Response(JSON.stringify({ error: h.error || (h.status === 429 ? 'rate_limited' : 'unavailable') }),
  { status: h.status, headers: { 'content-type': 'application/json', 'retry-after': String(Math.max(1, h.left)) } });
const drop = (res) => { try { if (res && res.body && typeof res.body.cancel === 'function') res.body.cancel().catch(() => {}); } catch (_) { /* gone */ } };
// an answer read whole (4.0.5): the same status and headers over the bytes read, or `cut` when its body ended early or
// ran past the bound (the request's own abort)
async function whole(one) {
  const r = one.res;
  if (!r || !r.body || r.status < 200 || typeof Response !== 'function') return one;
  let buf;
  try { buf = await r.arrayBuffer(); } catch (_) { return { res: r, cut: true }; }
  if (typeof setImmediate === 'function') await new Promise((res) => setImmediate(res));
  try {
    const nobody = r.status === 204 || r.status === 205 || r.status === 304;
    const out = new Response(nobody ? null : buf, { status: r.status, statusText: r.statusText, headers: r.headers });
    for (const k of Object.keys(r)) if (k.startsWith('ql')) out[k] = r[k];
    return { res: out };
  } catch (_) { return { res: r, cut: true }; }
}
const mark = (o, props) => { try { for (const [k, v] of Object.entries(props)) Object.defineProperty(o, k, { value: v, configurable: true }); } catch (_) { /* frozen */ } return o; };
/** A request that ended on a redirect: fetch with redirect 'error' says so only in its message (Node: "unexpected
 * redirect"); a browser's TypeError does not tell it from no answer, and it is read as network there. */
const redirected = (e) => /redirect/i.test(String((e && e.cause && e.cause.message) || '') + String((e && e.message) || ''));

/** Each role's hosts, its sticky host, the last failover; one per process (a page, a frame's Worker, a Node worker). */
export class Endpoints {
  /**
   * @param {object} [o]
   * @param {{api?: string[], models?: string[], web_frame?: string[]}} [o.hosts]  test builds: a role's hosts replaced
   * @param {Object<string,string>} [o.origins]  test builds: where a host is served (default https://<host>)
   * @param {() => number} [o.clock]  ms
   * @param {number} [o.headMs]  28.12's HEDGE_S where the connect is unseen (10 s); a test build may set it
   * @param {number} [o.budgetMs]  28.12's BUDGET_S (30 s); unset, 3 times headMs when a test set that
   * @param {{setTimeout: Function, clearTimeout: Function}} [o.timers]  the hedged connect's timers (a test's clock)
   * @param {Function} [o.probeFetch]  28.12: the fetch of the health probe, with no header of the SDK's (a frame's own
   *   fetch adds x-qlab-site, which would make the probe a preflighted request); unset, the request's own fetch
   * @param {() => string} [o.connType]  4.0.5: the connection type P is kept per (default: the browser's, else other)
   */
  constructor({ hosts = {}, origins = {}, clock = () => Date.now(), headMs = HEAD_MS, budgetMs = null, timers = null, probeFetch = null, connType = null } = {}) {
    this.builtIn = {};
    this.roles = {};
    this.connType = typeof connType === 'function' ? connType : () => connTypeOf();
    for (const r of Object.keys(ROLES)) {
      this.builtIn[r] = Object.freeze([...(Array.isArray(hosts[r]) && hosts[r].length ? hosts[r] : ROLES[r])]);
      this.roles[r] = new Role(r, this.builtIn[r], () => this.connType());
    }
    this.origins = { ...origins };
    this.clock = clock;
    this.headMs = headMs;
    this._budgetMs = Number.isFinite(budgetMs) && budgetMs > 0 ? budgetMs : null;
    this.timers = timers && typeof timers.setTimeout === 'function' ? timers
      : { setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: (t) => clearTimeout(t) };
    this.probeFetch = typeof probeFetch === 'function' ? probeFetch : null;
    this.lastFailover = null;
    // 28.11 item 2 (4.0.2): "<role> <route> <host>" -> { until (ms), status, error }: a 429, or a 503 with a Retry-After,
    // holds that route on that host until then; no request of the route goes to the host before it
    this.holds = new Map();
    /** (holds) => void: a hold was set (28.11 item 3: the SDK keeps holdsState() in its state) */
    this.onHolds = null;
    /** ({ role, stage, reason, status, check, chain }) => void: a request of a stage answered on another host (28.7, silent
     * report; 40.6: with the chain of the operation so far) */
    this.onFailover = null;
    // 40.6 (4.0.5): the operations collecting their hops now (collect): each takes the hops of its stages
    this._collectors = new Set();
    /** () => void: the api or models P moved by an answer (the other parts of the page are told, share) */
    this.onChange = null;
    /** 37 (4.0.5): ({ host, route, cls, totalMs, conn, connectMs, proto }) => void: one api request ended (each host
     * asked; none for a path held by a Retry-After, which sends nothing) */
    this.onApiRequest = null;
    /** 37.3 item 6: ({ host, route, to, why }) => void: a request of `route` left `host` for `to`, asked now */
    this.onApiMove = null;
    /** the platform's timings of a request (sdk4/shared/timing.js: the frame Worker's), or null */
    this.timings = null;
    /** ms of a monotonic clock: an API request's time to its whole answer */
    this.mono = () => (globalThis.performance ? globalThis.performance.now() : Date.now());
    /** () => boolean | null: whether the device has a network (34.9.1 `offline`); null: the platform's own word */
    this.online = null;
    for (const r of SHARED_ROLES) this.roles[r].onChange = () => { if (typeof this.onChange === 'function') { try { this.onChange(); } catch (_) { /* never in the way */ } } };
  }

  /** 28.12 item 6: the budget (BUDGET_S; a test build's headMs scales it, so its 40 ms hedge has a 120 ms budget). */
  get budgetMs() {
    if (this._budgetMs !== null) return this._budgetMs;
    return this.headMs === HEAD_MS ? BUDGET_MS : this.headMs * (BUDGET_MS / HEAD_MS);
  }
  set budgetMs(ms) { this._budgetMs = Number.isFinite(ms) && ms > 0 ? ms : null; }

  /** The api and models roles' state for the other endpoint sets of this page (adopt). */
  share() {
    const now = this.clock();
    const out = {};
    for (const r of SHARED_ROLES) out[r] = this.roles[r].share(now);
    return out;
  }

  /** Another endpoint set of this page told its state (share): its P taken where the lists in force are the same. */
  adopt(state) {
    if (!state || typeof state !== 'object') return false;
    const now = this.clock();
    let any = false;
    for (const r of SHARED_ROLES) if (this.roles[r].adopt(state[r], now)) any = true;
    return any;
  }

  /** The test seams of the SDK (a local stand-in's URL per role) as hosts and origins; production URLs change nothing. */
  static fromSeams({ apiUrl = null, modelsUrl = null, frameBases = null, clock, headMs } = {}) {
    const hosts = {}, origins = {};
    const one = (role, url) => {
      if (typeof url !== 'string' || !url) return;
      const u = new URL(url);
      if (u.protocol === 'https:' && u.host === ROLES[role][0]) return; // the built-in list
      (hosts[role] || (hosts[role] = [])).push(u.host);
      origins[u.host] = u.origin;
    };
    one('api', apiUrl);
    one('models', modelsUrl);
    for (const b of Array.isArray(frameBases) ? frameBases : []) one('web_frame', b);
    return new Endpoints({ hosts, origins, clock, headMs });
  }

  /** Where `host` is asked: https on 443, or a test build's stand-in. */
  origin(host) { return this.origins[host] || `https://${host}`; }

  /** 28.2: the config in force sets the api and models lists (a list that changes starts again at its first host). */
  useConfig(endpoints, inForce) {
    for (const r of CONFIG_ROLES) this.roles[r].setHosts(roleList(r, endpoints, inForce, this.builtIn[r]));
  }

  /** The path and query of a URL on one of the api hosts (built in, or the config's), else null. */
  apiRoute(url) {
    let u;
    try { u = new URL(url); } catch (_) { return null; }
    for (const h of new Set([...this.builtIn.api, ...this.roles.api.hosts])) if (this.origin(h) === u.origin) return u.pathname + u.search;
    return null;
  }

  /** 28.4: { host, path } of a lease's base (any allowed host; a test build's own model hosts too), or null. */
  baseOf(base) {
    const p = baseParts(base);
    if (p) return p;
    if (typeof base !== 'string') return null;
    for (const h of Object.keys(this.origins)) {
      const o = this.origins[h];
      if (!base.startsWith(o + '/')) continue;
      const path = base.slice(o.length);
      if (baseParts(`https://cdn.quranlab.ai${path}`)) return { host: h, path };
    }
    return null;
  }

  /** 28.4: a model request's URL as { first, path }: its host when that is not one of the models role's (asked before
   * the order), and its path and query; null for a host that is not Quran Lab's. */
  modelTarget(url) {
    let u;
    try { u = new URL(url); } catch (_) { return null; }
    const path = u.pathname + u.search, ro = this.roles.models;
    for (const h of new Set([...ro.hosts, ...this.builtIn.models, ...Object.keys(this.origins)])) {
      if (this.origin(h) === u.origin) return { first: ro.hosts.includes(h) ? null : h, path };
    }
    if (u.protocol === 'https:' && !u.port && !u.username && hostAllowed(u.hostname)) {
      const h = asciiLower(u.hostname);
      return { first: ro.hosts.includes(h) ? null : h, path };
    }
    return null;
  }

  /**
   * 28.11 item 2 (SDK 4.0.2): an answer of `host` for `route` (a path without its query; on the models role each file's
   * path, contract e330c08)
   * that was a 429, or a 503 with a Retry-After: no request of that route goes to that host before the Retry-After
   * (read as 1 to 21600 s; a 429 without one holds nothing here: its route's own rules wait). `error`: the answer's own
   * error token, answered again while the hold lasts.
   */
  hold(role, route, host, retryAfter, status, error = null) {
    if (!(status === 429 || status === 503) || !Number.isFinite(retryAfter)) return;
    const s = Math.min(Math.max(Math.ceil(retryAfter), 1), HOLD_MAX_S);
    const key = `${role} ${route} ${host}`, until = this.clock() + s * 1000;
    const had = this.holds.get(key);
    if (had && had.until >= until) return;
    this.holds.set(key, { until, status, error });
    if (typeof this.onHolds === 'function') { try { this.onHolds(this.holdsState()); } catch (_) { /* this process only */ } }
  }

  /** 28.11 item 3 (SDK 4.0.2): the holds in force, as the SDK's state keeps them ([{ k, until, status, error }]). */
  holdsState() {
    const now = this.clock();
    return [...this.holds].filter(([, h]) => h.until > now).map(([k, h]) => ({ k, until: h.until, status: h.status, error: h.error || null }));
  }

  /** 28.11 item 3 (SDK 4.0.2): the holds an earlier page load or process kept (holdsState), each still in force taken
   * again; one ending more than 6 h ahead of the clock (a clock that moved back) is read as ending now. */
  restoreHolds(list) {
    if (!Array.isArray(list)) return;
    const now = this.clock();
    for (const h of list) {
      if (!h || typeof h.k !== 'string' || !(h.status === 429 || h.status === 503)) continue;
      const until = keptUntil(h.until, now);
      if (!until || until === now) continue;
      const had = this.holds.get(h.k);
      if (!had || had.until < until) this.holds.set(h.k, { until, status: h.status, error: typeof h.error === 'string' ? h.error : null });
    }
  }

  /** The hold of `route` on `host` now ({ until, status, error, left (s) }), or null. */
  held(role, route, host) {
    const key = `${role} ${route} ${host}`, h = this.holds.get(key);
    if (!h) return null;
    const left = Math.ceil((h.until - this.clock()) / 1000);
    if (left <= 0) { this.holds.delete(key); return null; }
    return { ...h, left };
  }

  /**
   * 40.6 (SDK 4.0.5): an operation (a lease attempt with its token and challenge, a config refresh) collects the hops of
   * its stages, every answer of a Quran Lab host that was not taken, in the order they happened, until stop(). A hop
   * names no host (first or standby); requests of other stages that run meanwhile are not its.
   */
  collect(stages) {
    const c = { stages: [...stages], hops: [], stop: () => { this._collectors.delete(c); } };
    this._collectors.add(c);
    return c;
  }

  _hopOut(h) { for (const c of this._collectors) if (c.stages.includes(h.stage)) c.hops.push(h); }

  // the chain a request's failover report carries: its operation's hops so far, else the request's own
  _chainNow(stage, own) {
    let best = null;
    for (const c of this._collectors) if (c.stages.includes(stage)) best = c;
    return (best ? best.hops : own).slice(-8);
  }

  /** 28.7: diagnose()'s endpoints. `webFrame`: the frame's host on the web, the engine's P in Node. */
  diagnose(webFrame) {
    return { api: this.roles.api.p, models: this.roles.models.p, ...(webFrame ? { webFrame } : {}), lastFailover: this.lastFailover ? { ...this.lastFailover } : null };
  }

  /** A request whose first host was unreachable: diagnose's lastFailover; and when another host answered, the silent
   * report of its stage (28.7). */
  noteFailover(role, first, to, stage, toAsked = true, hops = []) {
    // 40.5 item 3 (4.0.5): `check` last, the first host's check when its reason is invalid_answer, else null
    this.lastFailover = { role, from: first.host, to: to || null, reason: first.reason || 'network', status: Number.isInteger(first.status) ? first.status : null,
      at: Math.floor(this.clock() / 1000), check: first.reason === 'invalid_answer' && typeof first.check === 'string' ? first.check : null };
    // 4.0.2: the silent report only when the first host was asked and was unreachable, and the host the request ended on
    // was asked and answered (28.7, "answered on another of Quran Lab's hosts"); a host passed or ended on for a
    // Retry-After hold (28.11 item 2, kept from an earlier answer or page load) was not asked, and reports nothing
    if (to && stage && first.asked !== false && toAsked !== false && typeof this.onFailover === 'function') {
      try { this.onFailover({ role, stage, reason: this.lastFailover.reason, status: this.lastFailover.status, check: this.lastFailover.check, chain: this._chainNow(stage, hops) }); } catch (_) { /* never in the way */ }
    }
  }

  /**
   * 28.3: how one host answered: { cls: taken | refused | slow_down | unreachable, reason, status, value }. `accept`
   * (a 2xx's own check, given a copy of the answer): a value is taken, false or null is a 2xx that is not what was
   * asked (unreachable, invalid_answer); a throw ends the request with it. `notModified`: a 304 is taken (a config
   * request with If-None-Match).
   */
  async classify(one, { accept = null, notModified = false } = {}) {
    if (one.error) return { cls: 'unreachable', reason: one.reason || 'network', status: null };
    if (one.cut) return { cls: 'unreachable', reason: 'network', status: one.res ? one.res.status : null };
    const r = one.res, s = r.status;
    if (s === 429) return { cls: 'slow_down', status: s, error: await apiError(r.clone()) };
    if (s === 304) return notModified ? { cls: 'taken', status: s } : { cls: 'unreachable', reason: 'http', status: s };
    if (s >= 200 && s < 300) {
      if (!accept) return { cls: 'taken', status: s };
      const value = await accept(r.clone(), s);
      // 40.5 (4.0.5): a route's own check that failed names its check (rejected); a falsy value names none
      if (value && !isRejected(value)) return { cls: 'taken', status: s, value };
      return { cls: 'unreachable', reason: 'invalid_answer', status: s, check: isRejected(value) ? value.check : null };
    }
    if (s >= 300 && s < 400) return { cls: 'unreachable', reason: 'redirect', status: s };
    const error = await apiError(r.clone());
    if (s >= 400 && s < 500 && error) return { cls: 'refused', status: s, error };
    return { cls: 'unreachable', reason: 'http', status: s, error };
  }

  // 40.6: one host's answer that was not taken, as a hop (no host's name: first or standby; null when it has no stage)
  _hop(role, host, stage, one, c) {
    if (!stage) return null;
    const s = Number.isInteger(c.status) ? c.status : null;
    let reason = c.reason || 'network', code = null, name = null;
    if (c.cls === 'slow_down') reason = 'rate_limited';
    else if (c.cls === 'refused') {
      reason = s === 403 && c.error === 'lease_integrity_failed' ? 'integrity_failed' : s === 401 && c.error === 'invalid_token' ? 'http'
        : s === 401 || s === 403 ? 'refused' : 'http';
    }
    if (reason === 'invalid_answer') code = c.check || null;
    else if (c.error) code = c.error;
    if (one && one.error) {
      const e = one.error;
      if (e && typeof e.name === 'string' && e.name !== 'Error') name = e.name;
      const cc = e && e.cause && (e.cause.code || e.cause.errno);
      if (typeof cc === 'string' || Number.isInteger(cc)) code = String(cc);
    }
    return makeHop({ stage, reason, host_role: role, host, http_status: s, error_name: name, error_code: code });
  }

  /**
   * One request on a role (28.3, with 28.12's hedged connect from SDK 4.0.5): P first, then the others in list order (or
   * the probe back). The first host is sent the request at once. While the request has no status, each headMs since the
   * last start the next host starts beside it: sent the request too (the models and web_frame roles, the four safe
   * GETs: the first status decides), or (every other api route) sent GET /v1/health, the request moving there only once
   * that answers 2xx and the request in flight has had headMs without a status. An unreachable answer starts the next
   * host at once with the request itself. Ends at the first answer taken, refused or a slow down, whose host becomes P.
   * When every host was unreachable, or the budget ended, it is the FIRST host's answer (a response, or its failure
   * thrown, qlReason `connect_timeout` when it had no status). `first`: a host that is not one of the role's, asked before the
   * order (a lease base's own host, 28.4). `probeFetch`: the health probe's fetch (default the set's, else `fetch`).
   * Resolves { res, host, cls, fallback, probe, value, status }; a thrown failure carries qlHostRole, qlFallback, qlProbe
   * and qlReason.
   */
  request(role, path, init = {}, { fetch, probeFetch = null, accept = null, notModified = false, first = null, stage = null, bodyMs = 0 } = {}) {
    const ro = this.roles[role];
    const now = this.clock();
    let { order, probe } = ro.order(now);
    if (first && !ro.hosts.includes(first)) order = [first, ...order];
    return new Hedged(this, { role, path, init: init || {}, fetch, probeFetch: probeFetch || this.probeFetch || fetch, accept, notModified, stage,
      bodyMs, order, probeBack: probe, now }).run();
  }

  // 37.3 item 2: an api request's class, by the first row that fits: none when taken (a 304 to a conditional config
  // too); a status's; cut; bad_body for a 2xx that is not the route's answer; no status by the platform's word
  _apiClass(one, c) {
    if (one.cut) return 'cut';
    if (one.error) {
      const e = one.error;
      if (e && (e.name === 'TimeoutError' || e.stall)) return 'timeout';
      let online;
      try { online = typeof this.online === 'function' ? this.online() : undefined; } catch (_) { online = undefined; }
      return online === undefined ? errorClass(e) : errorClass(e, online);
    }
    if (c.cls === 'taken') return null;
    return statusClass(one.res.status) || 'bad_body';
  }
  _apiCount(r) { try { this.onApiRequest(r); } catch (_) { /* never in the way */ } }
  _apiMove(m) { try { if (typeof this.onApiMove === 'function') this.onApiMove(m); } catch (_) { /* never in the way */ } }

  /**
   * A fetch that sends every request to an api host through the api order (28.3) and anything else as it is. Its
   * answer carries qlFallback, qlHost and qlValue; init.qlAccept and init.qlStage are its own (the route's 2xx check,
   * the stage of the failover report), never sent. `probeFetch`: 28.12's health probe goes through it (a fetch that adds
   * no header: the frame's own adds x-qlab-site).
   */
  wrap(fetch, { bodyMs = API_BODY_MS, probeFetch = null } = {}) {
    return async (url, init = {}) => {
      const { qlAccept = null, qlStage, ...rest } = init || {};
      const path = this.apiRoute(url);
      if (path === null) return fetch(url, rest);
      const h = rest.headers || {};
      const notModified = Object.keys(h).some((k) => k.toLowerCase() === 'if-none-match');
      const got = await this.request('api', path, rest, { fetch, probeFetch, accept: qlAccept, notModified, stage: qlStage !== undefined ? qlStage : stageOfPath(path), bodyMs });
      return mark(got.res, { qlFallback: got.fallback, qlHost: got.host, qlValue: got.value, qlHostRole: 'api', qlRetryAfter: got.retryAfter,
        qlCheck: got.cls === 'unreachable' ? got.check || null : null, qlHops: got.hops || [], qlUnreachable: got.cls === 'unreachable' });
    };
  }
}

/**
 * 28.12 (SDK 4.0.5): one request of 28.3 where the platform cannot see the connect (a browser's fetch, Node's), as
 * tools/endpoints40.py's hedged() does it for kind `status`. An attempt is one host's part: a request (sent, then its
 * status) or a health probe (`ready` once it answers 2xx). Every timer is the endpoint set's (a test's clock may stand
 * in); when the request ends, every timer is cleared and every attempt it did not use is aborted.
 *
 * Counted (37.3, 28.12 items 8 and 9): each request sent counts once on its host, in its class, or `timeout` when it was
 * closed with no status (the request moved, another host's answer ended it, the budget ended). A probe counts nowhere:
 * no count, no move, no hold, no hop, no failover, never P. `fallback` is true when the request was sent to more than one
 * host. A request that ended on a host other than its order's first is a failover; the first host's reason is
 * `connect_timeout` when it had no status (24.3: no status is no connection where the connect cannot be seen).
 */
class Hedged {
  constructor(ep, o) {
    Object.assign(this, o);
    this.ep = ep;
    this.T = ep.timers;
    this.H = ep.headMs;
    this.B = ep.budgetMs;
    this.route = String(o.path).split('?')[0];
    const method = String(o.init.method || 'GET').toUpperCase();
    // 28.12 item 4: the request itself goes to each host started for an immutable file (models, the engine's web_frame
    // files) and for the four safe GETs; any other api route sends its next host a health probe first
    this.direct = o.role !== 'api' || (method === 'GET' && SAFE_GETS.includes(this.route));
    // 37 (4.0.5): the api route this request is counted under (none: not counted)
    this.apiRoute = o.role === 'api' && typeof ep.onApiRequest === 'function' ? apiRouteOf(o.init.method, o.path) : null;
    this.atts = [];
    this.nxt = 0;
    this.asked = new Set();
    this.left = []; // 37.3 item 6: the hosts the request left unreachable, moved from when it goes to the next
    this.hops = [];
    this.retryAfter = null;
    this.pending = new Set(); // the timers in force
    this.hedgeTimer = null;
    this.hedgeDue = false;
    this.budget = { start: false, last: false, over: false };
    this.ended = false;
  }

  run() {
    return new Promise((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
      const outer = this.init.signal || null;
      if (outer) {
        this.onOuter = () => this.cancelled();
        if (outer.aborted) { this.ended = true; reject(abortOf(outer)); return; }
        outer.addEventListener('abort', this.onOuter, { once: true });
      }
      // 28.12 item 6: BUDGET_S from the request's start, and HEDGE_S after the last host's start (whichever is later)
      this.later(this.B, () => { this.budget.start = true; this.checkBudget(); });
      this.start('request');
    });
  }

  later(ms, f) {
    const t = this.T.setTimeout(() => { this.pending.delete(t); if (!this.ended) f(); }, ms);
    this.pending.add(t);
    return t;
  }

  clear(t) {
    if (t === null || t === undefined) return;
    this.pending.delete(t);
    try { this.T.clearTimeout(t); } catch (_) { /* gone */ }
  }

  inflight() { return this.atts.filter((x) => x.as === 'request' && x.state === 'flight'); }
  statusPending() { return this.atts.some((x) => x.state === 'status'); }
  readyHost() { return this.atts.find((x) => x.state === 'ready') || null; }

  /** 28.12 item 3: the next host of the order starts, as a request or a health probe. */
  start(as) {
    const host = this.order[this.nxt++];
    const a = { host, as, state: 'flight', held: null, ac: null, one: null, c: null, closed: false, counted: false, old: false };
    this.atts.push(a);
    this.hedgeDue = false;
    this.clear(this.hedgeTimer);
    this.hedgeTimer = null;
    if (this.nxt < this.order.length) this.hedgeTimer = this.later(this.H, () => this.hedge());
    else this.later(this.H, () => { this.budget.last = true; this.checkBudget(); });
    // 28.11 item 2: a route held on that host is not asked of it: its held answer stands for it, with no request (a 429
    // ends the request there; a 503 is unreachable, and the next host goes on)
    const held = this.ep.held(this.role, this.route, host);
    if (held) {
      a.held = held;
      a.state = 'status';
      this.answered(a, { res: mark(heldAnswer(held), { qlHeld: true }) });
      return;
    }
    if (as === 'request') this.send(a);
    else this.health(a);
  }

  /** The request goes to `a`'s host (started now, or a host whose probe made it ready). */
  send(a) {
    const host = a.host, ep = this.ep, fetch = this.fetch;
    a.as = 'request';
    a.state = 'flight';
    this.asked.add(host);
    if (this.apiRoute) {
      for (const x of this.left) ep._apiMove({ host: x.host, route: this.apiRoute, to: host, why: x.why });
      this.left = [];
      a.t0 = ep.mono();
      a.at = ep.timings ? ep.timings.now() : 0;
      a.url = ep.origin(host) + this.path;
    }
    a.ac = typeof AbortController === 'function' ? new AbortController() : null;
    // 28.12 item 4: a request in flight that has had HEDGE_S with no status may be moved to a ready host
    a.oldTimer = this.later(this.H, () => { a.old = true; this.maybeMove(); });
    const init = a.ac ? { ...this.init, signal: a.ac.signal } : this.init;
    Promise.resolve().then(() => fetch(ep.origin(host) + this.path, init))
      .then((res) => this.status(a, { res }), (error) => this.status(a, { error }))
      .catch((e) => this.failed(e));
    if (this.hedgeDue && this.nxt < this.order.length && !this.budget.over) { this.hedgeDue = false; this.start(this.direct ? 'request' : 'probe'); }
  }

  /** 28.12 item 4: GET /v1/health on `a`'s host: a simple GET (no header of the SDK's, no credentials), so a browser sends
   * it with no preflight; read to its end, so the browser's pool keeps its connection for the request. */
  health(a) {
    const probeFetch = this.probeFetch;
    a.ac = typeof AbortController === 'function' ? new AbortController() : null;
    const init = { method: 'GET', redirect: 'error', credentials: 'omit', ...(a.ac ? { signal: a.ac.signal } : {}) };
    Promise.resolve().then(() => probeFetch(this.ep.origin(a.host) + HEALTH_PATH, init))
      .then(async (res) => {
        const ok = !!res && res.status >= 200 && res.status < 300;
        try { if (res && typeof res.arrayBuffer === 'function') await res.arrayBuffer(); } catch (_) { /* its status is read */ }
        this.probed(a, ok);
      }, () => this.probed(a, false))
      .catch((e) => this.failed(e));
  }

  probed(a, ok) {
    if (this.ended || a.state !== 'flight') return;
    if (!ok) {
      // unreachable for this request, and no request goes there; with the request still waiting, the next host is
      // probed at once
      a.state = 'done';
      if (this.inflight().length && this.nxt < this.order.length && !this.budget.over) { this.start('probe'); return; }
      this.afterUnreachable(null);
      return;
    }
    a.state = 'ready';
    this.maybeMove();
  }

  /** A ready host takes the request: at once when nothing is in flight, else once every request in flight has had
   * HEDGE_S with no status (those are cancelled: unreachable, `connect_timeout`; counted in class `timeout`). */
  maybeMove() {
    if (this.ended || this.budget.over || this.statusPending()) return;
    const r = this.readyHost();
    if (!r) return;
    const inflight = this.inflight();
    if (!inflight.every((x) => x.old)) return;
    for (const x of inflight) this.close(x);
    this.send(r);
  }

  /** The time since the last start passed (HEDGE_S): the next host starts while the request has no status. */
  hedge() {
    this.hedgeTimer = null;
    if (this.nxt >= this.order.length) return;
    if (this.inflight().length && !this.statusPending()) this.start(this.direct ? 'request' : 'probe');
    else this.hedgeDue = true;
  }

  /** A request attempt's fetch ended: a status (read whole on the api role), or a failure with none. */
  async status(a, one) {
    if (this.ended || a.state !== 'flight') { drop(one.res); return; }
    this.clear(a.oldTimer);
    const outer = this.init.signal;
    if (one.error && outer && outer.aborted) { this.cancelled(); return; }
    a.state = 'status';
    if (one.error) one.reason = redirected(one.error) ? 'redirect' : 'network';
    // after the status, the route's own bound for the rest (the API's 30 s)
    if (one.res && a.ac && this.bodyMs > 0) one.bodyTimer = unref(setTimeout(() => a.ac.abort(), this.bodyMs));
    // 4.0.5 (plan A2, 37.3 item 3): an api answer is read whole here, within the API's bound; a body that ends early is
    // unreachable on that host (28.3 item 3: an answer that stalled)
    if (this.role === 'api' && one.res) {
      const read = await whole(one);
      if (read !== one || !one.res.body) clearTimeout(one.bodyTimer);
      one = read;
    }
    if (this.apiRoute) a.end = this.ep.mono();
    if (one.res && (one.res.status === 429 || one.res.status === 503)) {
      this.ep.hold(this.role, this.route, a.host, retryAfterOf(one.res, this.ep.clock()), one.res.status, await apiError(one.res.clone()));
    }
    this.answered(a, one);
  }

  /** One host's answer (a request's, or a held answer standing for it), read by 28.3 item 3. */
  async answered(a, one) {
    let c;
    try { c = await this.ep.classify(one, { accept: this.accept, notModified: this.notModified }); } catch (e) {
      // the route's own check threw: the request ends with it
      if (!this.ended) { this.finish(); this.reject(e); }
      return;
    }
    a.one = one;
    a.c = c;
    if (!a.held) {
      // 40.6: every answer of a host asked that was not taken is a hop of the operation
      if (c.cls !== 'taken') { const x = this.ep._hop(this.role, a.host, this.stage, one, c); if (x) { this.hops.push(x); this.ep._hopOut(x); } }
      if (this.apiRoute) { a.cls37 = this.ep._apiClass(one, c); this.count(a, a.cls37, !!one.res && !one.cut); }
    }
    if (this.ended) { drop(one.res); return; }
    // 28.5: an attempt unreachable on every host waits the largest Retry-After any host gave
    const ra = one.res ? retryAfterOf(one.res, this.ep.clock()) : null;
    if (ra !== null && (c.cls === 'unreachable' || c.cls === 'slow_down')) this.retryAfter = c.cls === 'slow_down' ? ra : Math.max(this.retryAfter || 0, ra);
    if (c.cls !== 'unreachable') { this.end(a, c.cls === 'slow_down' ? ra : null); return; }
    a.state = 'done';
    if (this.apiRoute && !a.held) this.left.push({ host: a.host, why: a.cls37 || 'no_answer' });
    this.afterUnreachable(a);
  }

  /** 28.12 item 5: an attempt ended unreachable. The request in flight goes on; with none, a ready host is sent it, else
   * the next host starts at once with the request itself; with nothing left, the request is unreachable. */
  afterUnreachable(a) {
    if (this.ended) return;
    const inflight = this.inflight();
    if (inflight.length || this.statusPending()) {
      // a probe's host passed for its hold while the request waits: the next host is probed at once
      if (a && a.as === 'probe' && inflight.length && this.nxt < this.order.length && !this.budget.over) { this.start('probe'); return; }
      if (this.hedgeDue && inflight.length && !this.statusPending() && this.nxt < this.order.length && !this.budget.over) {
        this.hedgeDue = false;
        this.start(this.direct ? 'request' : 'probe');
      }
      return;
    }
    if (this.budget.over) { this.unreachable(); return; }
    const r = this.readyHost();
    if (r) { this.send(r); return; }
    if (this.nxt < this.order.length) { this.start('request'); return; }
    if (this.atts.some((x) => x.as === 'probe' && x.state === 'flight')) return; // a probe still on its way
    this.unreachable();
  }

  /** An attempt closed with no status: unreachable, reason `connect_timeout` (37.3: counted in class `timeout`; a hop of
   * the operation unless another host's answer ended the request). */
  close(x, hop = true) {
    x.state = 'done';
    x.closed = true;
    this.clear(x.oldTimer);
    try { if (x.ac) x.ac.abort(); } catch (_) { /* gone */ }
    if (x.as !== 'request' || x.held) return;
    const err = Object.assign(new Error(`no status within ${this.H} ms`), { name: 'TimeoutError' });
    x.one = { error: err };
    x.c = { cls: 'unreachable', reason: 'connect_timeout', status: null };
    const h = this.ep._hop(this.role, x.host, this.stage, x.one, x.c);
    if (h && hop) { this.hops.push(h); this.ep._hopOut(h); }
    if (this.apiRoute) { this.count(x, 'timeout', false); this.left.push({ host: x.host, why: 'timeout' }); }
  }

  checkBudget() {
    if (this.ended || this.budget.over || !this.budget.start || !this.budget.last) return;
    this.budget.over = true;
    for (const x of this.atts) {
      if (x.as === 'request' && x.state === 'flight') this.close(x);
      else if (x.state === 'flight' || x.state === 'ready') { x.state = 'done'; try { if (x.ac) x.ac.abort(); } catch (_) { /* gone */ } }
    }
    // a status being read is the route's own (its bound applies after the status): it decides when it is read
    if (!this.statusPending()) this.unreachable();
  }

  // 37.3: one request sent, counted once when it ends (a held answer and a probe never)
  count(a, cls, readWhole) {
    if (!this.apiRoute || a.counted || a.held || a.as !== 'request') return;
    a.counted = true;
    const tm = readWhole && this.ep.timings ? this.ep.timings.take(a.url, a.at) : null;
    this.ep._apiCount({ host: a.host, route: this.apiRoute, cls, totalMs: readWhole ? Math.max(0, a.end - a.t0) : null,
      conn: tm ? tm.conn : null, connectMs: tm ? tm.connectMs : null, proto: tm ? tm.proto : null });
  }

  // the first host's part, as 28.3 item 4 and 28.12 item 8 describe the request by it
  firstInfo() {
    const f = this.atts[0];
    const c = f.c;
    const reason = f.closed || !c ? 'connect_timeout' : c.reason || 'network';
    return { host: f.host, reason, status: !f.closed && c && Number.isInteger(c.status) ? c.status : null, asked: !f.held,
      check: !f.closed && c && c.check ? c.check : null };
  }

  finish() {
    this.ended = true;
    for (const t of [...this.pending]) this.clear(t);
    const outer = this.init.signal;
    if (outer && this.onOuter) outer.removeEventListener('abort', this.onOuter);
  }

  /** Taken, refused or a slow down on `a`: the request ends there; every other attempt is closed. */
  end(a, ra) {
    const first = this.order[0];
    for (const x of this.atts) {
      if (x === a) continue;
      // (closed because another host's answer ended the request: no hop of the operation, it went on without them)
      if (x.as === 'request' && x.state === 'flight') this.close(x, false);
      else if (x.state === 'flight' || x.state === 'ready') { x.state = 'done'; try { if (x.ac) x.ac.abort(); } catch (_) { /* gone */ } }
      drop(x.one && x.one.res);
    }
    // 37.3 item 6, 28.12 item 9: a carrier that is not the order's first is a move from the hosts the request left
    if (this.apiRoute && a.host !== first && !a.held) for (const x of this.left) this.ep._apiMove({ host: x.host, route: this.apiRoute, to: a.host, why: x.why });
    this.left = [];
    this.finish();
    this.ep.roles[this.role].settle(a.host, this.now, this.probeBack);
    if (a.host !== first) this.ep.noteFailover(this.role, this.firstInfo(), a.host, this.stage, !a.held, this.hops);
    const c = a.c;
    this.resolve({ res: a.one.res, host: a.host, cls: c.cls, fallback: this.asked.size > 1, probe: this.probeBack, value: c.value, status: c.status,
      retryAfter: ra, check: null, hops: this.hops });
  }

  /** Every host unreachable (or the budget ended): the FIRST host's answer describes the request (28.3 item 4). */
  unreachable() {
    this.finish();
    const f = this.atts[0], fi = this.firstInfo(), fallback = this.asked.size > 1;
    this.ep.noteFailover(this.role, fi, null, this.stage, true, this.hops);
    for (const x of this.atts) if (x !== f) drop(x.one && x.one.res);
    if (!f.closed && f.one && f.one.res) {
      this.resolve({ res: f.one.res, host: f.host, cls: 'unreachable', fallback, probe: this.probeBack, value: undefined, status: f.one.res.status,
        retryAfter: this.retryAfter, check: fi.check, hops: this.hops });
      return;
    }
    const e = !f.closed && f.one && f.one.error ? f.one.error : Object.assign(new Error(`no status within ${this.B} ms`), { name: 'TimeoutError' });
    this.reject(mark(e, { qlHostRole: this.role, qlFallback: fallback, qlProbe: this.probeBack, qlHops: this.hops, qlReason: fi.reason }));
  }

  /** A failure of this code itself (never an answer's): the request ends with it, as the loop before 4.0.5 did. */
  failed(e) {
    if (this.ended) return;
    this.finish();
    for (const x of this.atts) { try { if (x.ac) x.ac.abort(); } catch (_) { /* gone */ } }
    this.reject(e);
  }

  /** The caller's own cancel: every request in flight is counted in no class and with no time (37.3 items 1 and 2). */
  cancelled() {
    if (this.ended) return;
    for (const x of this.atts) {
      if (x.as === 'request' && !x.held && (x.state === 'flight' || x.state === 'status')) this.count(x, null, false);
      try { if (x.ac) x.ac.abort(); } catch (_) { /* gone */ }
    }
    this.finish();
    this.reject(abortOf(this.init.signal));
  }
}

const abortOf = (signal) => (signal && signal.reason !== undefined ? signal.reason : Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }));
