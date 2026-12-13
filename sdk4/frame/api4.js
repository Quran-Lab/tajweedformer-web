// The link to Quran Lab's API from the engine Worker, on Quran Lab's frame origin: the 3.x platform client
// (web/platform/client.js: register, the signed config, telemetry, the stop rules of SPEC 15.3) with the 4.0 parts:
//
//   - every request names the site the frame verified (x-qlab-site: <origin>), because the browser sends the
//     frame's own origin as Origin (docs/server-for-web-4.md, "The API and the frame origin");
//   - the app token comes from POST /v1/attest with the install keys (kept across page loads, keys.js and
//     lease-store.js), once per page load; the token is kept in memory only. The install certificate a lease rides on
//     is kept with the lease (lease-store.js): a stored certificate that still has more than 10 minutes is kept over
//     the `att none` one a new attest answers, so a page load within a Turnstile pass's life needs no new pass;
//   - GET /v1/attest/challenge and POST /v1/model-key (18.4.4 to 18.4.10).
import { QuranLab, PlatformError, acceptToken, acceptChallenge, MODEL_REFUSED_KEY } from '../../web/platform/client.js';
import { b64u } from '../shared/bytes.js';
import { keyIdOf, storedOwner } from '../shared/key-builds.js';
import { Telemetry4 } from './telemetry4.js';
import { productOf } from '../../web/platform/telemetry.js';
import { certField } from './lease-store.js';

export const SDK_VERSION_4 = '4.1.2';

// 40.5 cert_format: two base64url parts, the first the certificate's text with its install hash and exp (18.4.3)
function certFormat(c) {
  if (typeof c !== 'string') return false;
  const parts = c.split('.');
  if (parts.length !== 2 || !parts.every((x) => /^[A-Za-z0-9_-]+$/.test(x))) return false;
  const install = certField(c, 'install'), exp = certField(c, 'exp');
  return typeof install === 'string' && /^[0-9a-f]{64}$/.test(install) && typeof exp === 'string' && /^\d{1,12}$/.test(exp);
}
export const API_VERSION = 4;

/**
 * Section 50 (KEY_BUILDS_50.md 50.2 item 2, 4.1.2): a state view in which the records `keys` (the signed config, the
 * remembered refusal) are a key's: each is written with `tag`, the key it was asked under, and read only when it is this
 * Client's (storedOwner). One written before 4.1.2 names no key; the web keeps no app token, so it is this Client's.
 * A clear never removes another key's record. No tag (a key of no form, outside the Controller): the records as before.
 */
function ownedBy(state, keys, tag) {
  if (!tag) return state;
  const own = (v) => !v || typeof v !== 'object' || storedOwner(tag, typeof v.key === 'string' ? v.key : null)[1];
  return {
    get: (k) => { const v = state.get(k); return keys.includes(k) && !own(v) ? null : v; },
    set: (k, v) => {
      if (!keys.includes(k)) return state.set(k, v);
      if (v === null || v === undefined) { if (own(state.get(k))) state.set(k, null); return undefined; }
      return state.set(k, { ...v, key: tag });
    },
    flush: () => state.flush(),
  };
}

/** A state view that keeps some keys in memory only (the token: per page session in 4.0). */
function sessionOnly(state, keys) {
  const mem = new Map();
  return {
    get: (k) => (keys.includes(k) ? (mem.has(k) ? mem.get(k) : null) : state.get(k)),
    set: (k, v) => { if (keys.includes(k)) { if (v === null || v === undefined) mem.delete(k); else mem.set(k, v); } else state.set(k, v); },
    flush: () => state.flush(),
  };
}

// A request to Quran Lab's API (config, register, attest, the challenge, the lease, the origin check, events, reports)
// goes through the api hosts in their failover order (ENDPOINTS_40.md 28.3, sdk4/shared/endpoints.js): from 4.0.5 a host
// with no status after 10 s is not cut, the next host starts beside it (28.12), within a budget of 30 s; after the
// status, the answer has API_TIMEOUT_MS more, as the C SDK's 30 s. Before 4.0.1 nothing bounded it: a config route that hung made create() wait
// over a minute and a fresh model call longer, each until the network gave up. boundedFetch is the bound of
// before 4.0.1, kept for a caller of its own: a request that brings its own signal is left to it.
export const API_TIMEOUT_MS = 30_000;
export function boundedFetch(f, ms = API_TIMEOUT_MS) {
  return (url, init = {}) => {
    if (init.signal || typeof AbortController !== 'function' || !(ms > 0)) return f(url, init);
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), ms);
    return Promise.resolve(f(url, { ...init, signal: ac.signal })).finally(() => clearTimeout(t));
  };
}

