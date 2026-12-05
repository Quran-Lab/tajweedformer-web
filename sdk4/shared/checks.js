// What the SDK says about an answer it did not take, and the cause chain of a report. The reference is the contract's tools/attest40.py; vectors/attest_40.json is replayed in
// test/v4/attest40.test.mjs.
//
//   40.5  every 2xx of Quran Lab's API the SDK does not take names the first check it failed, a token of a closed set
//         (CHECKS), in the order the SDK applies them: leaseAnswerCheck (POST /v1/model-key, before the Core sees the
//         lease), coreAcceptCheck (a lease the Core refused at qlc_lease_accept, by its status and qlc_detail),
//         challengeCheck (GET /v1/attest/challenge), tokenCheck (POST /v1/attest). A route's own check gives
//         rejected(check) instead of a value: the endpoint set reads it as that host unreachable (28.3) and keeps the
//         check for the hop, the report and diagnose()'s lastFailover
//   40.4  renewDue: the time the SDK asks for a new lease by itself, min(refresh_after, iat + (exp - iat) / 2)
//   40.6  hop and chain: one answer of a Quran Lab host that was not taken, as a report sends it (never a host's name:
//         `first` for a host under quranlab.ai, `standby` for any other), and the last 8 of an operation

/** 40.5: the checks this SDK applies, by route, in its order (a subset of the contract's closed set). */
export const CHECKS = Object.freeze([
  'not_json', 'schema:v', 'schema:lease', 'schema:iat', 'schema:exp', 'schema:refresh_after', 'schema:base', 'base_host',
  'format_version', 'signature', 'install_mismatch', 'release_mismatch', 'build_mismatch', 'key_id', 'model_mismatch',
  'expired_on_arrival', 'outer_tag', 'inner_tag', 'site_mismatch', 'node_cert_format', 'node_cert_signature', 'node_cert_kid',
  'node_cert_tier', 'node_cert_window', 'node_life', 'unwrap', 'lease_detail', 'manifest', 'core',
  'schema:challenge', 'schema:token', 'schema:install_cert', 'cert_format', 'cert_install',
]);

// qlcore.h (quranlab-core): the statuses, and qlc_detail's lease codes to their checks. 13 to 18 are the node lease's
// (section 36): a Core that does not have them never gives them
const QLC_E = Object.freeze({ ARG: -1, NOMEM: -2, STORAGE: -3, MANIFEST: -4, NEEDS_CONNECTION: -5, LEASE: -6, FILE: -7, ENGINE: -8, STOPPED: -9, KEYSTORE: -10, BUSY: -11 });
export const LEASE_DETAIL_CHECKS = Object.freeze({
  1: 'format_version', 2: 'signature', 3: 'install_mismatch', 4: 'release_mismatch', 5: 'build_mismatch', 6: 'key_id', 7: 'model_mismatch',
  8: 'expired_on_arrival', 10: 'outer_tag', 11: 'inner_tag', 12: 'site_mismatch', 13: 'node_cert_format', 14: 'node_cert_signature',
  15: 'node_cert_kid', 16: 'node_cert_tier', 17: 'node_cert_window', 18: 'node_life', 32: 'unwrap',
});
const STATUS_NAMES = Object.freeze({ [-1]: 'arg', [-2]: 'nomem', [-3]: 'storage', [-10]: 'keystore', [-11]: 'busy', [-7]: 'file', [-8]: 'engine' });

/**
 * 40.5: the check a failed qlc_lease_accept names, from its status and qlc_detail. The Core answers a lease whose anchor
 * is at or past its exp QLC_E_NEEDS_CONNECTION with QLC_D_LEASE_EXPIRED (expired_on_arrival), a lease the key store
 * cannot unwrap QLC_E_KEYSTORE with QLC_D_LEASE_UNWRAP, and every other refusal of the lease QLC_E_LEASE with its detail;
 * any other status is the manifest's or the device's.
 */
export function coreAcceptCheck(status, detail) {
  const d = Number(detail) | 0;
  if ((status === QLC_E.LEASE || status === QLC_E.NEEDS_CONNECTION || status === QLC_E.KEYSTORE) && LEASE_DETAIL_CHECKS[d]) return LEASE_DETAIL_CHECKS[d];
  if (status === QLC_E.LEASE || status === QLC_E.NEEDS_CONNECTION) return `lease_detail:${d}`;
  if (status === QLC_E.MANIFEST) return 'manifest';
  const name = STATUS_NAMES[status];
  return name ? `core:${name}` : `core:${Math.abs(Number(status) | 0)}`;
}