export class QuranLab4 extends QuranLab {
  /**
   * @param {object} o  QuranLab's options, plus: site (the verified site origin), keys (InstallKeys), fetch; keyTag (the
   *   tag of the key's own stored state, section 50: key-builds.js keyTagOf; default the key id);
   *   desktop: { platform ('windows' | 'macos' | 'linux'), appId } for the Node path (sdk4/node): a desktop key's app,
   *   no x-qlab-site, the app id as the bundle id, the desktop platform in attest and lease bodies.
   */
  constructor(o) {
    const desktop = o.desktop && typeof o.desktop === 'object' ? o.desktop : null;
    const site = desktop ? null : o.site;
    const raw = o.fetch || globalThis.fetch.bind(globalThis);
    const fetch = desktop ? raw : (url, init = {}) => raw(url, { ...init, headers: { ...(init.headers || {}), 'x-qlab-site': site } });
    // no analytics option in 4.0: an `analytics` in the options is never read; the signed config's
    // flags.analytics is Quran Lab's only off switch
    const { analytics: _gone, desktop: _d, ...rest } = o;
    const platform = desktop ? desktop.platform : 'web';
    // PLATFORM_CLIENT 3 and 5 (web 4.0.5): the Node path names its package, `web`, on the config and register requests;
    // the frame's (a browser) names none
    // 28.12 (4.0.5): the health probe goes through the raw fetch: no x-qlab-site, so a browser sends it with no preflight
    super({ ...rest, fetch, probeFetch: raw, bundleId: desktop ? desktop.appId : site, platform, state: sessionOnly(ownedBy(o.state, ['config', MODEL_REFUSED_KEY], o.keyTag || keyIdOf(o.key)), ['token']), package: desktop ? 'web' : null,
      apiTimeoutMs: Number.isFinite(o.apiTimeoutMs) ? o.apiTimeoutMs : API_TIMEOUT_MS, lifecycle: { document: null, window: null } });
    this.analyticsOn = true;
    this.site = site;
    this.keys = o.keys;
    this.installCert = typeof o.cert === 'string' ? o.cert : null; // the certificate the stored lease rides on, or null
    // the groups of 17.8 and 17.9 the signed config switches off (flags.metrics: absent or true is on)
    const metricsOff = () => new Set(Object.entries((this.flags && this.flags.metrics) || {}).filter(([, v]) => v === false).map(([k]) => k));
    this.telemetry = new Telemetry4({ state: this.state, product: productOf(platform), platform, sdkVersion: SDK_VERSION_4,
      appVersion: this.appVersion, device: this.telemetry.device, clock: this.clock, enabled: this.analyticsOn, metricsOff, local: o.local });
    this.sdkVersion = SDK_VERSION_4;
    this.telemetry.onExpired = () => this._silent('events', 'expired');
  }

  /** The app token and the page session's install certificate: POST /v1/attest with the install keys (18.4.3). */
  token({ replace = false } = {}) {
    const now = this.clock() / 1000;
    const t = this._token;
    if (!replace && t && t.exp - now > 3600 && this.usableCert) return Promise.resolve(t.token);
    // 4.0.5: one attest at a time (the start's resume of an owed download and the launch both need the token, 38.5)
    if (this._attesting && !replace) return this._attesting;
    const p = this._attest(now, replace);
    this._attesting = p;
    const done = () => { if (this._attesting === p) this._attesting = null; };
    p.then(done, done);
    return p;
  }

  async _attest(now, replace = false) {
    const body = { platform: this.platform, bundle_id: this.bundleId, install_key: b64u(this.keys.spki), install_sign_key: b64u(this.keys.signSpki),
      install_sig: await this.keys.attestSig(null), install_hw: this.keys.hw };
    // 40.4 item 3, 40.5 (4.0.5): a 200 is taken only with a token and the install certificate, of its form and for these
    // install keys (this SDK pins no certificate key: the server's lease route checks its signature); else the next api
    // host is asked, and the check is named
    const cert = { format: certFormat, install: (c) => certField(c, 'install') === this.keys.installHex };
    const r = await this._call('POST', '/v1/attest', { auth: 'key', body, accept: acceptToken(true, cert) });
    this._token = { token: r.token, exp: now + (r.expires_in || 86400), attested: false };
    // (`replace`: a certificate the server refused is swapped for the new one in one step, never left empty between)
    if (typeof r.install_cert === 'string' && (replace || !this.certHolds())) this.installCert = r.install_cert;
    return r.token;
  }

  /** The certificate held is for these install keys and has more than 10 minutes left (by the device clock; a server
   * that disagrees answers install_cert_invalid, and the certificate is made again). */
  certHolds() {
    const c = this.installCert;
    if (typeof c !== 'string' || c === this._refusedCert) return false;
    const exp = Number(certField(c, 'exp'));
    return certField(c, 'install') === this.keys.installHex && Number.isFinite(exp) && exp - this.clock() / 1000 > 600;
  }

  /**
   * A fresh certificate (install_cert_invalid): attest again, the certificate held until the new one replaces it, so an
   * attempt of another build running meanwhile never sends none.
   */
  async reattest(cert = this.installCert) {
    this.refuseCert(cert);
    // (the certificate the refused request carried is marked; one another attempt has had since stays, and is used)
    if (this.usableCert) return this.token();
    this._token = null;
    return this.token({ replace: true });
  }

  /**
   * The certificate the server refused (install_cert_invalid): never sent or kept again, though it stays until an
   * attest replaces it (an attempt of another build already under way keeps the one it took). Only the one held is marked:
   * one no longer held needs no mark, and marking it cleared the mark of a held one the server still refuses.
   */
  refuseCert(cert = this.installCert) { if (cert && cert === this.installCert) this._refusedCert = cert; }
  /** The certificate to send and keep: the one held, unless the server refused it. */
  get usableCert() { return typeof this.installCert === 'string' && this.installCert !== this._refusedCert ? this.installCert : null; }

  /** GET /v1/attest/challenge with the app token (18.4.1 step 3): a challenge in the strict form, on any api host (40.4). */
  async challenge() {
    const r = await this._call('GET', '/v1/attest/challenge', { accept: acceptChallenge() });
    if (!r || typeof r.challenge !== 'string') throw Object.assign(new PlatformError(200, 'invalid_answer', 'no challenge in the answer'), { stage: 'lease', check: 'schema:challenge' });
    return r.challenge;
  }

  /**
   * POST /v1/model-key through the api order (28.3, 28.5). Returns { status, body, text, retryAfter, fallback, value }:
   * the caller decides on every status (18.4.10), because a stop on this route must reach the Core as the signed text
   * it is. `accept` (the lease answer's own check, 18.4.5: a base of the allow-list and a lease the Core takes): a 200
   * it does not take is unreachable on that host, and the next host is asked; `value` is what it took.
   */
  async modelKey(body, accept = null) {
    const token = await this.token();
    this._syncEndpoints();
    let r;
    try {
      r = await this.fetch(this.apiUrl + '/v1/model-key', { method: 'POST', redirect: 'error', qlAccept: accept, qlStage: 'lease',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    } catch (e) {
      if (e && (e.name === 'SdkError' || e.name === 'PlatformError')) throw e; // the answer's own check failed (the manifest)
      return { status: 0, body: null, text: '', error: e, fallback: !!e.qlFallback };
    }
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) { json = null; }
    if (r.status < 400) this.keyAccepted = true;
    // Retry-After of a 5xx or 429 (503 lease_unavailable: 30 s); a browser shows it only when the API exposes it
    let retryAfter = null;
    try { retryAfter = r.headers && typeof r.headers.get === 'function' ? r.headers.get('retry-after') : null; } catch (_) { retryAfter = null; }
    // 28.5: unreachable on every host, the largest Retry-After any of them gave
    if (Number.isFinite(r.qlRetryAfter) && r.qlRetryAfter !== null) retryAfter = String(r.qlRetryAfter);
    // held: the answer of a Retry-After hold (28.11 item 2), given again with no request
    // 40.5, 40.6 (4.0.5): a 2xx that no host's check took (`unreachable`), the first host's check, and the request's hops
    return { status: r.status, body: json, text, retryAfter, fallback: !!r.qlFallback, value: r.qlValue || null, held: !!r.qlHeld,
      unreachable: !!r.qlUnreachable, check: r.qlCheck || null, hops: Array.isArray(r.qlHops) ? r.qlHops : [] };
  }
}