/** A route's own check that failed: the endpoint set reads it as the host unreachable (28.3), with its check. */
export function rejected(check) { return Object.freeze({ qlRejected: true, check: typeof check === 'string' ? check : null }); }
export const isRejected = (v) => !!v && typeof v === 'object' && v.qlRejected === true;

const B64URL = /^[A-Za-z0-9_-]*$/;
export const CHALLENGE = /^c1\.[0-9]{10}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{22}$/;
const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const DOMAINS = ['quranlab.ai', 'tajweedformer.com', 'quran-lab.com'];
// 28.1's allow-list as the reference reads it (a host already in lower case)
function allowedHost(h) {
  if (typeof h !== 'string' || !h || h.length > 253 || h !== h.toLowerCase() || h.endsWith('.')) return false;
  if (!h.split('.').every((x) => LABEL.test(x))) return false;
  return DOMAINS.some((d) => h === d || h.endsWith('.' + d));
}
const isInt = (v) => typeof v === 'number' && Number.isInteger(v);
const b64urlLen = (s) => (typeof s !== 'string' || !B64URL.test(s) || s.length % 4 === 1 ? null : Math.floor((s.length * 3) / 4));

/** `not_json` for a body that is not JSON, else the parsed value: { value } or { check }. */
export function jsonCheck(text) {
  try { return { value: JSON.parse(text) }; } catch (_) { return { check: 'not_json' }; }
}

/**
 * 40.5: the first check a 200 of POST /v1/model-key fails before the Core sees its lease (18.4.5, 28.4), or null.
 * `ownBase(base)`: a test build's own model host (the endpoint set's test seams, an http stand-in) is taken as it is.
 */
export function leaseAnswerCheck(text, { ownBase = null } = {}) {
  const j = jsonCheck(text);
  if (j.check) return j.check;
  const o = j.value;
  if (!o || typeof o !== 'object' || Array.isArray(o) || o.v !== 1) return 'schema:v';
  const n = b64urlLen(o.lease);
  if (!n || n > 4096) return 'schema:lease';
  for (const k of ['iat', 'exp', 'refresh_after']) if (!isInt(o[k])) return `schema:${k}`;
  const b = o.base;
  if (typeof ownBase === 'function' && typeof b === 'string' && ownBase(b)) return null;
  if (typeof b !== 'string' || !b || [...b].some((ch) => ch.charCodeAt(0) < 0x21 || ch.charCodeAt(0) > 0x7e) || b.includes('\\')
    || !b.startsWith('https://') || !b.endsWith('/') || !b.slice(8).includes('/') || b.slice(8).indexOf('/') === 0) return 'schema:base';
  const host = b.slice(8, b.indexOf('/', 8));
  // 28.4's rule for a base: its length, no `..`, no query, fragment or user, no port, a host of the allow-list
  if (b.length < 9 || b.length > 511 || b.includes('..') || /[?#@]/.test(b) || host.includes(':') || !allowedHost(host.toLowerCase())) return 'base_host';
  return null;
}

/** 40.5: a 200 of GET /v1/attest/challenge: the challenge in the strict form (18.4.1), or the check it fails. */
export function challengeCheck(text) {
  const j = jsonCheck(text);
  if (j.check) return j.check;
  const o = j.value;
  if (!o || typeof o !== 'object' || typeof o.challenge !== 'string' || !CHALLENGE.test(o.challenge)) return 'schema:challenge';
  return null;
}

/**
 * 40.5: a 200 of POST /v1/attest (`installKeys`: sent with the install keys, so the certificate is needed too). `cert`
 * ({ format(c), install(c) }, optional): the certificate's checks this SDK applies, its form and its install hash; this
 * SDK pins no certificate key, so cert_signature is not one of them.
 */
export function tokenCheck(text, installKeys = false, cert = null) {
  const j = jsonCheck(text);
  if (j.check) return j.check;
  const o = j.value;
  if (!o || typeof o !== 'object' || typeof o.token !== 'string' || !o.token.startsWith('qlt_')) return 'schema:token';
  if (installKeys && typeof o.install_cert !== 'string') return 'schema:install_cert';
  if (installKeys && cert) {
    if (!cert.format(o.install_cert)) return 'cert_format';
    if (!cert.install(o.install_cert)) return 'cert_install';
  }
  return null;
}

/**
 * 40.4: the time (the Core's clock, unix seconds) from which the SDK asks for a new lease by itself: the server's
 * refresh_after, or the lease's half-life when that comes first; refresh_after alone without an iat.
 */
export function renewDue(iat, exp, refreshAfter) {
  if (!Number.isFinite(iat) || iat === null || !Number.isFinite(exp) || exp <= iat) return refreshAfter;
  return Math.min(refreshAfter, iat + Math.floor((exp - iat) / 2));
}

// ---- 40.6 the cause chain ----
export const CHAIN_MAX = 8;
const STAGES = ['config', 'register', 'attest', 'lease', 'manifest', 'download', 'verify', 'storage', 'runtime', 'model_open', 'accelerator',
  'audio', 'session', 'sharing', 'events'];
const HOST_ROLES = ['api', 'models', 'web_frame'];
const TOKEN = /^[a-z][a-z0-9_]{0,31}$/;
const ERROR_NAME = /^[A-Za-z][A-Za-z0-9_.:$-]{0,47}$/;
const ERROR_CODE = /^[A-Za-z0-9_.:-]{1,32}$/;
const HOP_FIELDS = ['stage', 'host_role', 'host', 'http_status', 'reason', 'error_name', 'error_code'];

/** A hop's `host`: `first` for a host under quranlab.ai (28.1's first hosts), `standby` for any other. Never the name. */
export const hostOf = (name) => (name === 'quranlab.ai' || String(name).endsWith('.quranlab.ai') ? 'first' : 'standby');

/**
 * One hop as a report sends it ({ stage, reason, host_role?, host?, http_status?, error_name?, error_code? }, `host` a
 * host's name or already first/standby): each value held to 24.2's pattern for its field, a value that fails left out
 * (never cut); null for a hop whose stage or reason fails.
 */
export function hop({ stage, reason, host_role = null, host = null, http_status = null, error_name = null, error_code = null } = {}) {
  if (!STAGES.includes(stage) || typeof reason !== 'string' || !TOKEN.test(reason)) return null;
  const h = { stage };
  if (HOST_ROLES.includes(host_role)) {
    h.host_role = host_role;
    if (typeof host === 'string' && host) h.host = host.includes('.') ? hostOf(host) : host;
  }
  if (Number.isInteger(http_status) && http_status >= 100 && http_status <= 599) h.http_status = http_status;
  h.reason = reason;
  if (typeof error_name === 'string' && ERROR_NAME.test(error_name)) h.error_name = error_name;
  if (typeof error_code === 'string' && ERROR_CODE.test(error_code)) h.error_code = error_code;
  const out = {};
  for (const k of HOP_FIELDS) if (k in h) out[k] = h[k];
  return out;
}

/** The report's `chain`: the hops in the order they happened, the last CHAIN_MAX; null when there is none. */
export function chain(hops) {
  const kept = (Array.isArray(hops) ? hops : []).map((x) => hop(x || {})).filter(Boolean);
  return kept.length ? kept.slice(-CHAIN_MAX) : null;
}

/** A chain already made (stored with a report, crossed from the frame): each hop held to 40.6 again, with `host` only
 * `first` or `standby`; null when none is left. */
export function chainOf(c) {
  if (!Array.isArray(c)) return null;
  const kept = c.filter((h) => h && typeof h === 'object' && (h.host === undefined || h.host === 'first' || h.host === 'standby')).map((h) => hop(h)).filter(Boolean);
  return kept.length ? kept.slice(-CHAIN_MAX) : null;
}

/** diagnose()'s camelCase form of a chain (DIAGNOSIS_40 25.4). */
export function chainCamel(c) {
  const names = { host_role: 'hostRole', http_status: 'httpStatus', error_name: 'errorName', error_code: 'errorCode' };
  return (chainOf(c) || []).map((h) => Object.fromEntries(Object.entries(h).map(([k, v]) => [names[k] || k, v])));
}
