// The engine Worker's controller: everything of SDK 4.0 that runs on Quran Lab's origin, behind the frame.
//
//   init      the install keys and the lease kept from an earlier page load (lease-store.js) or new ones, the Core,
//             the platform client (register, signed config, telemetry); with no kept lease, the first lease's
//             challenge and invisible Turnstile start at once (4.0.1), so they run while the engine loads
//   model     config -> lease (attest, challenge, Turnstile at the first lease, POST /v1/model-key), and at the same
//             time the signed manifest and the ciphertext from the build's model folder (4.0.1, _preStart) ->
//             qlc_install per file once the Core holds the lease -> qlc_model_open; the model's public facts out
//   takes     start / push / finish / cancel: audio in, the engine's heads out; the recited detector fed per chunk
//   counts    the take's source (measured or app), the app's judgement, telemetry, all in one KV transaction
//
// It never hands out a model byte, a key, the lease or the certificate: the messages it answers carry public facts,
// heads and counts (protocol.js). Environment-agnostic: the Worker (worker.js) and the Node tests drive it alike.
import { utf8, fromUtf8, hex, unb64u, b64u, sha256, sha256Hex } from '../shared/bytes.js';
import { checkReport, takeCounts } from '../shared/recited.js';
import { createCore, QLC, CoreError, modelMask } from './core.js';
import { DayMath } from './learner.js';
import { InstallKeys } from './keys.js';
import { LeaseStore } from './lease-store.js';
import { QuranLab4, SDK_VERSION_4, API_TIMEOUT_MS } from './api4.js';
import { Endpoints, HEAD_MS, BUDGET_MS, NO_PROGRESS_MS, HOLD_MAX_S, retryAfterOf, noStatusReason } from '../shared/endpoints.js';
import { HEDGE_MS, hedged } from '../shared/hedge.js';
import { SplitDecide, splitSwitch, inShare, CONN_TYPES, connTypeOf } from '../shared/split.js';
import { errorClass, statusClass } from '../shared/classes.js';
import { ResourceTimings } from '../shared/timing.js';
import { FileBuf } from './filebuf.js';
import { SplitRun } from './split-file.js';
import { utcDay as utcDayOf } from '../../web/platform/telemetry.js';
import { StateStore, WithCoreFiles, MemoryFiles, storeFailure, BuildView, BUILD_HEX, inBuild, buildOf } from './stores.js';
import { PlatformError, MODELS_URL } from '../../web/platform/client.js';
import { MODEL_LIMIT_DETAIL, REJECTION_REASONS } from '../../web/api/errors.js';
import { tokenAnswer, integrityCode, integrityDetail, classify } from '../../web/platform/error-reports.js';
import { leaseAnswerCheck, coreAcceptCheck, rejected, renewDue, chainOf, chainCamel } from '../shared/checks.js';
import { MODEL_VERSION_RE, gunzip } from '../../web/tajweed/manifest.js';
import { trialErrorOf, trialOutcome, TrialCondition, HOLD_S, RE_LEASE_S, LEASE_FLOOR_S } from './update41.js';
import { packOf, PackReader, PACK_FILE, ayahExists, inflateBounded } from '../shared/reference-pack.js';
import { parseCode, engineCode, reportDetail } from '../shared/updates48.js';
import { keyTagOf, storedOwner, inUseOf, pruneKeeps, CURRENT, currentName, currentRecords } from '../shared/key-builds.js';

// A plain entry (calibration.json, the self-test set: 18.2.5) is kept on the device at its decoded path: production's
// builds store them gzip (calibration.json.gz, selftest/*.gz) and the Core reads the plain calibration at
// calibration.json (QLC_FORM_PLAIN). Up to 4.0.2 the gzip bytes were kept under the stored path: model.calibration was
// null and the sample clips none (fixed in 4.0.3). As Apple, Android and C do.
const plainPath = (f) => (f.encoding === 'gzip' && f.decoded ? f.decoded.path : f.path);
const plainSha = (f) => String(f.encoding === 'gzip' && f.decoded ? f.decoded.sha256 : f.sha256).toLowerCase();
// an entry's name in its build (4.1.0: the store holds it as `<build>/<name>`, stores.js): an encrypted entry's decoded
// path (its CDN and device forms), a plain one's plainPath
const storedPath = (f) => (f.encoding === 'qle1' ? f.decoded.path : plainPath(f));
const canInflate = () => typeof globalThis.DecompressionStream === 'function';
// 4.1.0: the blocks a download keeps of a file are keyed by its path and the first 16 hex of its SHA-256 (the KV record
// `part:<path>#<sha16>`, its blocks `<build>/<path>.part.<n>`), so a resume never joins blocks of another build's file at
// the same path to this one (which once failed checksum_mismatch). A record of 4.0.x is `part:<path>`, its blocks
// `<path>.part.<n>` (_keptBlocks reads them once).
const sha16 = (f) => String(f.sha256).toLowerCase().slice(0, 16);
// the reference pack's place in the store (section 43): never a 4.0.x file, a build's or a sweep's
const isPack = (name) => String(name).startsWith('reference/');
// a stored pack's key in its record: its sha256, or for a copy in memory its sha256 marked so (both may be kept)
const packKey = (p) => (p.memory ? `memory:${p.sha256}` : p.sha256);
/** A take id no take of this install ever has (take.next counts from 1): the blank take a reported take's units go to. */
export const BLANK_TAKE = 2 ** 52;

/** 4.1.0: the Web Lock name of a build a page of the site has open (_holdBuild), its build after it. */
export const BUILD_LOCK = 'quranlab-sdk4-build:';
/** 4.1.0: the Web Lock a page load holds while its trial's sentinel is set, its session after it. */
export const TRIAL_LOCK = 'quranlab-sdk4-trial:';
// the statuses of qlc_lease_accept that judge no lease: the kept one stays
const ACCEPT_NOT_JUDGED = new Set([QLC.E_BUSY, QLC.E_NOMEM, QLC.E_STORAGE, QLC.E_KEYSTORE, QLC.E_STOPPED]);
/** 4.1.0: the Web Lock a page load holds while its update window's mark is set. */
export const WINDOW_LOCK = 'quranlab-sdk4-window:';

/** 4.0.2: the hosted frame's app id, from the path its Worker was served from (/4/app/<12 hex>/worker.js), or null. */
export function frameAppOf(pathname) {
  const m = /^\/4\/app\/([0-9a-f]{12})\/[^/]+$/.exec(typeof pathname === 'string' ? pathname : '');
  return m ? m[1] : null;
}

// a file another page of the site holds (the store asked again already: it stays the call's failure)
const LOCKED = new Set(['NoModificationAllowedError', 'InvalidStateError']);
const INSTALL_WRITES = new Set(['opfs_put', 'opfs_write', 'opfs_commit', 'opfs_open']);
/**
 * 4.0.2: an install's OPFS write that failed for a reason other than another page holding the file (UnknownError
 * at opfs_put on iOS Safari 26/27, QuotaExceededError at opfs_write): { error_code, error_name } of the failure, and
 * the page load goes on in memory as a browser whose OPFS probe fails does. Else null.
 */
export function memoryFallbackOf(e) {
  const raw = e && e.qlReport ? e : e && e.cause && e.cause.qlReport ? e.cause : null;
  const t = raw && raw.qlReport;
  if (!t || t.stage !== 'storage' || t.reason === 'read' || !INSTALL_WRITES.has(t.error_code)) return null;
  const name = typeof raw.name === 'string' ? raw.name : '';
  if (LOCKED.has(name)) return null;
  return { error_code: t.error_code, ...(name && name !== 'Error' ? { error_name: name } : {}) };
}

/** The vocabularies the loader knows by the manifest's tokens_sha256 (the tokens file is encrypted in a protected
 * build, and the Core does not export the names yet: docs/core-requests.md, request 1). */
export const KNOWN_VOCABULARIES = Object.freeze({
  '66fe6eb81b15506270f9e3c6efb0724cda757cd54326f26ca4bcd6be4f3b2aa4': Object.freeze(['<blk>', '|', 'ء', 'ب', 'ت',
    'ث', 'ج', 'ح', 'خ', 'د', 'ذ', 'ر', 'ز', 'س', 'ش', 'ص', 'ض', 'ط',
    'ظ', 'ع', 'غ', 'ف', 'ق', 'ك', 'ل', 'م', 'ن', 'ه', 'و', 'ي', 'ں',
    'a', 'i', 'u', 'aa', 'ii', 'uu', '<foreign>']),
});

const ENGINE_ROLES = new Set(['weights', 'frontend', 'graph', 'graph-data', 'frames', 'tokens', 'layout', 'reference']);
/**
 * 18.4.7.3 (SDK 4.0.2, contract dd76474): the wait in seconds before the next background lease attempt after a failed
 * one (a 5xx, a 429, no answer): uniform in [600, 1800], drawn afresh at each failure (`random`, in [0, 1)), so installs
 * that failed together do not come back together. A Retry-After (seconds) is the floor: the wait is the larger of it and
 * the draw, never shorter. (4.0.1: 1, 5 and 30 minutes, 2 hours, then 6, and a Retry-After replaced the step, so 503
 * lease_unavailable's 30 s made every install past refresh_after ask again every 30 s during an outage.)
 */
export function leaseBackoffS(retryAfter = null, random = Math.random) {
  const draw = 600 + Math.floor(Math.min(Math.max(Number(random()) || 0, 0), 0.999999) * 1201);
  return Number.isFinite(retryAfter) && retryAfter > 0 ? Math.max(draw, Math.min(retryAfter, HOLD_MAX_S)) : draw;
}

/**
 * 4.0.2: the server's issue time (seconds) of a binary lease (18.4.6: magic 4, version 2, flags 2, lease_id 16, then
 * iat, exp, refresh_after, 8 bytes each, little-endian), or null; taken only when its exp is the one the Core read.
 */
export function leaseIat(bytes, exp) {
  try {
    if (!bytes || bytes.length < 48) return null;
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const iat = Number(dv.getBigInt64(24, true)), e = Number(dv.getBigInt64(32, true));
    return e === exp && Number.isSafeInteger(iat) && iat > 0 ? iat : null;
  } catch (_) { return null; }
}

/** An error the loader turns into a TajweedError with this code (web/api/errors-catalogue.js). */
export class SdkError extends Error {
  constructor(code, detail = '', extra = {}) { super(detail || code); this.name = 'SdkError'; this.code = code; Object.assign(this, extra); }
}

const certField = (cert, field) => {
  try {
    const text = fromUtf8(unb64u(String(cert).split('.')[0]));
    const line = text.split('\n').find((l) => l.startsWith(field + ' '));
    return line ? line.slice(field.length + 1) : null;
  } catch (_) { return null; }
};

export class Controller {
  /**
   * @param {object} o
   * @param {string} o.key  the developer key (a web key)
   * @param {string} o.site  the site origin the frame verified (the handshake of frame.js)
   * @param {object} o.files  the file store (stores.js)
   * @param {object} o.kv  the KV backend (stores.js: IndexedDbKV or MemoryKV)
   * @param {Function} o.coreFactory  the verified Core module's factory; o.coreWasm its verified bytes
   * @param {(q: {action: string, cdata: string}) => Promise<string|null>} [o.turnstile]  a Turnstile token (frame.js)
   * @param {() => void} [o.turnstilePrepare]  the frame loads Turnstile's script now (frame.js), before a token is asked
   */
  constructor(o) {
    this.o = o;
    this.clock = o.clock || (() => Date.now());
    this.timers = o.timers || { setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: (t) => clearTimeout(t) };
    // 4.0.5: the files whose SHA-256 the split run already checked against the signed manifest (35.7), and what _get
    // knows of each file it returned (the host of its last byte, whether it moved: 34.9.7)
    this._verified = new WeakSet();
    this._got = new WeakMap();
    // 34.9.1 item 4, 37.3 (4.0.5): the frame Worker's resource timings (none in Node, none in a page of the app)
    this.timings = o.timings || new ResourceTimings();
    this.emit = o.emit || (() => {});
    this.model = null; // the open model's facts and its manifest
    this.take = null;
    this.lastTake = null;
    // the page session's ayah sets (the session of 17.8 and 17.9 is the page session): judged ayahs
    // for 17.9's first and repeat, measured ayahs for 17.8's repeat_ayahs
    this.session = { seen: new Set(), recited: new Set() };
    this.leaseInfo = null;
    // 4.1.0, section 44: the kept leases (44.1: each build's last lease the Core accepted, its bytes and record, for the
    // build in use and a new build's trial), the build whose lease the Core holds, the kept leases the Core refused at a
    // put-back, the time of each build's last good lease (44.6 item 5), and the update window running (44.5)
    this._kept = new Map();
    this._coreBuild = null;
    this._keptRefused = new Set();
    this._leaseGood = new Map();
    this._attempts = new Map(); // the lease attempt in flight for each build
    this._askedInUse = new Map(); // build -> whether its attempt in flight was asked while it was the build in use
    this._attemptTold = new Set(); // the builds whose attempt in flight was told to the Core already (unreachable at 10 s)
    this._win = null;
    // (this page load's or process's own id: device forms are fresh only in the process that
    // installed them (44.1), and a trial's sentinel names the one that runs it)
    this._session = hex(globalThis.crypto.getRandomValues(new Uint8Array(8)));
    this.turnstilePassed = false;
    this.lastError = null;
    // 18.4.7.3: the lease attempts that failed in a row, and when the next background one may go (ms of this.clock); a
    // lease the Core accepts or a verified stop ends the row. Kept in the SDK's state (28.11 item 3, _setRow; init reads it)
    this.leaseRow = { n: 0, at: 0 };
    // 4.0.2: the count of stops (a verified stop, a stop the API answered on any route) of this client (_purge)
    this._stopGen = 0;
    // the endpoint set of this process (ENDPOINTS_40.md 28.1): the api and models hosts, their sticky hosts, the last
    // failover. o.endpoints: one made by the caller (the Node worker, which also asks the web_frame hosts for the
    // engine), or a test's { hosts, origins }; else the built-in lists, a test build's apiUrl and modelsUrl replacing them
    const head = Number.isFinite(o.apiTimeoutMs) && o.apiTimeoutMs > 0 ? Math.min(HEAD_MS, o.apiTimeoutMs) : HEAD_MS;
    this.ep = o.endpoints instanceof Endpoints ? o.endpoints
      : o.endpoints && typeof o.endpoints === 'object' ? new Endpoints({ headMs: head, ...o.endpoints, clock: () => this.clock() })
        : Endpoints.fromSeams({ apiUrl: o.apiUrl || null, modelsUrl: o.modelsUrl || null, clock: () => this.clock(), headMs: head });
    // one sticky host per role for the page (28.3): when an answer moves this Worker's api or models P, the page's
    // other endpoint set (the host page's sharing link) is told, and it tells this one (adoptEndpoints)
    this.ep.onChange = () => { try { this.emit({ ev: 'endpoints', state: this.ep.share() }); } catch (_) { /* never in the way */ } };
    // 37.3 (4.0.5): the API's requests read their connection and version from the same collector (the frame Worker's)
    if (this.timings.perf && !this.ep.timings) this.ep.timings = this.timings;
  }

  /**
   * Plan A2 (SDK 4.0.5, as Apple's c4e638a): one GET /v1/health to the api role's P, sent without waiting and its answer
   * ignored, so the launch's first call (attest, register, the config) finds the connection and its TLS open: a browser
   * and Node's fetch keep it for the requests after (Node's keep-alive is its fetch's own, 4 s idle by default). Through
   * the raw fetch: no failover, no hold, no count, nothing of the install (no key, no token, no site). Its body is read to
   * the end, so the connection goes back to the pool. A browser's no-cors request needs no CORS answer to open it. Not
   * for a test build that turns it off (o.preconnect false) or a stand-in that is not an api host.
   */
  _preconnect() {
    if (this.o.preconnect === false) return;
    try {
      const f = this.o.fetch || globalThis.fetch;
      if (typeof f !== 'function') return;
      const url = this.ep.origin(this.ep.roles.api.p) + '/v1/health';
      const node = !!(globalThis.process && globalThis.process.versions && globalThis.process.versions.node);
      Promise.resolve()
        // (a browser's no-cors request keeps the default redirect, follow: WebKit refuses no-cors with any other, so the
        // connection was never opened there and every page logged two console errors; Node's refuses redirects)
        .then(() => f.call(globalThis, url, node ? { redirect: 'error' } : { mode: 'no-cors' }))
        .then((r) => (r && typeof r.arrayBuffer === 'function' ? r.arrayBuffer() : null))
        .catch(() => {});
    } catch (_) { /* never in the way */ }
  }

  /** The page's other endpoint set moved its api or models P (Endpoints.share): taken here too. */
  adoptEndpoints(state) { return this.ep.adopt(state); }

  /**
   * The page session: install keys, the platform client's launch (attest with the keys, register, the signed
   * config), then the engine the config names for this site (o.engine, or o.loadEngine(config): a verified module
   * factory and its bytes), then the Core.
   */
  async init(args = {}) {
    const o = this.o;
    const t0 = this.clock();
    // plan A2 (4.0.5): the API's connection opened now, while the state is read, so the launch's first call finds it
    this._preconnect();
    this.state = await StateStore.open(o.kv);
    // (a write that never ends is given up after the save bound, so the writes after it go on)
    this.state.writeBoundMs = Number.isFinite(o.leaseSaveWaitMs) ? o.leaseSaveWaitMs : LEASE_SAVE_WAIT_MS;
    // section 50 (4.1.2): the tag of this key (its id) that its stored config, its remembered refusal and its
    // current-build record carry; a current-build record written before 4.1.2 is adopted now, at the first read
    this.keyTag = await keyTagOf(o.key);
    this._adoptCurrent();
    // 18.4.7.3, 28.11 item 3 (4.0.2): the row of failed lease attempts an earlier page load or process left, with its next
    // attempt, so this one waits as that one would have (a time more than 6 h ahead of the clock: one that moved back,
    // read as now)
    const row = this.state.get('lease.row');
    if (row && Number.isInteger(row.n) && row.n > 0 && Number.isFinite(row.at)) {
      const now = this.clock();
      this.leaseRow = { n: row.n, at: row.at - now > HOLD_MAX_S * 1000 ? now : row.at };
    }
    // the lease of an earlier page load of this site (lease-store.js): its install keys, certificate and the Core's
    // saved state; none (or o.leaseStore false): new keys, as a first visit
    const wall = o.coreClock && typeof o.coreClock.wall === 'function' ? () => o.coreClock.wall() : this.clock;
    // (o.leaseStore: a store of the same shape, the Node path's: sdk4/node/store.js)
    this.store = o.leaseStore === false || o.keys ? null : o.leaseStore && typeof o.leaseStore.load === 'function' ? o.leaseStore
      : new LeaseStore(this.state, { key: o.key, site: o.site, clock: wall });
    const kept = this.store ? await this.store.load() : null;
    this.kept = kept ? kept.why : 'off';
    this.keys = o.keys || (kept && kept.keys) || await InstallKeys.create();
    this.ql = new QuranLab4({ key: o.key, keyTag: this.keyTag, site: o.site, apiUrl: o.apiUrl, modelsUrl: o.modelsUrl, endpoints: this.ep, fetch: o.fetch, clock: this.clock, state: this.state,
      trustedKeys: o.trustedKeys, appVersion: o.appVersion, appBuild: o.appBuild, autoSend: o.autoSend, apiTimeoutMs: Number.isFinite(o.apiTimeoutMs) ? o.apiTimeoutMs : API_TIMEOUT_MS,
      debug: o.debug, keys: this.keys, local: o.local, cert: kept ? kept.cert : null, desktop: o.desktop || null });
    // 4.0.2: the hosted frame's app id on every report this page load makes (the Worker passes it; Node has none)
    if (typeof o.frameApp === 'string' && this.ql.errors) this.ql.errors.frame = o.frameApp;
    this._watchStores();
    // a certificate of a Turnstile pass still holds: the leases of this page ride on it with no new token (18.4.9)
    this.turnstilePassed = !!(kept && kept.cert && certField(kept.cert, 'att') === 'turnstile' && this.ql.certHolds());
    // 4.0.1: a page with no kept lease and no pass asks for a lease, and Turnstile is the slow part of that (seconds of a
    // fresh open, with nothing else running). Its script loads from the frame now, during the launch
    const leaseAhead = !o.desktop && typeof o.turnstile === 'function' && !this.turnstilePassed && !(kept && kept.lease);
    if (leaseAhead && typeof o.turnstilePrepare === 'function') { try { o.turnstilePrepare(); } catch (_) { /* never in the way */ } }
    // a stop the API answers on any route (15.3, 18.4.10: "works as in 3.x") removes the model's files and the kept
    // lease, here as in the lease route's signed stop
    this.ql.onModelStop = () => { this._purge({ stop: true }).catch(() => {}); };
    // an analytics session a killed page left open is closed first, into its own day (17.8 session_s)
    this.ql.telemetry.closeSession();
    // 4.1.0: the files a 4.0.x SDK stored by decoded path alone, read once (before the resume names any file)
    await this._layout(kept && kept.lease && kept.lease.src ? kept.lease.src.build : null);
    // CONTINUITY_40.md 38.5 (4.0.5): every owed download resumes now, beside the launch and never behind it (the token
    // it needs comes with its first request; the hosts' order and P from the config in force on the device)
    this._initAt = t0;
    this._resuming = this._resumeOwed().catch(() => {});
    await this.ql.launch();
    // 4.0.1: and the first lease's challenge and invisible Turnstile start now, while the engine loads and the page
    // gets to its model call; that lease uses them (_leaseOnce) while they are fresh (EARLY_MAX_MS)
    this._early = null;
    if (leaseAhead && !this.ql.modelRefusal && !this.ql.stopped && this.ql.config && this.ql.config.recommended) {
      this._early = this._earlyTurnstile();
      this._early.catch(() => {});
    }
    let engine;
    // 48.4: the engine of this site's last good start, tried after the config's own two builds
    const goodEngine = this.state.get('engine.good');
    try { engine = o.engine || await o.loadEngine(this.ql.config, { good: typeof goodEngine === 'string' ? goodEngine : null }); } catch (e) {
      // every engine build failed: reported (the server's rollback reads these), sent now, then the failure
      this._engineFailures(e.failures);
      await this.ql.flush().catch(() => {});
      throw e;
    }
    this._engineFailures(engine.failures);
    this._engineFellBack(engine.failures, engine.id);
    this.engine = { id: engine.id || null, variant: engine.variant || 'st', why: engine.why || null };
    // (48.1 item 4: the files it was read from, for the frame cache's keep at the good start)
    this._engineUrls = Array.isArray(engine.urls) ? engine.urls.filter((x) => typeof x === 'string') : [];
    this.files = new WithCoreFiles(o.files, this.state);
    // (a stop in force: the kept state is not handed back; the record was cleared when the stop came)
    this.core = await createCore({ factory: engine.factory, wasm: engine.wasm || null, files: this.files, keys: this.keys,
      state: kept && kept.coreState && !this.ql.modelRefusal ? kept.coreState : null, signals: o.signals || 0, clock: o.coreClock || null });
    // the site the frame verified (the handshake's event.origin, checked against ancestorOrigins): a web lease is
    // accepted only for that site (spec fix 15)
    // (a desktop app, the Node path, has no site: its leases are never web leases)
    if (!o.desktop) this.core.setSite(o.site);
    // a stored lease the Core took back with its state (the same release, the same install key): used as this page's
    // lease, never asked for again until its refresh_after (18.4.7) or its end
    let restored = false;
    if (kept && kept.coreState && kept.lease && !this.ql.modelRefusal) {
      let st = null;
      try { st = this.core.tick(); } catch (_) { st = null; }
      if (st && st.hasLease && !st.stopped) {
        const l = kept.lease;
        // 4.1.0 (44.1): the kept leases, their bytes as the Core accepted them, and the build whose lease the Core holds
        // (a window that died after another build's lease was accepted leaves its mark: _updateAtStart puts back)
        for (const k of Array.isArray(l.kept) ? l.kept : []) {
          try {
            if (k && BUILD_HEX.test(String(k.build)) && typeof k.bytes === 'string' && Number.isFinite(k.exp) && k.src) this._kept.set(k.build, { ...k, bytes: unb64u(k.bytes) });
          } catch (_) { /* one that does not read is no kept lease */ }
        }
        this._coreBuild = BUILD_HEX.test(String(l.core || '')) ? l.core : l.build;
        // the Core may hold another build's lease than the one in use (a rescue, a window with no model open): the lease
        // in use keeps its own exp and refresh_after, and the key agreement prepared is that of the lease the Core holds
        const other = this._coreBuild !== l.build ? this._kept.get(this._coreBuild) : null;
        this.leaseInfo = { exp: other && Number.isFinite(l.exp) ? l.exp : st.exp, refreshAfter: other && Number.isFinite(l.refreshAfter) ? l.refreshAfter : st.refreshAfter,
          iat: Number.isFinite(l.iat) ? l.iat : null, base: l.base, build: l.build, man: null, eph: new Uint8Array(l.eph),
          anchorD: l.anchorD, src: { build: l.src.build, version: l.src.version, modelId: l.src.modelId, keyId: l.src.keyId, pin: null }, restored: true };
        await this.keys.prepareAgree(other ? this.core.eph(other.bytes) : this.leaseInfo.eph);
        restored = true;
      }
    }
    this.kept = restored ? 'restored' : this.kept === 'restored' ? 'no_lease' : this.kept;
    // 44.6 item 5: the time of each build's last good lease, read back (a value read never lowers the one in memory)
    const good = this.state.get('lease.good');
    if (good && typeof good === 'object') for (const [b, at] of Object.entries(good)) if (BUILD_HEX.test(b) && Number.isFinite(at)) this._leaseGood.set(b, Math.max(at, this._leaseGood.get(b) || 0));
    // 44.4, 44.5 item 2: before any open, a window that died after another build's lease was accepted puts the build in
    // use's lease back, and a trial that died with its sentinel set is counted
    await this._updateAtStart().catch(() => {});
    this._watchOnline();
    // The data piece (R9, 18.6.7, spec fix 16 in Core c3): the Core keeps its pieces (in force, pending, last good) in
    // its own saved state, which comes back with the lease (lease-store.js). The frame keeps no piece of its own and
    // hands none at a start: under fix 16 a piece handed at a start would only be pending. (Before c3 the frame
    // mirrored the rule and kept the last good piece under core.piece; that key is dropped.)
    if (this.state.get('core.piece') !== null) this.state.set('core.piece', null);
    // failures the loader saw while no frame answered (ERRORS_40.md section 24): reported from here, once
    this._loaderFailures(args && args.pending);
    await this.state.flush();
    // the keys of a new install are kept at once (no lease yet), so a page closed before its first lease still makes
    // one install
    if (!restored) await this._persist();
    this.initMs = this.clock() - t0;
    return { sdk: SDK_VERSION_4, core: this.core.version, notice: this.core.notice, engine: this.engine,
      config: this.ql.config ? 'fresh' : 'none', stopped: this.ql.stopped || null, initMs: this.initMs, lease: this.kept,
      // the api and models P this start found (28.3): the page's sharing link starts from them
      endpoints: this.ep.share() };
  }

  /**
   * Keep the install keys, the certificate, the Core's saved state and what the frame knows of the lease, for the next
   * page load (lease-store.js). Called after each step that changes them; never throws, never in the way.
   */
  _persist() { return this._bounded(this._save()); }

  // the record's save as it runs (4.0.2: never rejects; a failure is said through the store's onFailure)
  _save() {
    if (!this.store || !this.core || !this.core.ptr) return Promise.resolve();
    try {
      let now = null;
      if (!this.take) { try { now = this.core.tick().now; } catch (_) { now = null; } }
      const li = this.leaseInfo;
      const lease = li && li.eph ? { build: li.build, base: li.base, exp: li.exp, refreshAfter: li.refreshAfter, iat: Number.isFinite(li.iat) ? li.iat : null, eph: li.eph, anchorD: li.anchorD,
        src: { build: li.src.build, version: li.src.version, modelId: li.src.modelId, keyId: li.src.keyId },
        // 4.1.0 (44.5 item 1): the kept leases with the lease state, so a page that dies in a window finds them
        kept: this._keptRecords(),
        // (the build whose lease the Core holds, saved with the Core's state at every accept and put-back:
        // after a rescue or a window with no model open it is the new build's while the lease in use names the old)
        core: this._coreBuild || li.build } : null;
      this._persistedSaves = this.core.saves;
      return Promise.resolve(this.store.save({ keys: this.keys, coreState: this.core.state, coreNow: now, cert: this.ql.usableCert, lease,
        mirror: null })).catch((e) => this._saveFailed(e));
    } catch (e) { this._saveFailed(e); return Promise.resolve(); }
  }

  // a flush of the state on the window's and the take's paths, waited for at most leaseSaveWaitMs: the
  // lease's save shares the StateStore's queue, and an IndexedDB transaction that never ends (iOS) held every flush
  // behind it. The writes go on behind; the state is this page's in memory meanwhile
  _flushBounded() { return this._bounded(this.state.flush().catch(() => {})); }
  // whether `key`'s write landed: its own write waited for at most the save bound from when it begins (the writes queued
  // ahead of it take their own turns first); false when it did not end within that bound, or failed
  async _landed(key) {
    this.state.flush();
    const w = this.state.writeOf(key);
    if (!w) return !this.state.dirty.has(key);
    await w.started;
    return (await this._bounded(w.done)) === true;
  }
  // `p` waited for at most `ms` (a real timer); never throws
  _within(p, ms) {
    let t = null;
    return Promise.race([Promise.resolve(p).catch(() => {}), new Promise((r) => { t = setTimeout(r, ms); if (t && typeof t.unref === 'function') t.unref(); })]).finally(() => clearTimeout(t));
  }
  // `p`, or the window's end when it comes first (a take or an app call never waits on a window's step)
  _untilEnded(win, p) { return win ? Promise.race([p, new Promise((r) => { if (win.cancel.on) r(); else win.cancel.hooks.add(r); })]) : p; }

  _saveFailed(e) { try { if (this._storeTold) this._storeTold(storeFailure(e, 'lease_save')); } catch (_) { /* never in the way */ } }

  // 4.0.2: a wait for the lease record's save, at most leaseSaveWaitMs (a real timer): the record serves the next page
  // load, so a save that fails or never ends (IndexedDB on iOS) never fails or holds up this call; it goes on behind
  _bounded(p) {
    const ms = Number.isFinite(this.o.leaseSaveWaitMs) ? this.o.leaseSaveWaitMs : LEASE_SAVE_WAIT_MS;
    let t = null;
    return Promise.race([p, new Promise((r) => { t = setTimeout(r, ms); if (t && typeof t.unref === 'function') t.unref(); })]).finally(() => clearTimeout(t));
  }

  // 4.0.2: the lease attempt in flight and the save of a lease it took, waited for at most `ms` (a real timer: close()
  // must end however the page's timers are driven); never throws
  async _settleLease(ms) {
    const pending = [...this._attempts.values(), this._leaseSaving].filter((p) => p && typeof p.then === 'function').map((p) => p.catch(() => {}));
    if (!pending.length) return;
    let t = null;
    await Promise.race([Promise.all(pending), new Promise((r) => { t = setTimeout(r, ms); if (t && typeof t.unref === 'function') t.unref(); })]);
    clearTimeout(t);
    if (this._leaseSaving) await Promise.race([this._leaseSaving.catch(() => {}), new Promise((r) => { const u = setTimeout(r, ms); if (u && typeof u.unref === 'function') u.unref(); })]);
  }

  /** ERRORS_40.md section 24: a failure the loader is given, with the code it gets (serve.js). Never throws. */
  reportFailure(err, code) {
    try { if (this.ql && code && code !== 'invalid_argument') this.ql.reportFailure(err, { code }); } catch (_) { /* never in the way */ }
    // 34.9.2 item 5: a download that failed sends its hosts body, then its error report, at once
    if (this._dlFailed) {
      this._dlFailed = false;
      if (this._dlFailTimer) { this.timers.clearTimeout(this._dlFailTimer); this._dlFailTimer = null; }
      this._sendAfterDownload(true);
    }
  }

  /**
   * 4.0.2: the stores' failures that stop no call are silent error reports, stage storage (ERRORS_40.md 24.1): a file
   * store or IndexedDB the browser refused at the start, so this page load keeps them in memory (reason unavailable,
   * error_code the probe that failed, error_name the browser's error), and a write of the SDK's own records that
   * failed and is written again later (the state, the file index, the lease record). Each failure once per page load
   * (a report is itself written to the state: a store that keeps failing must not report each time).
   */
  _watchStores() {
    const seen = new Set();
    const told = (e) => {
      const t = (e && e.qlReport) || {};
      const k = `${t.reason}|${t.error_code}|${e && e.name}`;
      if (seen.has(k)) return;
      seen.add(k);
      try { this.ql.reportFailure(e, { silent: true }); } catch (_) { /* never in the way */ }
    };
    this._storeTold = told;
    for (const s of [this.o.files, this.state, this.store]) { if (s && typeof s === 'object') { try { s.onFailure = told; } catch (_) { /* a store that takes none */ } } }
    for (const x of [this.o.files, this.o.kv]) {
      const u = x && x.unavailable;
      if (u && typeof u.error_code === 'string') { try { this.ql._silent('storage', 'unavailable', { error_code: u.error_code, ...(u.error_name ? { error_name: u.error_name } : {}) }); } catch (_) { /* never in the way */ } }
    }
    if (this.state && this.state.loadFailed) told(this.state.loadFailed);
  }

  // the loader's own failures of earlier page loads (a frame that did not answer): stage, reason, code, error_name
  _loaderFailures(list) {
    for (const f of Array.isArray(list) ? list.slice(0, 8) : []) {
      if (!f || typeof f !== 'object' || typeof f.reason !== 'string' || typeof f.code !== 'string') continue;
      try { this.ql._occur({ stage: 'runtime', reason: f.reason, code: f.code, ...(typeof f.error_name === 'string' ? { error_name: f.error_name } : {}) }); } catch (_) { /* never in the way */ }
    }
  }

  /**
   * An engine build that did not load (docs/server-for-web-4.md 5): one issue per build and cause and UTC day, kind
   * `engine_failed`, code `engine_load_failed:<engine id>:<cause>` (cause: index, signature, sha256, fetch, compile).
   */
  _engineFailures(list) {
    for (const f of Array.isArray(list) ? list : []) {
      if (f && typeof f.id === 'string' && typeof f.cause === 'string') this.ql.reportIssue('engine_failed', `engine_load_failed:${f.id}:${f.cause}`);
    }
  }

  /**
   * 48.5 (web 4.1.1): each engine build that failed before the one that loaded is also one update_failed report,
   * engine:<failed>:<cause>:<loaded> (cause `cache` when the Worker is offline), once per code and UTC day.
   */
  _engineFellBack(list, loaded) {
    if (!Array.isArray(list) || !list.length || typeof loaded !== 'string') return;
    const offline = globalThis.navigator && globalThis.navigator.onLine === false;
    for (const f of list) {
      if (!f || typeof f.id !== 'string' || f.id === loaded) continue;
      const code = engineCode(f.id, offline ? 'cache' : f.cause, loaded);
      if (code) { try { this.ql.reportFellBack(code, reportDetail(this.o.loaderVersion || null)); } catch (_) { /* never in the way */ } }
    }
  }

  /**
   * 48.5 item 4 (the loader's `fell` call): the loader's fallback reports, each { code, day, loader }, sent as
   * update_failed issues (once per code and day). Answers how many it took (every well-formed one: a report already sent
   * today is taken too, so the loader drops it).
   */
  fell(a = {}) {
    let took = 0;
    for (const r of Array.isArray(a.fell) ? a.fell.slice(0, 8) : []) {
      if (!r || !parseCode(r.code) || parseCode(r.code).family !== 'app') continue;
      took++;
      try { this.ql.reportFellBack(r.code, reportDetail(typeof r.loader === 'string' ? r.loader : null), typeof r.day === 'string' ? r.day : null); } catch (_) { /* never in the way */ }
    }
    if (took) this.ql.flush().catch(() => {});
    return { took };
  }

  /**
   * 48.3 item 6 and 48.4: the page session's first model open that succeeded is its good start: the engine it ran is
   * this site's last good one, and its files go to the frame cache (the Worker hands them to the frame). Once per page.
   */
  _goodStart() {
    if (this._good) return;
    this._good = true;
    try { if (this.engine && this.engine.id) this.state.set('engine.good', this.engine.id); } catch (_) { /* never in the way */ }
    try { if (typeof this.o.onGoodStart === 'function') this.o.onGoodStart({ engineFiles: this._engineUrls || [] }); } catch (_) { /* never in the way */ }
  }

  // ------------------------------------------------------------------ the files of each build (4.1.0)

  /** A file's name in the store: `<build>/<path>`, or the path alone for the build a 4.0.x SDK stored (_layout). */
  _name(build, path) { return build && build === this._legacy ? path : inBuild(build, path); }
  /** One build's files in the store (stores.js BuildView). */
  _fs(build) { return new BuildView(() => this.o.files, build, !!build && build === this._legacy); }
  // the committed files a Core call for `build` may read (OpfsFiles.open's `only`)
  _only(build) { return build && build === this._legacy ? (p) => buildOf(p) === null && !isPack(p) : (p) => buildOf(p) === build; }

  /**
   * One Core call that reads or writes `build`'s files (an install, the model open, the recited index, the reference
   * data): the Core's view named in the build (WithCoreFiles.at), the store opened around it (OPFS: a sync handle per
   * file; `writes` the files it writes) and closed after. In the queue of the store's writes (_serial): a download's put
   * or drop closes every handle when it ends, and one that ended between the open and the call left the Core without
   * its handles (from 4.1.0 a new build downloads while the open model is used). `fn` gets the names another page of
   * the site held past the store's wait (OpfsFiles.busy).
   */
  _withFiles(build, fn, writes = []) {
    return this._serial(async () => {
      this.files.at(build, !!build && build === this._legacy);
      const f = this.o.files;
      try {
        await f.open(writes.map(([form, p]) => [form, this._name(build, p)]), this._only(build));
        return fn(Array.isArray(f.busy) ? f.busy : []);
      } finally { await f.close(); }
    });
  }

  // the signed manifest stored for `build` (parsed), or null; the source of the build it names, or null
  _storedManifest(build) {
    const text = build ? this.state.get(`manifest:${build}`) : null;
    if (!text) return null;
    try { const m = JSON.parse(text); return m && Array.isArray(m.files) ? m : null; } catch (_) { return null; }
  }
  _storedSource(build) {
    const m = this._storedManifest(build);
    if (!m || !m.encryption || typeof m.version !== 'string' || typeof m.model_id !== 'string') return null;
    return { build, version: m.version, modelId: m.model_id, keyId: m.encryption.key_id, pin: null };
  }
  // the build of a verified manifest (_manifest names it; else from its bytes, as the build is defined)
  async _manBuild(man) { return man.build || (man.build = (await sha256Hex(man.bytes)).slice(0, 40)); }

  /**
   * 4.1.0, once per install (the record files.layout): the files a 4.0.x SDK stored by decoded path alone. They are one
   * build's, and are read as that build's where they lie (files.legacy) for as long as its device forms pass their tags
   * at the open; they go with their build when another becomes current (_sweep). Which build is never guessed and never
   * a reason to drop them (a device that took a new build of its version has two manifests or more, and the kept lease can be
   * gone): the candidates in order (_legacyCandidates) are read as the first, the Core's tags at the open decide, a tag
   * failure moves them to the next (_nextLegacy, _open), and only when every candidate failed are they dropped and the
   * build installed under its own name. With no manifest stored, the build the first open asks for is the candidate
   * (`pending`). So a learner whose 4.0.x model works keeps it, offline too, with no download, and none of its bytes is
   * ever opened as another build's. A 4.0.x download's kept blocks (part:<path>) are not among them: _keptBlocks moves
   * those to the file they are for.
   */
  async _layout(leased) {
    if (this.state.get('files.layout') === 2) {
      const l = this.state.get('files.legacy');
      this._legacy = l && BUILD_HEX.test(String(l.build)) ? l.build : null;
      this._legacyPending = !!(l && l.pending);
      return;
    }
    this._legacy = null;
    let old = [];
    try { old = (await this.o.files.list()).filter((x) => buildOf(x.path) === null && !this._legacyBlock(x.path) && !isPack(x.path)); } catch (_) { old = []; }
    if (old.length) {
      const cands = this._legacyCandidates(leased);
      if (cands.length) {
        this._legacy = cands[0];
        this.state.set('files.legacy', { build: cands[0], next: cands.slice(1) });
        if (!this._current()) this._setCurrent(sourceRecord(this._storedSource(cands[0])));
      } else {
        this._legacyPending = true;
        this.state.set('files.legacy', { build: null, next: [], pending: true });
      }
    }
    this.state.set('files.layout', 2);
  }

  // the builds 4.0.x files may be, in the order they are tried: the kept lease's, the stored config's, then every other
  // build whose manifest is stored, the newest version first (each with its manifest stored)
  _legacyCandidates(leased) {
    const stored = [...this.state.m.keys()].filter((k) => k.startsWith('manifest:')).map((k) => k.slice(9)).filter((b) => BUILD_HEX.test(b) && this._storedSource(b));
    const cfg = this.ql.state.get('config');
    const named = cfg && cfg.cfg && cfg.cfg.recommended && typeof cfg.cfg.recommended.revision === 'string' ? cfg.cfg.recommended.revision : null;
    const ver = (b) => String(this._storedSource(b).version).split('.').map((x) => Number(x) || 0);
    const newer = (x, y) => { const a = ver(x), b = ver(y); for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return b[i] - a[i]; return 0; };
    const out = [];
    for (const b of [leased, named, ...[...stored].sort(newer)]) if (b && stored.includes(b) && !out.includes(b)) out.push(b);
    return out;
  }

  // the 4.0.x files' build failed its tags: the next candidate, or false when none is left
  _nextLegacy() {
    const l = this.state.get('files.legacy') || {};
    const next = (Array.isArray(l.next) ? l.next : []).filter((b) => BUILD_HEX.test(String(b)) && this._storedSource(b));
    if (!next.length) return false;
    this._legacy = next[0];
    this.state.set('files.legacy', { build: next[0], next: next.slice(1) });
    this._setCurrent(sourceRecord(this._storedSource(next[0])));
    return true;
  }
  // a block a 4.0.x download kept (<path>.part.<n>, with its record part:<path>)
  _legacyBlock(name) { const m = /^(.*)\.part\.\d+$/.exec(String(name)); return !!m && !!this.state.get(`part:${m[1]}`); }

  // the 4.0.x files (_layout) dropped, every one: their build is installed under its own name from now on
  async _dropLegacy() {
    let old = [];
    try { old = (await this.o.files.list()).filter((x) => buildOf(x.path) === null && !this._legacyBlock(x.path) && !isPack(x.path)); } catch (_) { old = []; }
    await this._serial(async () => { for (const x of old) this.o.files.remove(x.form, x.path); await this.o.files.close(); }).catch(() => {});
    this._legacy = null;
    this._legacyPending = false;
    this.state.set('files.legacy', null);
    await this.state.flush().catch(() => {});
  }

  // ------------------------------------------------------------------ a key's own builds (section 50, 4.1.2)

  /** This key's current-build record (50.2 item 3: one per key, `files.current:<key>`): its build in use, or null. */
  _current() { return this.state.get(currentName(this.keyTag)); }
  _setCurrent(rec) { this.state.set(currentName(this.keyTag), rec); }

  /**
   * 50.2 item 3: a current-build record written before 4.1.2 (`files.current`, no key) is the record of the key that
   * owns the stored state, which on the web, with no stored token, is the Client that reads it (50.2 item 2): adopted at
   * that first read, moved to this key's own record. A record of its own wins over it. The old record goes either way,
   * so no other key's Client ever reads it as its own.
   */
  _adoptCurrent() {
    const legacy = this.state.get(CURRENT);
    if (!legacy) return;
    const owner = storedOwner(this.keyTag, null, null)[0];
    const u = inUseOf(this.keyTag, currentRecords(this.state.m).records, BUILD_HEX.test(String(legacy.build)) ? { build: legacy.build, owner } : null, null);
    if (u.adopted) this._setCurrent(legacy);
    this.state.set(CURRENT, null);
  }

  /**
   * 50.2 item 4: the builds a prune keeps for the keys of this store, every build a key's current-build record names
   * (pruneKeeps), read back from the store as well: a record another page of the site wrote since this page read its
   * state names a build in use too. null when the store cannot be read within the save bound: then nothing may go.
   */
  async _namedBuilds() {
    const mine = currentRecords(this.state.m);
    let back = new Map();
    const b = this.state.backend;
    if (b && typeof b.load === 'function') {
      back = await this._within(Promise.resolve().then(() => b.load()), Number.isFinite(this.o.leaseSaveWaitMs) ? this.o.leaseSaveWaitMs : LEASE_SAVE_WAIT_MS);
      if (!(back instanceof Map)) return null;
    }
    const theirs = currentRecords(back);
    const legacy = mine.legacy || theirs.legacy;
    return pruneKeeps([...mine.records, ...theirs.records], legacy ? legacy.build : null, null);
  }

  /**
   * 4.1.0: once a build is current (a model opened), what the device keeps of builds no longer named goes: every file of
   * a build that is not the open model's, the config's, the one downloading beside it, the held lease's or (4.1.2, 50.2
   * item 4) the build in use of any key of this store; the 4.0.x files with their build (_layout); their manifests, owed
   * and early records and kept blocks.
   * Only with a config in force (without one nothing says which builds are no longer named). One go in the queue of
   * the store's writes; a failure leaves the rest for the next open. Returns how many files went.
   */
  async _sweep() {
    const rec = this.ql && this.ql.config && this.ql.config.recommended;
    if (!rec || typeof rec.revision !== 'string') return 0;
    // (a failed build the config still names keeps no files of its own (44.4): those
    // another page had open stayed only while it had them, and the next sweep with no page holding them removes them;
    // the build in use and the builds open anywhere are kept below)
    const bad = this.state.get('update.bad'), cur = this._current();
    const failed = !!bad && bad.build === rec.revision && !(cur && cur.build === rec.revision);
    const keep = new Set(failed ? [] : [rec.revision]);
    // (50.2 item 4: every key's build in use, its record read back from the store; a store that cannot be read leaves
    // every file where it is)
    const named = await this._namedBuilds();
    if (!named) return 0;
    for (const b of named) keep.add(b);
    // (and every build another page of the site has open, by its lock, _holdBuild)
    for (const b of await this._buildsInUse()) keep.add(b);
    if (this.model && this.model.src) keep.add(this.model.src.build);
    if (this._ahead && !this._ahead.done) keep.add(this._ahead.build);
    if (this.leaseInfo && this.leaseInfo.build) keep.add(this.leaseInfo.build);
    // (4.1.0: an owed record keeps no build of its own: one of a build no longer named is obsolete, _resumeOwed)
    const legacyKept = !!this._legacy && keep.has(this._legacy);
    // a 4.0.x download's kept blocks stay while a kept build has a file at their path
    const paths = new Set();
    for (const b of keep) for (const f of (this._storedManifest(b) || { files: [] }).files) paths.add(f.path);
    let list;
    try { list = await this.o.files.list(); } catch (_) { return 0; }
    const gone = list.filter((x) => {
      if (isPack(x.path)) return false; // (43.4.2: the pack is no build's)
      const b = buildOf(x.path);
      if (b) return !keep.has(b);
      const m = /^(.*)\.part\.\d+$/.exec(x.path);
      if (m && this.state.get(`part:${m[1]}`)) return !paths.has(m[1]);
      return !legacyKept;
    });
    if (gone.length) await this._serial(async () => { for (const x of gone) this.o.files.remove(x.form, x.path); await this.o.files.close(); }).catch(() => {});
    for (const k of [...this.state.m.keys()]) {
      if (k.startsWith('manifest:')) { if (!keep.has(k.slice(9))) this.state.set(k, null); continue; }
      if (k.startsWith('owed:') || k.startsWith('early:')) { if (!keep.has(k.split(':')[1])) this.state.set(k, null); continue; }
      if (!k.startsWith('part:')) continue;
      const b = buildOf(k.slice(5));
      if (b ? !keep.has(b) : !paths.has(k.slice(5))) this.state.set(k, null);
    }
    if (this._legacy && !legacyKept) { this._legacy = null; this.state.set('files.legacy', null); }
    await this.state.flush().catch(() => {});
    return gone.length;
  }

  /**
   * 4.1.0: the open model's build is held under a shared Web Lock (navigator.locks, one set per
   * site's storage, as the files) for as long as it is open, so the sweep of another page of the site, one that took a
   * new build, leaves its files alone (_sweep keeps every build a lock names). None where the platform has no locks
   * (Node: one Client a folder in a process); o.locks: a test's.
   */
  _locks() {
    const L = this.o.locks || (globalThis.navigator && globalThis.navigator.locks);
    return L && typeof L.request === 'function' ? L : null;
  }
  _holdBuild(build) {
    if (this._held && this._held.build === build) return;
    this._releaseBuild();
    const L = this._locks();
    if (!L) return;
    let release = null;
    const until = new Promise((r) => { release = r; });
    this._held = { build, release };
    try { Promise.resolve(L.request(`${BUILD_LOCK}${build}`, { mode: 'shared' }, () => until)).catch(() => {}); } catch (_) { /* no lock: nothing held */ }
  }
  _releaseBuild() {
    const h = this._held;
    this._held = null;
    if (h) { try { h.release(); } catch (_) { /* released */ } }
  }
  // the trial's lock of this session, held from the sentinel's first write until it is cleared
  _holdTrial() {
    const L = this._locks();
    if (!L || this._trialHeld) return;
    let release = null;
    const until = new Promise((r) => { release = r; });
    this._trialHeld = release;
    try { Promise.resolve(L.request(`${TRIAL_LOCK}${this._session}`, { mode: 'exclusive' }, () => until)).catch(() => {}); } catch (_) { /* no lock */ }
  }
  _releaseTrial() { const r = this._trialHeld; this._trialHeld = null; if (r) { try { r(); } catch (_) { /* released */ } } }
  // the window's lock of this session, held while its mark (update.window) is set:
  // another tab's start leaves a window it sees running alone
  _holdWindow() {
    const L = this._locks();
    if (!L || this._windowHeld) return;
    let release = null;
    const until = new Promise((r) => { release = r; });
    this._windowHeld = release;
    try { Promise.resolve(L.request(`${WINDOW_LOCK}${this._session}`, { mode: 'exclusive' }, () => until)).catch(() => {}); } catch (_) { /* no lock */ }
  }
  _releaseWindow() { const r = this._windowHeld; this._windowHeld = null; if (r) { try { r(); } catch (_) { /* released */ } } }
  // the window's mark cleared, and its lock let go
  _clearWindow() { this.state.set('update.window', null); this._releaseWindow(); this.state.flush().catch(() => {}); }
  // every lock name held or asked for by a page of the site
  async _heldNames() {
    const L = this._locks();
    if (!L || typeof L.query !== 'function') return [];
    try { const q = await L.query(); return [...(q.held || []), ...(q.pending || [])].map((x) => String((x && x.name) || '')); } catch (_) { return []; }
  }
  async _buildsInUse() {
    const L = this._locks();
    if (!L || typeof L.query !== 'function') return [];
    try {
      const q = await L.query();
      return [...(q.held || []), ...(q.pending || [])].map((x) => String((x && x.name) || '')).filter((n) => n.startsWith(BUILD_LOCK)).map((n) => n.slice(BUILD_LOCK.length));
    } catch (_) { return []; }
  }

  // ------------------------------------------------------------------ the model
  _refused() { if (this.ql.modelRefusal) throw this._stopError(this.ql.modelRefusal); }
  _stopError(e) { return new SdkError(e.code === 'sdk_too_old' ? 'sdk_too_old' : 'invalid_key', e.message, { reason: e.reason || null, status: e.status }); }

  /**
   * What the signed config names for this SDK (in this order: config, attest, lease, then the files from
   * the lease answer's base; from 4.0.1 a fresh install fetches the files beside the lease, _preStart):
   * `recommended` = { revision (the build, 40 hex), version, model_id, key_id (the build's encryption key id, 32 hex),
   * model and folder }. The config gives no base URL. A pinned version is asked of the server.
   */
  async _source(version) {
    const ql = this.ql;
    ql.modelVersionPin = version;
    // (section 50: the config stored with this key, never another key's: the platform client's view, api4.js ownedBy)
    const stored = ql.state.get('config');
    const usable = ql.config && (!stored || (stored.pin || null) === (version || null));
    // no config in this page (its start could not fetch one) and a lease held for the build the app asks for (valid,
    // or past its exp within its grace): the open does not wait for the config (18.4.7.1: an open waits at most 10 s,
    // for the lease attempt). It is asked in the background, from the sticky host on (28.3), and a refusal or a stop it
    // brings is handled when it comes; the open goes on with the held build now
    if (!usable && !ql.config) {
      const held = this._heldSource(version);
      if (held) {
        if (!this._configAhead) {
          this._configAhead = ql.refreshConfig().catch((e) => { this.lastError = e; return null; }).finally(() => { this._configAhead = null; });
        }
        ql.modelRevision = held.version;
        ql.modelBuild = held.build;
        return held;
      }
    }
    const cfg = usable ? ql.config : await ql.refreshConfig().catch((e) => { this.lastError = e; return null; });
    this._refused();
    // a runtime that cannot check the config's signature at all is runtime_unsupported, never offline (3.1.6)
    const cannot = !cfg && [this.lastError, ql.lastError].find((e) => e && e.code === 'runtime_unsupported');
    if (cannot) throw new SdkError('runtime_unsupported', cannot.message, { stage: 'runtime', why: 'webcrypto' });
    if (!cfg) {
      // ERRORS_40.md 24.4: a config the server answered (a status, a signature or expiry it failed) is download_failed
      // naming it; only no answer at all is needs_connection
      const last = [this.lastError, ql.lastError].find((e) => e && e.name === 'PlatformError' && (e.status > 0 || e.code === 'signature_invalid' || e.code === 'config_expired'));
      // the build of a lease this page holds (one kept from an earlier page load), while the server cannot be asked:
      // no answer, a 5xx or a 429, never a refusal or a config that did not verify (as the native SDKs open the build
      // already on the device when offline)
      const held = !last || last.status >= 500 || last.status === 429 ? this._heldSource(version) : null;
      if (held) {
        ql.modelRevision = held.version;
        ql.modelBuild = held.build;
        return held;
      }
      // the report names the request that failed, as 3.1.7 does: the token gates the config (24.4 rule 3a), so a token
      // request that failed is stage attest; a 401 invalid_token that names no stop reason is the token's own answer,
      // reason http, never refused (PLATFORM_CLIENT.md 8)
      const failed = this.lastError || ql.lastError;
      const stage = (last ? last.stage : failed && failed.qlReport && failed.qlReport.stage) === 'attest' ? 'attest' : 'config';
      // a token request refused for an integrity check (403 lease_integrity_failed at the attest): server_rejected,
      // naming the check, as at the lease (ERRORS_40.md 24.3, contract 69326fb)
      if (last && last.status === 403 && last.code === 'lease_integrity_failed') {
        throw new SdkError('server_rejected', integrityDetail(last.serverWhy, last.serverCheck),
          { stage, why: 'integrity_failed', http_status: 403, error_code: integrityCode(last.serverWhy, last.serverCheck) || 'lease_integrity_failed' });
      }
      if (last && last.status >= 400) {
        throw new SdkError('download_failed', `Quran Lab's server answered ${last.status}; try again later`,
          { stage, why: last.status === 429 ? 'rate_limited' : tokenAnswer(last.status, last.code, last.reason) ? 'http' : last.status === 401 || last.status === 403 ? 'refused' : 'http', http_status: last.status, error_code: last.code });
      }
      if (last) throw new SdkError('download_failed', last.code === 'config_expired' ? 'the signed config has expired (check the device clock)' : 'the signed config did not verify',
        { stage: 'config', why: last.code === 'config_expired' ? 'expired' : 'signature' });
      // (28.12, 4.0.5: `connect_timeout` when the first host had no status by the budget's end, as the request's report says)
      const nr = failed && failed.qlReport && failed.qlReport.reason === 'connect_timeout' ? 'connect_timeout' : 'network';
      throw new SdkError('needs_connection', 'no signed config could be fetched', { stage, why: nr });
    }
    const rec = cfg.recommended;
    if (!rec || !/^[0-9a-f]{40}$/.test(String(rec.revision)) || !/^[0-9a-f]{32}$/.test(String(rec.key_id)) || !MODEL_VERSION_RE.test(String(rec.version))
        || typeof rec.model_id !== 'string') {
      throw new SdkError('model_unavailable', 'the config names no protected build for this SDK', { stage: 'config', why: 'unavailable' });
    }
    const pin = cfg.pin && typeof cfg.pin === 'object' && typeof cfg.pin.version === 'string' ? { version: cfg.pin.version, status: String(cfg.pin.status || '') } : null;
    ql.modelRevision = rec.version;
    ql.modelBuild = rec.revision;
    return { build: rec.revision, version: rec.version, modelId: rec.model_id, keyId: rec.key_id, pin };
  }

  // the source of the lease this page holds, when the app asks for its version (or none) and the lease is valid or
  // past its exp within a possible grace (the open decides: _leaseFor, the Core); else null
  _heldSource(version) {
    const held = this.leaseInfo && this.leaseInfo.src;
    if (!held || !(version === null || version === undefined || held.version === version)) return null;
    let usable = false;
    try { const st = this.core.tick(); usable = st.hasLease && !st.stopped && (st.valid || st.now < st.exp + GRACE_S); } catch (_) { usable = false; }
    return usable ? { ...held, pin: null } : null;
  }

  // the signed manifest of the build, from the lease answer's base (or this site's storage): its SHA-256 starts with
  // the build the config named, and it names the config's key id, version and model id
  async _manifest(src, base) {
    const key = `manifest:${src.build}`;
    let bytes = this.state.get(key) ? utf8(this.state.get(key)) : null;
    if (!bytes) {
      if (!base) throw new SdkError('needs_connection', 'no lease answer named where the files are', { stage: 'lease', why: 'network' });
      // one request per build and base at a time: the early fetch (_preStart) and the lease's ask for the same file
      const k = `${src.build} ${base}`;
      const inflight = this._manifests || (this._manifests = new Map());
      let p = inflight.get(k);
      if (!p) {
        p = this._get(base + 'manifest.json', { stage: 'manifest' });
        inflight.set(k, p);
        p.then(() => inflight.delete(k), () => inflight.delete(k));
      }
      // (a build whose manifest is not stored is not on the device: no answer is needs_connection, 24.4 rule 1)
      try { bytes = await p; } catch (e) { throw this._noAnswer(e, false); }
    }
    // the build is the first 40 hex of the signed manifest's SHA-256 (SPEC 2a): the bytes are the config's build
    if ((await sha256Hex(bytes)).slice(0, 40) !== src.build) throw new SdkError('signature_invalid', 'the manifest is not the build the config names', { stage: 'manifest', why: 'signature' });
    let m;
    try { m = JSON.parse(fromUtf8(bytes)); } catch (_) { throw new SdkError('model_invalid', 'the manifest is not JSON', { stage: 'manifest', why: 'parse' }); }
    if (!m.encryption || m.encryption.scheme !== 'qle1') throw new SdkError('model_incompatible', 'SDK 4.0 opens protected builds only; the config named a plaintext build', { stage: 'manifest', why: 'incompatible' });
    if (m.version !== src.version || m.model_id !== src.modelId || m.encryption.key_id !== src.keyId) {
      throw new SdkError('signature_invalid', 'the manifest is not the build the config names (version, model id or key id)', { stage: 'manifest', why: 'signature' });
    }
    this.state.set(key, fromUtf8(bytes));
    return { bytes, m, build: src.build };
  }

  /**
   * One model request (the manifest, a file, a sample clip) by SPEC section 16's rule, as the native SDKs have it
   * (Android Downloader.kt RetryPlan):
   *   - one GET for the whole file (SPEC 16.7, SDK 4.0.2; web had it from 4.0.0): its answer read as a stream, the
   *     bytes counted as progress as they come; no fixed slices and no ranges in parallel;
   *   - a stall ends a request: no byte for 30 s (the wait for the answer included) and it is aborted; a slow link that
   *     keeps delivering is never cut;
   *   - the request is asked again inside the call, at most 5 times per file, after pauses of 1, 2, 4, 8 and 16 s,
   *     from the bytes already held: an open-ended Range from the last byte held, the only Range the SDK sends. With
   *     If-Range (the validator of the answer that started it, to that host only) where it can be sent: in Node
   *     (o.ifRange). Not from the frame: the CDN's CORS does not allow the header, so there the size and the file's
   *     SHA-256 decide (16.2), as for bytes kept from an earlier call. Asked again: no answer, a connection that
   *     ended, a stall, a 5xx, and an answer that says success and is not what was asked for (a 206 for other bytes, a
   *     2xx that is neither 200 nor the 206 asked for, a body longer than the file);
   *   - asked once and never again in the call: a refusal (401 or 403, after one renewal of the token on a 401
   *     invalid_token; a stop reason stops the model as 15.3 says), a 429, a redirect, and any other status;
   *   - `keep` (the file's { key, path, build }, _keepOf; with `size`): the bytes are also kept, in blocks of 4 MiB as
   *     they complete, as ciphertext in the frame's file store (`<build>/<path>.part.<n>`, CDN form), so a call that
   *     fails, or a page closed mid-download, goes on at the next call from the blocks kept (one request, from the
   *     first byte not kept; what 4.0.1 kept is read the same way). The blocks are what the store keeps of the one
   *     stream, never a request each: 4 MiB is what a cut can lose. They are dropped once the file is whole.
   * A server that answers a Range request with the whole file (200) is read beside the bytes held, which it replaces
   * once complete.
   * From 4.0.1 (ENDPOINTS_40.md 28.3, 28.4) the request goes to the models hosts with the URL's path: P first (a host
   * of the URL that is not one of the role's before it), each host 10 s to its status; a failure that is unreachable
   * (no answer, a stall, a 5xx, a redirect, a 4xx that is not the CDN's, a 2xx that is not what was asked) resumes on
   * the next host, cycling, from the bytes held, with Range and no If-Range; a refusal (a 4xx with a JSON error) and a
   * 429 end the call on the host that gave them. The host that ends it is P.
   * `cancel` ({ on, hooks: Set of functions }, 4.0.1: an early fetch whose lease did not come): once `on`, the request
   * in flight is aborted, a pause ends, and the call fails at once and is never asked again.
   * SDK 4.0.5:
   *   - a file of known size is a range map (FileBuf): the blocks a call kept may be any of its blocks, and what it
   *     still needs is asked range by range (16.2, SPLIT_40.md 35.8); a bounded range never carries If-Range;
   *   - 34.4: a request with no status 1.5 s after it was sent (the manifest, the file's request, a resume) is also sent
   *     to the next host of the order (_hedgeHosts); the first status decides, and the others are cancelled;
   *   - 28.12 (the hedged connect, contract 4774a27): no request is cut for having no status (until 4.0.5 each was cut
   *     at 10 s); after the second, the next host each 10 s while none has a status, and at once when one ends
   *     unreachable; a budget of 30 s (or 10 s after the last start) ends them all, unreachable (connect_timeout), and
   *     16.2 resumes as before;
   *   - 28.12 item 13: the file's no-progress clock, 60 s, runs from this call's first request and
   *     starts again at every byte written (any request of the file, a resume, a range of section 35). A request's wait
   *     for its status is the budget or what is left of it, the smaller; a request with a status keeps its 30 s of
   *     silence. After a failure the call ends (download_failed) when the five resumes are spent or the resume's pause
   *     would end at or past 60 s on the clock;
   *   - section 35: the download's split file (`dlx`, _download) has a decide (_splitRun): the file's request and its
   *     resumes are this loop's, the ranges the decide starts are the run's, and this loop waits on the run for what
   *     follows (a resume it asks for, the file whole, a refusal, a restart). `sha256`: the file's, given to the decide
   *     in the share (35.7).
   */
  async _get(url, { onProgress = null, stage = 'download', size = null, keep = null, cancel = null, sha256 = null, dlx = null, publicFile = false } = {}) {
    const dl = this.dl || (this.dl = { resumes: 0, keptBlocks: 0 });
    const opt = this.o.download || {};
    const pauses = Array.isArray(opt.pausesMs) ? opt.pausesMs : PAUSES_MS;
    const stallMs = Number.isFinite(opt.stallMs) ? opt.stallMs : STALL_MS;
    // 28.12 (4.0.5): HEDGE_S where the connect is unseen (10 s; the stall time, when that is shorter). A range of section
    // 35 keeps it as its bound to the status (35.3); the file's own request and its resumes have the budget instead
    const headMs = Math.min(this.ep.headMs, stallMs);
    const budgetMs = headMs === this.ep.headMs ? this.ep.budgetMs : headMs * (BUDGET_MS / HEAD_MS);
    // 28.12 item 13: NO_PROGRESS_S (60 s; a test build's shorter HEDGE_S scales it, as the budget) and its clock
    const npMs = Number.isFinite(opt.noProgressMs) ? opt.noProgressMs : headMs === HEAD_MS ? NO_PROGRESS_MS : headMs * (NO_PROGRESS_MS / HEAD_MS);
    let progressAt = this.clock();
    const progressed = () => { progressAt = this.clock(); };
    const block = Number.isInteger(opt.blockBytes) && opt.blockBytes > 0 ? opt.blockBytes : BLOCK_BYTES;
    // 34.4 (4.0.5): a test build may set HEDGE_S; 0 or less turns the second request off
    const hedgeMs = Number.isFinite(opt.hedgeMs) ? opt.hedgeMs : HEDGE_MS;
    // 28.4: the folder's path through the models order (P first; a base's own host that is not one of the role's
    // before it); after a failure that is unreachable the resume goes to the next host, cycling (28.4)
    const target = this.ep.modelTarget(url);
    if (!target) throw new SdkError('download_failed', 'a model request to a host that is not Quran Lab\'s', { stage, why: 'invalid_answer' });
    const ro = this.ep.roles.models, t0 = this.clock();
    const { order: roleOrder, probe } = ro.order(t0);
    const order = target.first ? [target.first, ...roleOrder] : roleOrder;
    // a file of known size is a range map (FileBuf): its request, its resumes and section 35's ranges each write at
    // their place, and its kept blocks may be any of its blocks (35.8). Without a size (a manifest, a clip), the chunks
    // in order, as before
    const known = Number.isInteger(size);
    let buf = known ? new FileBuf(size) : null;
    // validator: the ETag (or Last-Modified) of the answer the bytes held came from, and validatorHost its host (an
    // If-Range goes to that host only, 16.7 item 2)
    let chunks = [], have = 0, validator = null, validatorHost = null, resumes = 0, renewed = false, k = 0, firstFail = null, restarted = false;
    // 4.1.0: whether the bytes returned include blocks an earlier call kept (_fetchEntryOnce asks the whole file again
    // once when they make a file that is not the signed bytes)
    let keptUsed = false;
    const asked = new Set();
    // the blocks a call before this one kept (any of the file's blocks, 4.0.5; a 4.0.2 record names the first n)
    const kept = keep && known ? new Set() : null;
    if (keep && known) {
      const kb = await this._keptBlocks(keep, size, block);
      if (kb) {
        keptUsed = kb.blocks.size > 0;
        // (4.0.5, 38.4: a block written short when the page was hidden is put in place, and written whole again later)
        for (const [i, b] of kb.blocks) { buf.put(i * block, b); if (!kb.short.has(i)) kept.add(i); }
        validator = kb.validator; validatorHost = kb.host; dl.keptBlocks += kb.blocks.size;
        // 38.8 resumed_kb: kept bytes of an earlier call or process the download uses
        if (dlx) for (const b of kb.blocks.values()) dlx.keptBytes = (dlx.keptBytes || 0) + b.length;
      }
      if (buf.complete()) { if (!publicFile) this.ql.noteModelServed(); this._got.set(buf.data, { host: null, moved: false, kept: keptUsed }); return buf.data; }
    }
    // whole blocks kept as they complete (ciphertext, the CDN form), whichever request wrote them
    const keepFrom = (lo, end) => {
      if (!kept) return null;
      const todo = [];
      for (let i = Math.floor(lo / block); i * block < end; i++) if (!kept.has(i) && buf.blockFull(i, block)) { kept.add(i); todo.push(i); }
      return todo.length ? Promise.all(todo.map((i) => this._keepBlock(keep, size, block, i, buf, kept, validator, validatorHost))) : null;
    };
    // the range the next request asks: [lo, end) of a file of known size (its first gap), or from `have` to the end
    let cur = known ? buf.firstGap() : [0, null];
    // SPLIT_40.md (4.0.5): the split file of a download (dlx.split names it) gets a decide; only when what it still
    // needs is one tail to its end (blocks kept past a gap are resumed range by range by 16.2, as 35.8 says)
    let run = known && keep && dlx && dlx.isSplit(keep.path) && buf.gaps().length === 1 && cur[1] === size
      ? this._splitRun(dlx, buf, size, order, target, { keepFrom, stallMs, headMs, onProgress, progressed }) : null;
    let mainSeq = 0, fedMain = false;
    // a failure that is unreachable (28.3): asked again, on the next host; `reason` is 24.3's for the failover report
    // (4.0.5: `cls`, the request's class of 34.9.1)
    const fail = (why, msg, extra = {}, reason = why, cls = null) => Object.assign(new SdkError('download_failed', msg, { stage, why, ...extra }), { again: true, hostReason: reason, cls });
    // 34.9.7: where this file's request went (moves counted when the next host is asked) and whether it moved at all
    let pendingFrom = [], moved = false;
    const move = (from, to, why) => {
      if (!from || !to || from === to) return;
      moved = true;
      try { const t = this.ql && this.ql.telemetry; if (t && typeof t.recordMove === 'function') t.recordMove(from, to, why); } catch (_) { /* never in the way */ }
    };
    const cancelled = () => new SdkError('download_failed', 'the download was cancelled', { stage, why: 'cancelled' });
    // the request ended on this host (taken, a refusal, a slow down): it is P; a failover when the first host failed
    // (asked false: the request ended on a host's held answer, a 429 kept from an earlier request, with no request to
    // it: no other host answered, so no failover report, 28.7)
    const ended = (host, askedIt = true) => {
      ro.settle(host, t0, probe);
      if (firstFail && host !== firstFail.host) this.ep.noteFailover('models', firstFail, host, stage, askedIt);
    };
    const cancelHook = cancel && run ? () => run.close() : null;
    if (cancelHook) cancel.hooks.add(cancelHook);
    // 38.4 (4.0.5): this file's bytes, for the flush when the page is hidden or left (flushPartials)
    const partial = kept ? { keep, size, block, kept, buf: () => buf, validator: () => validator, host: () => validatorHost, short: new Map() } : null;
    if (partial) (this._partials || (this._partials = new Map())).set(keep.key, partial);
    progressAt = this.clock(); // 28.12 item 13: the clock runs from the call's first request of the file
    try {
      for (;;) {
        let host = order[k % order.length];
        let err = null;
        let ac = null, unhook = null;
        // 34.6 (4.0.2): each request's facts on its host (sent, its status time, the bytes and time of its body), counted
        // once it ends (_meterHost); 34.4 (4.0.5): two requests when the second was sent
        const meters = new Map();
        const meterOf = (h) => { if (!meters.has(h)) meters.set(h, { sent: false, t0: 0, ttfb: null, bodyAt: 0, bytes: 0, done: false, hedged: 0, cancelled: false, failed: null, cls: null, url: null, sentAt: 0 }); return meters.get(h); };
        let meter = meterOf(host);
        let mainId = null, splitHow = null;
        try {
          if (cancel && cancel.on) throw cancelled();
          // 28.11 item 2 (4.0.2): a host that answered this file 429, or 503 with a Retry-After, is not asked it again
          // before it: its 429 ends the call there (28.3), its 503 goes on to the next host. Per file path and host
          //: a standby's 503 for a file it does not hold (an accelerator build) holds nothing else there
          const held = this.ep.held('models', target.path, host);
          if (held && held.status === 429) {
            ended(host, false);
            throw new SdkError('download_failed', held.error === 'model_limit' ? MODEL_LIMIT_DETAIL : 'the CDN answered 429',
              { stage, why: 'rate_limited', http_status: 429, ...(held.error ? { error_code: held.error } : {}) });
          }
          if (held) { if (run) run.hostOut(host, 'held'); throw Object.assign(fail('http', `the CDN answered ${held.status} (asked again in ${held.left} s)`, { http_status: held.status }), { heldHost: true }); }
          // (section 43: the public reference pack goes with no key and no token, `publicFile`)
          const headers = publicFile ? {} : await this.ql.modelHeaders().catch((e) => { throw tokenFailure(e); });
          const lo = known ? cur[0] : have, end = known ? cur[1] : null;
          const ranged = lo > 0 || (known && end < size);
          if (ranged) headers.range = !known || end === size ? `bytes=${lo}-` : `bytes=${lo}-${end - 1}`;
          // 16.7 item 2: a file that changed comes again whole (a 200, read beside the bytes held); a weak validator
          // cannot be sent; a bounded range never carries it (35), nor a second request (34.4 item 3)
          const second = { ...headers };
          if (ranged && (!known || end === size) && this.o.ifRange && validator && validatorHost === host && !/^W\//.test(validator)) headers['if-range'] = validator;
          ac = typeof AbortController === 'function' ? new AbortController() : null;
          if (cancel && ac) { const h = () => ac.abort(); cancel.hooks.add(h); unhook = () => cancel.hooks.delete(h); }
          // (4.0.2: a host counts as asked, for the report's `fallback`, only once its request is sent; one passed for its
          // hold was not asked, ERRORS_40 24.3)
          const acs = new Map();
          const send = (h, signal) => {
            asked.add(h);
            const m = meterOf(h);
            m.sent = true;
            m.t0 = this.clock();
            m.url = this.ep.origin(h) + target.path;
            m.sentAt = this.timings.now();
            // 34.9.7: the request leaves the hosts that failed it for this one (a second request moves only when it decides)
            if (h === host) { for (const pf of pendingFrom) move(pf.host, h, pf.why); pendingFrom = []; }
            const own = typeof AbortController === 'function' ? new AbortController() : null;
            acs.set(h, own);
            if (own && signal) signal.addEventListener('abort', () => own.abort(), { once: true });
            if (own && ac) ac.signal.addEventListener('abort', () => own.abort(), { once: true });
            const init = { headers: h === host ? headers : second, redirect: 'error', ...(own ? { signal: own.signal } : {}) };
            // (28.12: no bound of its own before the status; the hedge's budget closes it)
            // (section 43, the public pack goes through the plain fetch, with no header of the SDK's:
            // the CDN's preflight for /reference/ allows none of them, so x-qlab-site failed it in every browser)
            return Promise.resolve().then(() => (publicFile ? this._plainFetch(this.ep.origin(h) + target.path, init) : this.ql.rawFetch(this.ep.origin(h) + target.path, init)))
              .then((res) => { m.ttfb = this.clock() - m.t0; m.bodyAt = this.clock(); return { res }; }, (error) => ({ error }));
          };
          // 34.4 (4.0.5): no status 1.5 s after sending, the same request goes to the next host of the order too (not a
          // host held for this path); 28.12: after it, while no request has a status, the next host
          // each 10 s and at once when one ends unreachable, at most one per host; the first status decides
          const nexts = this._hedgeHosts(order, k, target.path, host);
          const h1 = await hedged({ first: host, second: nexts[0] || null, more: nexts.slice(1), send, classify: (one) => modelClass(one),
            timers: this.timers, hedgeMs, staggerMs: headMs, onHedge: () => { meterOf(host).hedged = 1; }, budgetMs,
            deadlineMs: Math.max(1, progressAt + npMs - this.clock()) });
          // the others of a decided request: one that ended unreachable failed (counted so); one still without a status
          // was cancelled (no class, never unreachable: 34.4's reading, 28.12 item 9 as contract fa99a8b keeps it). Every
          // one unreachable (closed by the shared budget too: class timeout): each failed
          for (const x of h1.results) {
            if (x.host === h1.host) continue;
            const mx = meterOf(x.host);
            const failed = () => { mx.failed = Object.assign(new Error('unreachable'), { again: true }); };
            if (h1.both) { failed(); mx.cls = classOfOne(x.one); pendingFrom.push({ host: x.host, why: mx.cls }); } else if (x.cls === 'unreachable' && !x.noStatus) { failed(); mx.cls = classOfOne(x.one); } else mx.cancelled = true;
          }
          // the hosts after `k` in the order: how far a host asked is (a host held for the path is passed)
          const stepTo = (h) => { for (let i = 1; i <= order.length; i++) if (order[(k + i) % order.length] === h) return i; return 1; };
          if (h1.host !== host && !h1.both) {
            // another request decided: this request is that host's. 28.12 item 8: a request that ended on a host other than
            // its first is a failover; the first host's reason connect_timeout when it had no status (24.3), else its own
            if (!firstFail) firstFail = { host, ...firstReason(h1.results[0]), asked: true };
            move(host, h1.host, h1.decidedBy === 'second' ? 'hedge' : 'timeout');
            k += stepTo(h1.host);
            host = h1.host;
            meter = meterOf(host);
          }
          // every request unreachable: the next resume goes after the last host asked (28.3 item 4, 16.2)
          if (h1.both) k += stepTo(h1.results[h1.results.length - 1].host);
          const one = h1.one;
          if (one.error) {
            const e = one.error;
            if (cancel && cancel.on) throw cancelled();
            // 28.12 (4.0.5): no status by the budget is unreachable, reason connect_timeout (where the connect cannot be
            // seen, no status is no connection: no HTTP answer at all, 24.3), class timeout; any other failure with no
            // status is no answer (network)
            if (e && e.budget) throw fail('connect_timeout', `no status within ${budgetMs} ms`, {}, 'connect_timeout', 'timeout');
            const redirect = !(e && e.stall) && /redirect/i.test(String((e && e.cause && e.cause.message) || '') + String((e && e.message) || ''));
            throw fail(e && e.stall ? 'stall' : 'network', e && e.stall ? `no answer for ${headMs} ms` : String((e && e.message) || e), {},
              redirect ? 'redirect' : 'network', redirect ? 'http_3xx' : errorClass(e));
          }
          const r = one.res;
          if (r.status === 429) {
            ended(host);
            // the CDN's error token (`model_limit`, the daily limit) is the report's error_code (24.3), and its cause's
            let b = null;
            try { b = JSON.parse(await r.text()); } catch (_) { b = null; }
            const ec = b && typeof b === 'object' && typeof b.error === 'string' ? { error_code: b.error } : {};
            this.ep.hold('models', target.path, host, retryAfterOf(r, this.clock()), 429, ec.error_code || null);
            throw Object.assign(new SdkError('download_failed', ec.error_code === 'model_limit' ? MODEL_LIMIT_DETAIL : 'the CDN answered 429', { stage, why: 'rate_limited', http_status: 429, ...ec }), { cls: 'http_429' });
          }
          if (r.status >= 500) {
            if (r.status === 503) this.ep.hold('models', target.path, host, retryAfterOf(r, this.clock()), 503);
            throw fail('http', `the CDN answered ${r.status}`, { http_status: r.status }, 'http', statusClass(r.status));
          }
          // 38.6 `too_long` (4.0.5): a 416 to the open-ended resume of a single partial file says the bytes held are not a
          // prefix of the file: they are dropped and the file starts over from byte 0 (16.1), counted; not a resume
          if (r.status === 416 && known && ranged && end === size && !run && cur[0] === buf.prefix() && buf.gaps().length === 1) {
            drop416(r);
            meter.cls = 'http_4xx';
            buf.reset();
            if (kept) kept.clear();
            keptUsed = false;
            await this._dropBlocks(keep);
            cur = buf.firstGap();
            validator = null; validatorHost = null;
            this._restarted(keep, 'too_long');
            continue;
          }
          if (r.status >= 400) {
            // 28.3: a refusal is a 4xx with a JSON error string; any other 4xx (a proxy's or a firewall's page) is not the
            // CDN's answer, and the next host is asked
            let b = null;
            try { b = JSON.parse(await r.text()); } catch (_) { b = null; }
            if (!b || typeof b !== 'object' || typeof b.error !== 'string' || !b.error) throw fail('http', `the CDN answered ${r.status} with no error of its own`, { http_status: r.status }, 'http', statusClass(r.status));
            if (!publicFile && r.status === 401 && b.error === 'invalid_token' && !b.reason && !renewed) { renewed = true; this.ql._token = null; meter.cls = 'http_4xx'; continue; }
            ended(host);
            // (the public pack's answer never stops the model, nor lifts a stop: it carries no key)
            if (!publicFile && (r.status === 401 || r.status === 403)) {
              this.ql.noteModelRefusal({ status: r.status, error: b.error, reason: b.reason });
              this._refused();
              throw Object.assign(new SdkError('download_failed', `the CDN answered ${r.status}`, { stage, why: 'refused', http_status: r.status, error_code: b.error }), { cls: statusClass(r.status) });
            }
            throw Object.assign(new SdkError('download_failed', `the CDN answered ${r.status}`, { stage, why: 'http', http_status: r.status, error_code: b.error }), { cls: statusClass(r.status) });
          }
          if (r.status >= 300) throw fail('redirect', `the CDN answered ${r.status}`, { http_status: r.status }, 'redirect', 'http_3xx');
          if (r.status !== 200 && r.status !== 206) throw fail('http', `the CDN answered ${r.status}, not the file`, { http_status: r.status }, 'invalid_answer', r.status < 200 ? 'http_3xx' : 'bad_body');
          if (r.status === 206) {
            const cr = String(r.headers.get('content-range') || '');
            const m = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(cr.trim());
            const bounded = known && end < size;
            if (!ranged || !m || Number(m[1]) !== lo || (bounded && Number(m[2]) !== end - 1) || (known && m[3] !== '*' && Number(m[3]) !== size)) {
              throw fail('http', `the CDN answered bytes ${JSON.stringify(cr)} where bytes ${lo}- were asked for`, { http_status: 206 }, 'invalid_answer', 'bad_body');
            }
          }
          // (43.7: a 200 of the public pack whose length is not the file's, a host that served another
          // object or a captive portal: that answer's http failure, never a cut resumed nor bytes taken for the file)
          if (publicFile && known && r.status === 200 && r.headers.get('content-length') !== null) {
            const cl = Number(r.headers.get('content-length'));
            if (cl !== size) throw fail('http', `the answer is ${cl} bytes, not the file's ${size}`, { http_status: 200 }, 'invalid_answer', 'bad_body');
          }
          // (an answer of the public pack with no declared length, a 200 with no Content-Length, ends the
          // call when it is not the file's length, short or long: its bytes are never resumed from, so another host's
          // range never completes them into a false hash; the outcome is the answer's, http)
          const undeclared = publicFile && known && r.status === 200 && r.headers.get('content-length') === null;
          const notTheFile = (msg) => Object.assign(fail('http', msg, { http_status: r.status }, 'invalid_answer', 'bad_body'), { again: false });
          if (!publicFile) this.ql.noteModelServed();
          const v = r.headers.get('etag') || r.headers.get('last-modified');
          if (v) { validator = v; validatorHost = host; }
          // a 200 to a range request brings the whole file: read beside the bytes held, which it replaces only once it is
          // complete (16.1, 28.4); the bytes held stay for the next resume when it is not. Section 35's decide is left
          // (the whole file comes from one host)
          const beside = r.status === 200 && ranged;
          if (beside && run) { run.close(); run = null; }
          const side = beside && known ? new FileBuf(size) : null;
          const into = known ? (side || buf) : null;
          let pos = beside ? 0 : lo;
          if (run) {
            mainId = `f${++mainSeq}`;
            run.taken(mainId, host, lo, end, !fedMain);
            fedMain = true;
            run.attach(mainId, () => { if (ac) ac.abort(); });
          }
          const limit = () => (run ? run.stopOf(mainId) : !known ? Infinity : beside ? size : end);
          // the unknown-size stream: its chunks (beside the bytes held for a 200 to a range) and its bytes
          const sideChunks = [];
          let n = beside ? 0 : have;
          const take = async (x) => {
            meter.bytes += x.length;
            if (x.length) progressed(); // 28.12 item 13: a byte of the file written
            if (!known) {
              (beside ? sideChunks : chunks).push(x); n += x.length;
              if (!beside) have = n;
              if (onProgress) onProgress(Math.max(n, have));
              return false;
            }
            const lim = limit();
            if (!run && pos + x.length > lim) {
              if (publicFile) throw notTheFile('the answer is longer than the file'); // (never resumed from)
              throw fail('http', 'the answer is longer than the file', { http_status: r.status }, 'invalid_answer', 'bad_body');
            }
            const allowed = Math.max(0, Math.min(x.length, lim - pos));
            if (allowed < x.length && run) run.wasted(host, x.length - allowed);
            if (allowed > 0) {
              const at = pos;
              into.put(at, allowed === x.length ? x : x.subarray(0, allowed));
              pos += allowed;
              if (run) run.bytes(mainId, allowed, at); else if (dlx) dlx.lane(host, allowed);
              if (onProgress) onProgress(beside ? Math.max(side.written(), buf.written()) : buf.written());
              if (!beside) { const p = keepFrom(at, pos); if (p) await p; }
            }
            return !!run && pos >= run.stopOf(mainId);
          };
          if (!r.body || typeof r.body.getReader !== 'function') {
            await take(new Uint8Array(await r.arrayBuffer()));
          } else {
            const rd = r.body.getReader();
            // an abort (the call's cancel, a cut) also ends the read itself: Node's fetch can lose the signal of a request
            // it no longer holds, and its body then goes on (seen on a split file's request after 12 s)
            if (ac) { if (ac.signal.aborted) rd.cancel().catch(() => {}); else ac.signal.addEventListener('abort', () => rd.cancel().catch(() => {}), { once: true }); }
            for (;;) {
              let x;
              try { x = await this._stalls(rd.read(), stallMs, () => { if (ac) ac.abort(); rd.cancel().catch(() => {}); }); } catch (e) {
                // a cut it reached (35.6): the request is done, not failed
                if (run && pos >= run.stopOf(mainId)) { splitHow = 'done'; break; }
                const cut = fail(e && e.stall ? 'stall' : 'network', e && e.stall ? 'no byte for 30 s' : `the connection ended (${(e && e.message) || e})`, {}, e && e.stall ? 'timeout' : 'network', 'cut');
                // (an answer with no declared length is never resumed from, however it ended: its bytes may be another object's)
                throw undeclared ? Object.assign(cut, { again: false }) : cut;
              }
              if (x.done) break;
              if (await take(x.value)) { splitHow = 'done'; if (ac) ac.abort(); rd.cancel().catch(() => {}); break; }
            }
          }
          if (run) {
            // the file's request ended: at its end or its cut it is done; short of it, broken (35.6)
            if (splitHow === null) splitHow = pos >= run.stopOf(mainId) ? 'done' : 'broken';
            if (splitHow === 'broken') throw fail('network', `the connection ended at ${pos} of ${run.stopOf(mainId)} bytes`, {}, 'network', 'cut');
            run.end(mainId, 'done');
            // a cut answer leaves P to the decide (35.8); one that ran to the file's end is taken as before. The file's
            // `files` count goes to the host of its last byte when it is whole (_splitDone)
            if (pos >= size && run.stopOf(mainId) >= size) ended(host);
          } else if (known) {
            if (beside) {
              if (!side.complete()) throw undeclared ? notTheFile(`the answer ended at ${side.written()} of ${size} bytes with no length declared`) : fail('network', `the connection ended at ${side.written()} of ${size} bytes`, {}, 'network', 'cut');
              buf = side;
              keptUsed = false; // (the kept bytes are replaced: a hash that fails is no reason to ask the file again)
              // 38.6 (4.0.5): the file started over: a 200 to a resume, `validator` when the request carried If-Range (the
              // file changed on that host), `other` when the Range went alone; counted once the whole file is in
              this._restarted(keep, headers['if-range'] ? 'validator' : 'other');
              for (const i of [...(kept || [])]) kept.delete(i);
              { const p = keepFrom(0, size); if (p) await p; }
            } else if (pos !== end) throw undeclared ? notTheFile(`the answer ended at ${pos} of ${end} bytes with no length declared`) : fail('network', `the connection ended at ${pos} of ${end} bytes`, {}, 'network', 'cut');
            if (!buf.complete()) {
              // what this request asked is in: the next gap (blocks kept past it), on the same host, not a resume
              cur = buf.firstGap();
              meter.done = false;
              err = null;
              continue;
            }
            ended(host);
            meter.done = true;
            this._got.set(buf.data, { host, moved, kept: keptUsed });
            return buf.data;
          } else {
            if (beside) { chunks = sideChunks; have = n; }
            ended(host);
            meter.done = true;
            return join(chunks, have);
          }
        } catch (e) { err = e; } finally {
          if (unhook) unhook();
          for (const [h, m] of meters) {
            if (!m.sent) continue;
            const quiet = (cancel && cancel.on) || m.cancelled;
            if (!quiet && !m.cls && h === host && err && err.cls) m.cls = err.cls;
            this._meterHost(h, m, quiet ? null : m.failed || (h === host ? err : null), quiet);
          }
          // 34.9.7: a request that failed unreachable leaves this host for the next one asked
          if (err && err.again && !err.heldHost && !err.synthetic && !(cancel && cancel.on)) pendingFrom.push({ host, why: err.cls || 'no_answer' });
          // (4.0.5) the download's other files tell the split file's decide what failed here
          if (dlx && err && err.again && !(cancel && cancel.on)) dlx.hostOut(host, err.heldHost ? 'held' : 'unreachable');
        }
        if (cancel && cancel.on) { if (run && mainId) run.end(mainId, 'cancelled'); throw Object.assign(cancelled(), { lastHost: host, moved }); }
        if (run && mainId && err) {
          // the file's request broke after its status: the decide says what follows (another range may take its
          // remainder; 16.2's resume only when it asks for one)
          run.end(mainId, 'broken');
          if (err.again) run.hostOut(host, 'unreachable');
        } else if (run && err && err.again && !err.heldHost) run.hostOut(host, 'unreachable');
        if (run && fedMain && (!err || (mainId && err.again))) {
          const out = await this._splitNext(run, cancel);
          if (out.cancelled) throw cancelled();
          if (out.refused) throw out.refused;
          if (out.done) {
            // 35.7: the whole file's SHA-256, given to the decide (in the share): a mismatch with two hosts asks the host
            // that brought the most bytes again for the others' ranges, then decides; one host, or a second mismatch, is
            // a restart from byte 0
            if (sha256 && run.hashes) {
              const ok = (await sha256Hex(buf.data)) === String(sha256).toLowerCase();
              run.hash(ok);
              if (!ok) {
                const again = await this._splitNext(run, cancel);
                if (again.cancelled) throw cancelled();
                if (again.done) {
                  const ok2 = (await sha256Hex(buf.data)) === String(sha256).toLowerCase();
                  run.hash(ok2);
                  if (ok2) { this._got.set(buf.data, { host: run.lastHost, moved: moved || run.moved, kept: keptUsed }); this._splitDone(run, dlx, true); run = null; this._verified.add(buf.data); return buf.data; }
                }
                if (!restarted) {
                  restarted = true;
                  this._splitDone(run, dlx, false);
                  run.close(); run = null;
                  await this._dropBlocks(keep);
                  if (kept) kept.clear();
                  keptUsed = false;
                  buf.reset(); cur = buf.firstGap(); fedMain = false; firstFail = null;
                  continue;
                }
                throw new SdkError('checksum_mismatch', `${(keep && keep.path) || target.path}: not the signed bytes`, { stage: 'download', why: 'hash' });
              }
              this._got.set(buf.data, { host: run.lastHost, moved: moved || run.moved, kept: keptUsed });
              this._splitDone(run, dlx, true);
              run = null;
              this._verified.add(buf.data);
              return buf.data;
            }
            this._got.set(buf.data, { host: run.lastHost, moved: moved || run.moved, kept: keptUsed });
            this._splitDone(run, dlx, null);
            run = null;
            return buf.data;
          }
          if (out.restart) {
            run.close(); run = null;
            await this._dropBlocks(keep);
            if (kept) kept.clear();
            keptUsed = false;
            buf.reset(); cur = buf.firstGap(); fedMain = false; firstFail = null;
            continue;
          }
          // a resume the decide asked for (16.2: its pause, the next host of the order, Range bytes=lo-(end-1))
          cur = out.resume;
          if (!err) err = Object.assign(fail('network', 'a range of the file ended before its end'), { synthetic: true });
        }
        if (!err) continue;
        // (asked false: a host passed for its hold, never asked; it makes no failover report, 28.7 with 28.11 item 2)
        if (err.again && !firstFail && !err.synthetic) firstFail = { host, reason: err.hostReason || 'network', status: Number.isInteger(err.http_status) ? err.http_status : null, asked: !err.heldHost };
        // 28.12 item 13: no resume whose pause would end at or past the no-progress budget (the call ends as when the
        // five resumes are spent)
        const noProgress = err.again && resumes < pauses.length && this.clock() + pauses[resumes] - progressAt >= npMs;
        if (!err.again || resumes >= pauses.length || noProgress) {
          if (err.again) {
            err.message = `${err.message} (asked ${resumes + 1} times)`;
            this.ep.noteFailover('models', firstFail, null, stage); // every host asked failed (diagnose's lastFailover)
          }
          // 28.7: the role of the request and whether it was asked of more than one host
          if (err instanceof SdkError && err.stage === stage && !err.host_role) { err.host_role = 'models'; err.fallback = asked.size > 1; }
          // 34.9.7: the host of its last request and its class, for the file's outcome
          if (err && typeof err === 'object') { try { if (!err.lastHost) Object.assign(err, { lastHost: host, moved }); } catch (_) { /* frozen */ } }
          throw err;
        }
        if (known && !run) cur = buf.firstGap();
        k++; // 28.4: the resume goes to the next host of the order
        await new Promise((res) => {
          let t = null;
          const done = () => { if (cancel) cancel.hooks.delete(stop); res(); };
          const stop = () => { this.timers.clearTimeout(t); done(); };
          t = this.timers.setTimeout(done, pauses[resumes]);
          if (cancel) cancel.hooks.add(stop);
        });
        if (cancel && cancel.on) throw cancelled();
        resumes++;
        dl.resumes++;
      }
    } finally {
      if (cancelHook) cancel.hooks.delete(cancelHook);
      if (partial && this._partials && this._partials.get(keep.key) === partial) this._partials.delete(keep.key);
      if (run) run.close();
    }
  }

  // 34.4 and 28.12: the hosts the further requests go to, in turn: the order after `k`, not `host` and not held for the
  // path (28.11 item 2); none with one host
  _hedgeHosts(order, k, path, host) {
    const out = [];
    for (let i = 1; i < order.length; i++) {
      const h = order[(k + i) % order.length];
      if (h === host || out.includes(h)) continue;
      if (this.ep.held('models', path, h)) continue;
      out.push(h);
    }
    return out;
  }

  // what the split run says next, or { cancelled } when the call was cancelled while it waits
  _splitNext(run, cancel) {
    if (!cancel) return run.next();
    return new Promise((resolve) => {
      if (cancel.on) { resolve({ cancelled: true }); return; }
      const h = () => resolve({ cancelled: true });
      cancel.hooks.add(h);
      run.next().then((v) => { cancel.hooks.delete(h); resolve(v); });
    });
  }

  // 34.6 (4.0.2, contract ec46782 "How each count is read"): one model request into the day's per-host counts
  // (Telemetry4.recordHost): every request sent counts, a cancelled one too; unreachable at most once, as 28.3 item 3
  // reads it (err.again: no answer, a cut or stalled body, a 5xx, a 2xx that is not the file), never a refusal, a
  // 429, a cancel (`err` null) or a write that failed on the device (the store's own, after the request). 34.4
  // (4.0.5): `hedged` on the host whose request had no status when the second was sent
  _meterHost(host, m, err, quiet = false) {
    try {
      const t = this.ql && this.ql.telemetry;
      if (!t || typeof t.recordHost !== 'function') return;
      // 34.9.1 (4.0.5): its class when it failed (never a cancel, a hedge's loser or a cut of section 35), and the HTTP
      // version of one that got a status, from the platform's timing (the frame; with Timing-Allow-Origin only)
      const cls = quiet ? null : m.cls || (err && err.cls) || null;
      const tm = m.ttfb !== null && m.url ? this.timings.take(m.url, m.sentAt) : null;
      t.recordHost(host, { requests: 1, unreachable: err && err.again ? 1 : 0, ttfbMs: m.ttfb, bytes: m.bytes,
        transfer: m.ttfb !== null ? { bytes: m.bytes, ms: this.clock() - m.bodyAt } : null, files: m.done ? 1 : 0, hedged: m.hedged || 0, cls,
        proto: tm ? tm.proto : null });
      if (!tm && m.ttfb !== null && m.url && this.timings.perf) {
        this.timings.takeSoon(m.url, m.sentAt).then((x) => { if (x && x.proto) t.recordHost(host, { proto: x.proto }); }, () => {});
      }
    } catch (_) { /* never in the way of the download */ }
  }

  // a promise that fails `{ stall: true }` when it has not settled in `ms` (onStall runs then)
  _stalls(p, ms, onStall) {
    return new Promise((resolve, reject) => {
      const t = this.timers.setTimeout(() => { try { onStall(); } catch (_) { /* gone */ } reject(Object.assign(new Error('stall'), { stall: true })); }, ms);
      p.then((v) => { this.timers.clearTimeout(t); resolve(v); }, (e) => { this.timers.clearTimeout(t); reject(e); });
    });
  }

  // 4.1.0: what a download keeps of file `f` of `build`: { key (its record is part:<key>), path, build }, the key the
  // build, the path and the first 16 hex of the file's SHA-256
  _keepOf(f, build) { return { key: inBuild(build, `${f.path}#${sha16(f)}`), path: f.path, build }; }
  _blockName(keep, i) { return inBuild(keep.build, `${keep.path}.part.${i}`); }

  // block `i` of a file being downloaded, kept as ciphertext beside its validator (one KV record per file). 4.0.5: the
  // record names the first `n` blocks as 4.0.2's did, and `more`, the blocks kept past a gap (35.8: a range of the file
  // that another host was bringing); it is written to disk with its block, so a process killed after the block is
  // written finds both
  // (4.1.0: each write is known by its file until it ends, so a drop of the file's blocks waits for it: in the split
  // run a block's write is not waited for (onWrite), and one that ended after the drop wrote the record back, and the
  // next request resumed from blocks that were no longer the file's)
  _keepBlock(keep, size, block, i, buf, kept, validator, host = null) {
    const p = (async () => {
      try {
        await this._serial(() => this.o.files.put(QLC.FORM_CDN, this._blockName(keep, i), buf.data.slice(i * block, (i + 1) * block)));
        this.state.set(`part:${keep.key}`, this._partRecord(keep, size, block, kept, validator, host));
        await this.state.flush();
      } catch (_) { /* a store that is full or blocked: the download goes on, nothing kept */ }
    })();
    const all = this._keeping || (this._keeping = new Map());
    const mine = all.get(keep.key) || new Set();
    all.set(keep.key, mine);
    mine.add(p);
    p.then(() => { mine.delete(p); if (!mine.size && all.get(keep.key) === mine) all.delete(keep.key); });
    return p;
  }

  // the record of what is kept of a file: the first `n` blocks, `more` past a gap, `short` (38.4) the blocks written
  // short when the page was hidden, each with its length, until written whole; the validator and (4.0.2) its host
  _partRecord(keep, size, block, kept, validator, host, shortOf = null) {
    const all = [...kept].sort((a, b) => a - b);
    let n = 0;
    while (all.includes(n)) n++;
    const more = all.filter((x) => x > n);
    const pt = this._partials && this._partials.get(keep.key);
    const short = shortOf || (pt ? Object.fromEntries([...pt.short].filter(([x]) => !kept.has(x))) : {});
    return { size, block, n, ...(more.length ? { more } : {}), ...(Object.keys(short).length ? { short } : {}), validator: validator || null, ...(host ? { host } : {}) };
  }

  // the blocks a call before this one kept for `keep` (the same size and block): { blocks: Map(i -> bytes), short,
  // validator, host }, or null. A block that is gone or of another length is left out (its range is asked again).
  // 4.1.0: a 4.0.x record of the file's path (part:<path>) is read once when the file has no record of its own, and
  // its blocks are moved to the file's record and names: whose file they were is not known, so their bytes are held to
  // this file's SHA-256 like any kept block (_fetchEntryOnce asks the whole file again once when they do not make it)
  async _keptBlocks(keep, size, block) {
    let rec = this.state.get(`part:${keep.key}`), legacy = false;
    if (!rec && keep.path) { const old = this.state.get(`part:${keep.path}`); if (old) { rec = old; legacy = true; } }
    if (!rec || rec.size !== size || rec.block !== block || !Number.isInteger(rec.n) || rec.n < 0) { if (rec) await this._dropBlocks(keep); return null; }
    const want = [];
    for (let i = 0; i < rec.n; i++) want.push(i);
    for (const i of Array.isArray(rec.more) ? rec.more : []) if (Number.isInteger(i) && i >= rec.n && (i + 1) * block <= size && !want.includes(i)) want.push(i);
    // 38.4 (4.0.5): blocks written short at a hidden page, each with its length
    const shortLen = new Map();
    for (const [k, len] of Object.entries(rec.short && typeof rec.short === 'object' ? rec.short : {})) {
      const i = Number(k);
      if (Number.isInteger(i) && i >= 0 && Number.isInteger(len) && len > 0 && len < block && i * block + len <= size && !want.includes(i)) { want.push(i); shortLen.set(i, len); }
    }
    const nameOf = (i) => (legacy ? `${keep.path}.part.${i}` : this._blockName(keep, i));
    const blocks = new Map(), short = new Set();
    for (const i of want) {
      const b = await this.o.files.get(QLC.FORM_CDN, nameOf(i)).catch(() => null);
      if (b && b.length === (shortLen.has(i) ? shortLen.get(i) : block)) { blocks.set(i, b); if (shortLen.has(i)) short.add(i); }
    }
    if (!blocks.size) { await this._dropBlocks(keep); return null; }
    const validator = typeof rec.validator === 'string' ? rec.validator : null, host = typeof rec.host === 'string' ? rec.host : null;
    if (legacy) {
      try {
        for (const [i, b] of blocks) await this._serial(() => this.o.files.put(QLC.FORM_CDN, this._blockName(keep, i), b));
        const whole = new Set([...blocks.keys()].filter((i) => !short.has(i)));
        this.state.set(`part:${keep.key}`, this._partRecord(keep, size, block, whole, validator, host, Object.fromEntries([...short].map((i) => [i, blocks.get(i).length]))));
      } catch (_) { /* the blocks are in memory for this call; nothing kept of them */ }
      await this._dropBlocks({ key: null, path: keep.path, build: null });
    }
    return { blocks, short, validator, host };
  }

  // the kept blocks of `keep` dropped, with its record; and (4.1.0) a 4.0.x record of its path with its blocks
  async _dropBlocks(keep) {
    if (!keep) return;
    const writing = keep.key && this._keeping && this._keeping.get(keep.key);
    if (writing) await Promise.all([...writing]);
    const indexes = (rec) => {
      const n = rec && Number.isInteger(rec.n) ? rec.n : 0;
      const all = [];
      for (let i = 0; i < n; i++) all.push(i);
      for (const i of rec && Array.isArray(rec.more) ? rec.more : []) if (Number.isInteger(i) && !all.includes(i)) all.push(i);
      for (const k of Object.keys(rec && rec.short && typeof rec.short === 'object' ? rec.short : {})) if (Number.isInteger(Number(k)) && !all.includes(Number(k))) all.push(Number(k));
      return all;
    };
    const drop = async (recKey, nameOf) => {
      const rec = this.state.get(recKey);
      if (!rec) return;
      for (const i of indexes(rec)) await this._serial(() => this.o.files.drop(QLC.FORM_CDN, nameOf(i))).catch(() => {});
      this.state.set(recKey, null);
    };
    if (keep.key) await drop(`part:${keep.key}`, (i) => this._blockName(keep, i));
    if (keep.path) await drop(`part:${keep.path}`, (i) => `${keep.path}.part.${i}`);
  }

  // ---------- CONTINUITY_40.md section 38 (SDK 4.0.5): downloads that survive the page ----------

  /**
   * 38.3: the owed record of a download, written before its first request: the build, its context, the kind, who
   * asked, the folder the server named (its base's path) and the model's facts; the signed manifest's text is the
   * build's `manifest:` record, stored when it verified. Removed only when the download ends ready, at removeModels and
   * at a stop (_purge). `confirmed`: a lease answer named this folder (38.6).
   */
  _owe(src, base, context, man, { confirmed = false, kind = null, by = null } = {}) {
    try {
      const t = this.ep.modelTarget(base);
      if (!t || !src || !src.build) return null;
      const key = `owed:${src.build}:${context}`;
      const had = this.state.get(key);
      const def = man && man.m ? man.m.default_context : null;
      // (4.1.0: `update`, a new build downloading beside the build on the device, asked by the SDK or by prefetch(); a
      // record rewritten keeps its kind and who asked, unless given)
      this.state.set(key, { build: src.build, context, kind: kind || (had && had.kind) || (def && context !== def ? 'context' : 'first_install'), by: by || (had && had.by) || 'app', folder: t.path,
        version: src.version, model_id: src.modelId, key_id: src.keyId, confirmed: !!(confirmed || (had && had.confirmed)), at: this.clock() });
      this.state.flush().catch(() => {});
      return key;
    } catch (_) { return null; }
  }

  _owedRecords() {
    const out = [];
    for (const k of [...this.state.m.keys()]) {
      if (!k.startsWith('owed:')) continue;
      const r = this.state.get(k);
      if (r && typeof r.build === 'string' && typeof r.folder === 'string' && typeof r.context === 'string') out.push({ key: k, ...r });
    }
    // 38.5 item 3: the app's downloads first (first_install, context), oldest first; then (38.2) reference, update
    const rank = { first_install: 0, context: 1, reference: 2, update: 3, accelerator: 4 };
    return out.sort((a, b) => (rank[a.kind] ?? 9) - (rank[b.kind] ?? 9) || (a.at || 0) - (b.at || 0));
  }

  /**
   * 38.3 item 4: what an SDK before 4.0.5 left: `part:` records of a build whose manifest is stored, read once (the first
   * start of 4.0.5) as the owed first install of that build's default context. The folder is the one every lease
   * names for it (18.4.1 step 4, the config's model and folder), so the config in force must name the build.
   */
  _owedLeftBy404() {
    if (this.state.get('continuity.v')) return;
    this.state.set('continuity.v', 1);
    const parts = [...this.state.m.keys()].filter((k) => k.startsWith('part:'));
    if (!parts.length) return;
    for (const k of [...this.state.m.keys()].filter((x) => x.startsWith('manifest:'))) {
      const build = k.slice(9);
      let m;
      try { m = JSON.parse(this.state.get(k)); } catch (_) { continue; }
      if (!m || !Array.isArray(m.files) || !m.files.some((f) => parts.includes(`part:${f.path}`))) continue;
      if (this.state.get(`owed:${build}:${m.default_context}`)) continue;
      const src = { build, version: m.version, modelId: m.model_id, keyId: m.encryption && m.encryption.key_id };
      const base = this._predictedBase(src);
      if (base) this._owe(src, base, m.default_context, { m });
    }
  }

  /**
   * 38.5: the resume at the frame's init (the Node worker's too), never waited for: each owed download's missing files
   * from their kept bytes, through the models order (P from the config in force), as the app's call would fetch them;
   * the app's model() or prefetch() joins each file in flight (_fetchEntry). A refusal held (15.3) resumes nothing. The
   * bytes it brings are the CDN form held to the signed manifest; until a lease answer names their folder they are an
   * early fetch's (`early:<build>`: another folder, a refusal or a stop drops them, 38.6). The lease is not asked beside
   * it here (38.5 item 2): on the web its first lease needs Turnstile, which must not run with no ask of the app, and a
   * failed attempt would make the app's own call wait (18.4.7.3); the app's call asks it, and the files are then there.
   */
  async _resumeOwed() {
    try { this._owedLeftBy404(); } catch (_) { /* nothing left */ }
    const owed = this._owedRecords();
    if (!owed.length) return;
    if (this.ql.modelStopped || this.ql.stopped) return; // 15.3: the removal is the stop's (_purge)
    const cancel = (this._resumeCancel = { on: false, hooks: new Set() });
    for (const rec of owed) {
      if (cancel.on || this._closed) return;
      const m = this._storedManifest(rec.build);
      if (!m) { this.state.set(rec.key, null); continue; } // nothing to resume from
      // 38.5 item 6: the config in force names another build for this context: the app's download moves to it at its call
      // (4.1.0: in every context, and with the config stored when this start has not fetched one yet: a build the config
      // no longer names is never resumed, and its record kept no build on the device, _sweep)
      const cfg = (this.ql.config || ((this.ql.state.get('config') || {}).cfg) || {}).recommended;
      if (cfg && typeof cfg.revision === 'string' && cfg.revision !== rec.build) { this.state.set(rec.key, null); continue; }
      // (4.1.0: an update's download waiting out a failure, _mayTry: not resumed before its time)
      if (rec.kind === 'update' && !this._mayTry(rec.build, 'ahead')) continue;
      const out = await this._resumeOne(rec, m, cancel, this._initAt);
      if (cancel.on) return;
      if (!out) continue;
      if (!out.ok && rec.kind === 'update') {
        this._tried(rec.build, 'ahead');
        // (44.4: a fetch that failed is not now; a hash or a signature still sends its signal, 24.9)
        const src = this._storedSource(rec.build);
        if (src) this._trialEnd(src, 'fetch', out.error, {}).catch(() => {});
      }
      if (out.dlx.lastHost) this._resumedHost = out.dlx.lastHost;
      this._continuity(m.version, rec.build, { continued: 'start', resumedKb: Math.floor((out.dlx.keptBytes || 0) / 1000), resumeMs: out.resumeMs });
      (this._resumedBuilds || (this._resumedBuilds = new Set())).add(rec.build);
      await this.state.flush().catch(() => {});
    }
  }

  /**
   * One owed download (38.5): the files of its build and context that are not on the device fetched from their kept
   * bytes through the models order (P from the config in force), each stored in its CDN form in the build. null when
   * nothing was missing; else { ok, error, dlx, bytes, resumeMs (from `t0` to its first byte) }. A cancel ends it.
   */
  async _resumeOne(rec, m, cancel, t0 = null) {
    const fs = this._fs(rec.build);
    const todo = [];
    let installed = true;
    for (const f of this._needed(m, rec.context, { recited: this._recitedOn() })) {
      const dec = storedPath(f);
      if (await fs.has(f.encoding === 'qle1' ? QLC.FORM_DEVICE : QLC.FORM_PLAIN, dec).catch(() => false)) continue;
      installed = false;
      if (f.encoding === 'qle1' && rec.fetched && await fs.has(QLC.FORM_CDN, dec).catch(() => false)) continue;
      todo.push(f);
    }
    // (4.1.0: every file installed: the download ended ready, owed no more)
    if (installed) { this.state.set(rec.key, null); return null; }
    if (!todo.length) return null;
    if (!rec.confirmed) this.state.set(`early:${rec.build}`, true);
    const base = this.ep.origin(this.ep.roles.models.p) + rec.folder;
    const dlx = await this._download(todo);
    dlx.resume = true;
    let first = true, resumeMs = null, bytes = 0;
    const onFirst = () => { if (!first) return; first = false; resumeMs = Number.isFinite(t0) ? this.clock() - t0 : null; };
    let ok = true, error = null;
    try {
      await this._lanes(todo, async (f) => {
        if (cancel.on) return;
        const n = await this._fetchEntry(base, f, { cancel, dlx, build: rec.build, onBytes: (x) => { if (x > 0) onFirst(); } });
        bytes += n;
      });
    } catch (e) { ok = false; error = e; }
    if (ok && !cancel.on) {
      const r = this.state.get(rec.key);
      if (r) this.state.set(rec.key, { ...r, fetched: true });
    }
    return { ok: ok && !cancel.on, error, dlx, bytes, resumeMs };
  }

  /**
   * 38.4 (web): the page is hidden or left: the bytes of every unfinished block of every file in flight are written now
   * (a block shorter than 4 MiB, recorded with its length), so a page closed later loses only what arrived after. A block
   * is written from its first byte as far as its bytes run without a gap. Out of the calls' queue (serve.js): a download
   * in flight is the call that holds it.
   */
  flushPartials() {
    const jobs = [];
    for (const pt of (this._partials || new Map()).values()) {
      const keep = pt.keep;
      const buf = pt.buf();
      for (let i = 0; i * pt.block < pt.size; i++) {
        if (pt.kept.has(i)) continue;
        const lo = i * pt.block;
        const span = buf.spans.find(([a, b]) => a <= lo && lo < b);
        if (!span) continue;
        const len = Math.min(span[1], lo + pt.block, pt.size) - lo;
        if (len <= 0 || len === pt.block || pt.short.get(i) === len) continue;
        pt.short.set(i, len);
        jobs.push(this._serial(() => this.o.files.put(QLC.FORM_CDN, this._blockName(keep, i), buf.data.slice(lo, lo + len))).then(() => {
          const rec = this.state.get(`part:${keep.key}`) || { size: pt.size, block: pt.block, n: 0, validator: pt.validator() || null, ...(pt.host() ? { host: pt.host() } : {}) };
          const short = { ...(rec.short || {}) };
          short[i] = len;
          this.state.set(`part:${keep.key}`, { ...rec, short });
        }, () => {}));
      }
    }
    return Promise.all(jobs).then(() => this.state.flush()).then(() => jobs.length, () => jobs.length);
  }

  /** 38.3: the resume stops (the Client's close, removeModels, a stop) and is waited for; the owed records stay. 4.1.0:
   * and the download of a new build beside the open model (_updateAhead). */
  async _stopResume() {
    for (const c of [this._resumeCancel, this._ahead && this._ahead.cancel]) {
      if (c && !c.on) { c.on = true; for (const h of [...c.hooks]) { try { h(); } catch (_) { /* gone */ } } }
    }
    if (this._resuming) await this._resuming.catch(() => {});
    if (this._ahead && this._ahead.p) await this._ahead.p.catch(() => {});
  }

  // 38.8: the continuity counts of a download's entry (held until the server takes them: Telemetry4.SEND_CONTINUITY)
  _continuity(revision, build, o) {
    try { const t = this.ql && this.ql.telemetry; if (t && typeof t.recordContinuity === 'function') t.recordContinuity(revision, build, o); } catch (_) { /* never in the way */ }
  }

  // 38.8: a file of `keep.build` that started over, by why (counted in its download's entry, held until the server
  // takes it)
  _restarted(keep, why) {
    try {
      const m = keep && keep.build ? this._storedManifest(keep.build) : null;
      if (m) this._continuity(m.version, keep.build, { restarted: why });
    } catch (_) { /* never in the way */ }
  }

  // the build a verified manifest is (4.1.0: named with it by _manifest)
  _buildOf(man) { return man && typeof man.build === 'string' ? man.build : null; }

  // ---------- SPLIT_40.md section 35 (SDK 4.0.5): two hosts for one model file ----------

  /**
   * 35.1, 35.2: one download's context (one call's model files): its split file (the largest of the files it fetches),
   * the switch read now from the config in force (flags.download_split: the share's draw for today, no_helper), the
   * connection type, the hosts found unreachable or held in it, and its split run while one is live (the other files'
   * bytes are its `lane`s).
   */
  async _download(files) {
    const sw = splitSwitch(this.ql && this.ql.flags);
    let largest = null;
    for (const f of files) if (!largest || f.size > largest.size) largest = f;
    let shareOn = false;
    try { shareOn = sw.share > 0 && await inShare(sw.share, this._splitSeed(), utcDayOf(Date.now())); } catch (_) { shareOn = false; }
    return {
      split: largest ? largest.path : null, noHelper: sw.noHelper, shareOn, conn: this._connType(), out: new Map(), run: null, ended: false,
      isSplit(path) { return path === this.split; },
      lane(host, n) { if (this.run && !this.run.closed) this.run.lane(host, n); },
      hostOut(host, why) { if (!this.out.has(host)) this.out.set(host, why); if (this.run && !this.run.closed) this.run.hostOut(host, why); },
    };
  }

  /**
   * A download ended (34.9.2 item 1): every file in place and verified (`ok`), or failed to its caller. 35.9 `arms`:
   * on P, in the share (`acted`) or not (`count`); 34.9.7 item 3: `ready` on the host of its last file, `not_ready` on
   * the host of its last request; 34.9.2: the send after a download (a failed one sends its error report right after,
   * once the call's failure is reported: reportFailure).
   */
  _downloadEnd(dlx, ok) {
    if (!dlx || dlx.ended) return;
    dlx.ended = true;
    try {
      const t = this.ql && this.ql.telemetry;
      if (t && typeof t.recordSplit === 'function') t.recordSplit(this.ep.roles.models.p, dlx.shareOn ? 'arms_acted' : 'arms_count', ok ? 0 : 1);
    } catch (_) { /* never in the way */ }
    if (ok && !dlx.lastHost && this._resumedHost) dlx.lastHost = this._resumedHost; // (files the start's resume brought, 38.5)
    if (ok && dlx.lastHost) this._outcome(dlx.lastHost, 'ready');
    if (!ok && (dlx.lastAsked || dlx.lastHost)) this._outcome(dlx.lastAsked || dlx.lastHost, 'not_ready');
    if (!dlx.lastAsked && !dlx.lastHost) return; // nothing was asked: nothing to send
    if (ok) { this._sendAfterDownload(false); return; }
    // a failed download: its error report is made when the call's failure is reported (serve.js, reportFailure), which
    // sends both; at most 2 s later the hosts body goes anyway
    if (this._dlFailTimer) this.timers.clearTimeout(this._dlFailTimer);
    this._dlFailed = true;
    this._dlFailTimer = this.timers.setTimeout(() => { this._dlFailTimer = null; if (this._dlFailed) { this._dlFailed = false; this._sendAfterDownload(true); } }, 2000);
  }

  // 34.9.2: today's host counts sealed alone and sent at once with the bodies waiting (and, for a failed download, the
  // error reports queued); never in the way of the call
  _sendAfterDownload(failed) {
    try {
      const ql = this.ql;
      if (ql && typeof ql.sendAfterDownload === 'function') ql.sendAfterDownload({ failed }).catch(() => {});
    } catch (_) { /* never in the way */ }
  }

  // 34.9.7: a file's or a download's end on a host
  _outcome(host, key, cls = null) {
    try { const t = this.ql && this.ql.telemetry; if (t && typeof t.recordOutcome === 'function') t.recordOutcome(host, key, cls); } catch (_) { /* never in the way */ }
  }

  // 35.2: the device's 16 random bytes the share's draw is made from (kept with the SDK's state, never sent)
  _splitSeed() {
    let h = this.state.get('split.seed');
    if (typeof h !== 'string' || !/^[0-9a-f]{32}$/.test(h)) {
      h = hex(globalThis.crypto.getRandomValues(new Uint8Array(16)));
      this.state.set('split.seed', h);
    }
    return Uint8Array.from(h.match(/../g).map((x) => parseInt(x, 16)));
  }

  /** 35.6: the connection type (wifi, cellular, wired, other), never a network's name. A browser that does not say
   * (most desktops) and Node are `other`. */
  _connType() {
    if (typeof this.o.connType === 'function') { try { const c = this.o.connType(); if (CONN_TYPES.includes(c)) return c; } catch (_) { /* other */ } }
    try { const c = this.ep.connType(); if (CONN_TYPES.includes(c)) return c; } catch (_) { /* other */ }
    return connTypeOf(globalThis.navigator);
  }

  // 35.6: the process's memory of the decide (the winner and the phone-bound hold per connection type, the hosts that
  // served bad bytes); the decide's `t` is ms of this process's monotonic clock
  _splitMemory() { return this.splitMem || (this.splitMem = { winner: {}, phone_bound_until: {}, bad: [] }); }
  _mono() {
    if (typeof this.o.monoClock === 'function') return Math.floor(this.o.monoClock());
    if (this.o.clock) return Math.floor(this.clock());
    return Math.floor(globalThis.performance ? performance.now() : Date.now());
  }

  /** The split run of the split file (35.1): its decide, built from the order in force for the file, and its ranges. */
  _splitRun(dlx, buf, size, order, target, { keepFrom, stallMs, headMs, onProgress, progressed = null }) {
    const opt = this.o.download || {};
    const hosts = [];
    for (const h of order) if (!hosts.includes(h)) hosts.push(h);
    const decide = new SplitDecide({ size, order: hosts, noHelper: dlx.noHelper, shareOn: dlx.shareOn, memory: this._splitMemory(), conn: dlx.conn,
      constants: opt.split && typeof opt.split === 'object' ? opt.split : null });
    const run = new SplitRun({
      decide, buf, now: () => this._mono(), timers: this.timers,
      range: {
        stallMs,
        send: (host, lo, end, signal) => this._rangeSend(target, host, lo, end, signal, headMs),
        answer: (one, host, lo, end) => this._rangeAnswer(one, host, lo, end, size, target),
        meter: (host, m) => this._meterRange(host, m),
      },
      onCount: (field, host, n) => this._splitCount(field, host, n),
      // 35.8: a `p` action sets P (28.3 item 5)
      onP: (host) => this.ep.roles.models.settle(host, this.clock(), false),
      onWrite: (lo, end) => {
        if (progressed && end > lo) progressed(); // 28.12 item 13: a byte of the file written by a range
        const p = keepFrom(lo, end);
        if (p) p.catch(() => {});
        if (onProgress) onProgress(buf.written());
      },
      onWasted: (host, n) => this._splitCount('wasted', host, n),
      // 34.9.7: 34.5's cut moves the file's transfer for slowness (a move); section 35's B is not one
      onMove: (from, to) => {
        run.moved = true;
        try { const t = this.ql && this.ql.telemetry; if (t && typeof t.recordMove === 'function') t.recordMove(from, to, 'slow'); } catch (_) { /* never in the way */ }
      },
    });
    // 35.7: the file's hash goes to the decide only in the share
    run.hashes = dlx.shareOn;
    for (const [h, why] of dlx.out) run.hostOut(h, why);
    dlx.run = run;
    return run;
  }

  // the split file is whole: `files` on the host of its last byte (34.6), and the run leaves the download
  _splitDone(run, dlx, hashOk) {
    try {
      const t = this.ql && this.ql.telemetry;
      if (t && typeof t.recordHost === 'function' && run.lastHost) t.recordHost(run.lastHost, { files: 1 });
    } catch (_) { /* never in the way */ }
    run.close();
    if (dlx && dlx.run === run) dlx.run = null;
    return hashOk;
  }

  // 35.9: the decide's counts (probes, would_probe, gain, slow_switches, bad_body) and the bytes discarded at a cut
  _splitCount(field, host, n) {
    try {
      const t = this.ql && this.ql.telemetry;
      if (t && typeof t.recordSplit === 'function') t.recordSplit(host, field, n);
    } catch (_) { /* never in the way */ }
  }

  // one range of section 35: GET with Range bytes=lo-(end-1) and the request's usual headers, never If-Range (28.4)
  async _rangeSend(target, host, lo, end, signal, headMs) {
    let headers;
    try { headers = await this.ql.modelHeaders(); } catch (error) { return { error }; }
    headers.range = `bytes=${lo}-${end - 1}`;
    const ac = typeof AbortController === 'function' ? new AbortController() : null;
    if (ac && signal) { if (signal.aborted) ac.abort(); else signal.addEventListener('abort', () => ac.abort(), { once: true }); }
    try {
      const res = await this._stalls(this.ql.rawFetch(this.ep.origin(host) + target.path, { headers, redirect: 'error', ...(ac ? { signal: ac.signal } : {}) }), headMs, () => ac && ac.abort());
      return { res };
    } catch (error) { return { error }; }
  }

  /**
   * 35.5 item 7, 35.7 item 1: how a range's answer is read. Taken only as a 206 naming exactly its start, its end and
   * the manifest's size; any other 2xx is not its range (`ignored`); a 429, or a 503 with Retry-After, is a slow down
   * and a hold of 28.11 on that host for the path; a 4xx with a JSON error is a refusal (the call's answer, as 16.2
   * reads it on the file's request); anything else, or no answer, is unreachable.
   */
  async _rangeAnswer(one, host, lo, end, size, target) {
    if (one.error) return { kind: 'unreachable', cls: errorClass(one.error) };
    const r = one.res, s = r.status;
    if (s === 206) {
      const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(String(r.headers.get('content-range') || '').trim());
      if (m && Number(m[1]) === lo && Number(m[2]) === end - 1 && Number(m[3]) === size) { this.ql.noteModelServed(); return { kind: 'taken' }; }
      return { kind: 'ignored', cls: 'bad_body' };
    }
    if (s >= 200 && s < 300) return { kind: 'ignored', cls: 'bad_body' };
    const ra = retryAfterOf(r, this.clock());
    let b = null;
    if (s >= 400 && s < 500) { try { b = JSON.parse(await r.clone().text()); } catch (_) { b = null; } }
    const code = b && typeof b === 'object' && typeof b.error === 'string' && b.error ? b.error : null;
    if (s === 429) { this.ep.hold('models', target.path, host, ra, 429, code); return { kind: 'slow_down', cls: 'http_429' }; }
    if (s === 503 && ra !== null) { this.ep.hold('models', target.path, host, ra, 503); return { kind: 'slow_down', cls: 'http_503' }; }
    if (code) {
      if (s === 401 || s === 403) {
        this.ql.noteModelRefusal({ status: s, error: code, reason: b.reason });
        this._refused();
        return { kind: 'refusal', cls: statusClass(s), err: new SdkError('download_failed', `the CDN answered ${s}`, { stage: 'download', why: 'refused', http_status: s, error_code: code, host_role: 'models', fallback: true }) };
      }
      return { kind: 'refusal', cls: statusClass(s), err: new SdkError('download_failed', `the CDN answered ${s}`, { stage: 'download', why: 'http', http_status: s, error_code: code, host_role: 'models', fallback: true }) };
    }
    return { kind: 'unreachable', cls: statusClass(s) || 'bad_body' };
  }

  // one range's request into the day's per-host counts (34.6): sent, its status time, its bytes; unreachable once when
  // it ended so (28.3 item 3), never when cancelled (a cut, the call's close)
  _meterRange(host, m) {
    try {
      const t = this.ql && this.ql.telemetry;
      if (!t || typeof t.recordHost !== 'function') return;
      t.recordHost(host, { requests: 1, unreachable: m.again && !m.cancelled ? 1 : 0, ttfbMs: m.ttfb, bytes: m.bytes,
        transfer: m.ttfb !== null ? { bytes: m.bytes, ms: this.clock() - m.bodyAt } : null, files: 0, cls: m.cancelled ? null : m.cls || null });
    } catch (_) { /* never in the way of the download */ }
  }

  // whether a call before this one kept blocks of any of `files` of `build`, or (4.0.2) a whole file an early fetch
  // stored before its lease failed to come (part of a download on the device)
  async _anyKept(files, build) {
    const fs = this._fs(build);
    for (const f of files) {
      // (4.1.0: the file's own record, else a 4.0.x record of its path, _keptBlocks)
      const rec = this.state.get(`part:${this._keepOf(f, build).key}`) || this.state.get(`part:${f.path}`);
      // (4.0.5: or blocks past a gap, `more`)
      if (rec && ((Number.isInteger(rec.n) && rec.n > 0) || (Array.isArray(rec.more) && rec.more.length > 0) || (rec.short && Object.keys(rec.short).length > 0))) return true;
      if (f.encoding === 'qle1' && await fs.has(QLC.FORM_CDN, f.decoded.path).catch(() => false)) return true;
    }
    return false;
  }

  /**
   * ERRORS_40.md 24.4 rule 1 (4.0.2): a file or the manifest of a build that got no HTTP answer at all, when nothing of
   * what the call downloads is on the device or arrived in it (on_device none: a first install, another context's
   * files), is needs_connection, not download_failed: the call cannot go on without that request. The token request a
   * model request needs (a page holds its token for the page session only) is such a request too (24.4 rule 3a: the
   * token gates the files). `partial`: part of
   * the download is on the device or came in this call (on_device partial): it stays download_failed, which says the
   * download resumes. Anything else is returned as it is. (28.12, 4.0.5: a request no host gave a status to by the
   * budget is `connect_timeout`, no HTTP answer at all as network is, 24.3 and 24.4 rule 1.)
   */
  _noAnswer(e, partial) {
    if (partial || !(e instanceof SdkError) || e.code !== 'download_failed' || (e.why !== 'network' && e.why !== 'connect_timeout') || !['download', 'manifest', 'attest'].includes(e.stage)) return e;
    const out = new SdkError('needs_connection', e.message, { stage: e.stage, why: e.why, needs: 'model' });
    if (e.host_role) { out.host_role = e.host_role; out.fallback = e.fallback; }
    return out;
  }

  /**
   * 24.13 (4.0.2): what a needs_connection of call `op` waits for. 'model': files the call needs are not on the device
   * (a file or manifest request got no answer, a first install, another context's files); 'lease': every file of the
   * call's build and context is on the device and only Quran Lab's answer is missing. Never throws: 'model' when it
   * cannot tell.
   */
  async needsOf(err, op, args = {}) {
    try {
      if (err && (err.needs === 'model' || err.needs === 'lease')) return err.needs;
      if (err && (err.stage === 'download' || err.stage === 'manifest')) return 'model';
      // the build the call opens: the open model's, else the held lease's, else the one the config names (its manifest
      // as stored on the device)
      let man = this.model ? this.model.man : null;
      if (!man) {
        const rec = this.ql && this.ql.config && this.ql.config.recommended;
        const build = this.leaseInfo && this.leaseInfo.src ? this.leaseInfo.src.build : rec && typeof rec.revision === 'string' ? rec.revision : null;
        const text = build ? this.state.get(`manifest:${build}`) : null;
        man = text ? { m: JSON.parse(text), build } : null;
      }
      if (!man || !man.m || !Array.isArray(man.m.files)) return 'model';
      const asked = (op === 'start' || op === 'warm') && typeof args.context === 'string' && man.m.contexts.includes(args.context) ? args.context : null;
      // (4.0.2: a file an early fetch kept, its CDN form, is on the device and needs only the lease to install)
      const fs = this._fs(man.build);
      for (const f of await this._missing(man, this._context(man.m, asked))) {
        if (!(f.encoding === 'qle1' && await fs.has(QLC.FORM_CDN, f.decoded.path))) return 'model';
      }
      return 'lease';
    } catch (_) { return 'model'; }
  }

  // 18.4.4 to 18.4.10: one lease for this build, held by the Core (and never anywhere else)
  // one lease request's outcome into the day (17.8 `lease`), in the same flush as the rest of the step. An attempt that
  // brought no lease is told to the Core as unreachable or refused (18.4.7.1, attemptOutcome), which decides the grace;
  // one attempt runs at a time (a model open past exp waits for the one running).
  _lease(src) {
    // (one attempt per build at a time, joined by every caller for that build; an attempt for another build
    // in flight is never waited for. Queued behind one, a window's lease of the new build waited on the build in use's
    // refresh, whose answer waited for the window's trial: each on the other, until the next app call)
    const mine = this._attempts.get(src && src.build);
    if (mine) return mine;
    { const u = this._inUse(); this._askedInUse.set(src && src.build, !(src && src.window) && !!u && !!src && u.build === src.build); }
    // 4.1.0: an attempt for another build than the one whose lease the Core holds (an update's trial, the build in use
    // leased again after a window) says nothing of the held lease (44.6 item 6, 18.4.7.1): its failure is never told to
    // the Core (which would end that lease's grace), starts no row of failures for its refresh, and is no attempt "less
    // than 60 s ago" for the held build's next open. A new build's attempts in a window have a row of their own
    // (update.row, 44.6 item 3). Whose lease the Core holds is read when the failure is told (below)
    const win = src && src.window ? src.window : null;
    // (the build in use's row of 18.4.7.3 is its attempts', whatever lease the Core holds: a
    // refresh of the build in use while the Core held the new build's had no row, so it was asked again at once, without
    // end; only telling the Core, qlc_lease_attempt, follows the lease the Core holds)
    const inUse = this.leaseInfo ? this.leaseInfo.build : null;
    const forInUse = !win && (!inUse || !src || inUse === src.build);
    let charged = forInUse; // (the attempt's own at its end: one whose build is no longer in use when it fails is not)
    // 40.6 (4.0.5): the attempt's hops, its token's, challenge's and lease request's answers that were not taken
    const col = this.ep.collect(['attest', 'lease']);
    const p = (async () => {
      try {
        // 44.6 item 5, the lease floor: no request within 30 minutes of a good lease for the build while the one kept
        // for it is valid (put back when the Core holds another); one refused at its put-back lifts it
        const floor = this._floorLease(src);
        if (floor) return await floor;
        const li = await this._leaseOnce(src);
        this.ql.telemetry.recordLease('ok');
        if (forInUse) this._setRow(0, 0);
        if (win) this._updateRow(src.build, null, true);
        return li;
      } catch (e) {
        const ch = chainOf(col.hops);
        if (ch && e && typeof e === 'object') { try { e.chain = ch; } catch (_) { /* a frozen error keeps its own */ } }
        // 4.0.2: an attempt the client's close() gave up on (it ends after the close: its answer, or its failure, is never
        // the learner's) is no failed attempt: nothing told to the Core, no row of failures, no backoff, nothing counted
        if (this._closed) throw e;
        // (nor is an answer turned away because its build is no longer in use, 40a9e66: another build is current and its
        // lease is held; counted, it set a row of failures on the new build's row and told the Core of a failure)
        if (e && e.notInUse) throw e;
        this.ql.telemetry.recordLease(e.leaseCause || (['needs_connection', 'download_failed'].includes(e.code) ? 'offline'
          : ['invalid_key', 'sdk_too_old', 'server_rejected'].includes(e.code) ? 'refused' : 'other'));
        const outcome = attemptOutcome(e);
        e.attempt = outcome;
        // 18.4.7.3: every failed attempt counts in the row, an app's call as well, and sets the next background attempt
        // (a fresh draw, its Retry-After the floor); a verified stop ends it. One failed from a Retry-After hold made no
        // request (28.11 item 2): not an attempt, the next one only not before the hold's end
        const ra = Number.isFinite(e.retryAfter) ? e.retryAfter : null;
        // (44.6 item 3: a window's attempt that brought no lease waits in the new build's own row; a cancelled one is none)
        if (win && outcome !== 'stop') { if (!e.held && !this._keptValid(src.build)) this._updateRow(src.build, ra); throw e; }
        // (an attempt asked for the build in use that fails once another build is in use, a trial's switch meanwhile:
        // the row is the new build's now, and the failure is never charged to it)
        // (and while a switch writes its record: the build current on the device is the new one already, as `ready()`
        // reads it for an answer, for an attempt asked while its build was in use)
        const movedOn = this._askedInUse.get(src && src.build) === true && (() => { const u = this._inUse(); return !!u && !!src && u.build !== src.build; })();
        const forInUseNow = forInUse && (!this.leaseInfo || !src || this.leaseInfo.build === src.build) && !movedOn;
        charged = forInUseNow || outcome === 'stop';
        if (!forInUseNow && outcome !== 'stop') throw e;
        if (outcome === 'stop') this._setRow(0, 0);
        else if (e.held) this._setRow(Math.max(this.leaseRow.n, 1), Math.max(this.leaseRow.at, this.clock() + 1000 * (ra || 1)));
        else this._setRow(this.leaseRow.n + 1, this.clock() + 1000 * leaseBackoffS(ra, this.o.random || Math.random));
        // (whose lease the Core holds is read now, at the telling: a window may have handed it another build's meanwhile)
        const heldNow = this._coreBuild || (this.leaseInfo && this.leaseInfo.build) || null;
        const forHeldNow = !heldNow || !src || heldNow === src.build;
        if (outcome !== 'stop' && forHeldNow && !this._attemptTold.has(src.build)) { try { this.core.leaseAttempt(outcome); } catch (_) { /* no lease held */ } }
        if (outcome !== 'stop' && forHeldNow) this._persist(); // the Core keeps the outcome in its saved state
        this._noteLastFailure(e);
        throw e;
      } finally {
        col.stop();
        if (this._attempts.get(src && src.build) === p) this._attempts.delete(src && src.build);
        if (this._attempt === p) { this._attempt = null; this._attemptBuild = null; }
        this._attemptTold.delete(src && src.build);
        if (charged) this._attemptEnded = this.clock();
        this.state.flush().catch(() => {});
      }
    })();
    this._attempts.set(src && src.build, p);
    this._attempt = p; // (the latest attempt, any build's: what a close waits for, and no renewal while one runs)
    this._attemptBuild = src && src.build;
    return p;
  }

  /**
   * A model open (or prefetch) past the held lease's exp (18.4.7.1): one attempt first (none when one ended less than
   * 60 s ago; the one running is waited for), at most 10 s. No outcome by then: unreachable, told now, and the open goes
   * on; the late answer is used as usual (a lease is taken, a refusal told). Then the Core decides: a new lease, or the
   * held one in its grace (an attempt since the lease unreachable and none refused), else the
   * attempt's error. Each open in grace is a silent error report (lease, grace).
   */
  async _expiredLease(src) {
    const li = this.leaseInfo;
    const wait = Number.isFinite(this.o.attemptWaitMs) ? this.o.attemptWaitMs : ATTEMPT_WAIT_MS;
    let failure = null;
    // no attempt when one ended less than 60 s ago, or (18.4.7.3) while the row of failed attempts waits and the held
    // lease is in its grace: an open in grace never asks before the backoff allows; one with no grace asks at once
    // (the Core's grace is that of the lease it holds: none for this build while it holds another build's, and an
    // attempt of this build is never told to it then, as _lease says)
    const holds = !this._coreBuild || this._coreBuild === src.build;
    let inGrace = false;
    if (holds) { try { inGrace = this.core.leaseGrace().inGrace; } catch (_) { inGrace = false; } }
    const waiting = this.leaseRow.n > 0 && this.clock() < this.leaseRow.at && inGrace;
    const recent = !this._attempts.get(src.build) && ((this._attemptEnded && this.clock() - this._attemptEnded < 60_000) || waiting);
    if (!recent) {
      const p = this._lease(src);
      let timer = null;
      const late = new Promise((resolve) => { timer = this.timers.setTimeout(() => resolve({ late: true }), wait); });
      const r = await Promise.race([p.then((x) => ({ li: x }), (e) => ({ e })), late]);
      this.timers.clearTimeout(timer);
      if (r.li) return r.li;
      if (r.late) {
        // no outcome in time: unreachable now (the attempt goes on; its answer is used when it comes)
        if (holds) {
          this._attemptTold.add(src.build);
          try { this.core.leaseAttempt('unreachable'); } catch (_) { /* no lease held */ }
        }
        p.catch(() => {});
        failure = Object.assign(new SdkError('needs_connection', 'no answer to the lease request within 10 s', { stage: 'lease', why: 'timeout' }), { attempt: 'unreachable' });
      } else failure = r.e;
    } else failure = this._lastFailure || null;
    if (failure && failure.attempt) this._lastFailure = failure;
    if (this.ql.modelRefusal) throw this._stopError(this.ql.modelRefusal);
    let g = { inGrace: false, until: 0 };
    if (holds) { try { g = this.core.leaseGrace(); } catch (_) { /* none */ } }
    if (g.inGrace && li && li.build === src.build) {
      if (!li.man) li.man = await this._manifest(li.src || src, li.base);
      li.grace = { until: g.until, failure };
      return li;
    }
    throw leaseError(failure);
  }

  // one open in grace: the silent report of ERRORS_40 24.1 (stage lease, reason grace, code none), naming how the
  // attempt that brought no lease ended (24.3: network, timeout, http, rate_limited, redirect, invalid_answer, invalid)
  _reportGrace(li) {
    const f = li && li.grace && li.grace.failure;
    // the answer's status whichever request of the attempt ended it: the lease route's own (http_status) or a token or
    // challenge answer (a PlatformError's status: a 503 on the token route was once reported without it)
    const s = f ? Number(f.http_status || f.status) || 0 : 0;
    try {
      this.ql._occur({ stage: 'lease', reason: 'grace', code: 'none', ...(s ? { http_status: s } : {}),
        error_code: graceCause(f), ...(f && chainOf(f.chain) ? { chain: chainOf(f.chain) } : {}) });
    } catch (_) { /* never in the way */ }
  }

  // ERRORS_40 24.1: the silent report of a lease given without a Turnstile pass (18.4.9)
  _turnstileUnverified(a) {
    try {
      const why = typeof a.turnstile_why === 'string' && /^[a-z_]{1,24}$/.test(a.turnstile_why) ? a.turnstile_why : 'unverified';
      this.ql._occur({ stage: 'lease', reason: 'turnstile_unverified', code: 'none', error_code: why });
    } catch (_) { /* never in the way */ }
  }

  /**
   * 4.0.1: the first lease's challenge and its invisible Turnstile token, asked at the page's start (init) instead of at
   * its first lease: { challenge, token (as the frame gives it: a token, false or null), at (when the challenge came) }.
   * The cdata binds the token to that challenge (18.4.9), so the two are only ever used together.
   */
  async _earlyTurnstile() {
    await this.ql.token();
    const challenge = await this.ql.challenge();
    const at = this.clock();
    const cdata = await turnstileCdata(this.keys.installHex, challenge);
    const token = await this.o.turnstile({ action: 'lease', cdata }).catch(() => false);
    return { challenge, token, at };
  }

  // the early pair, once, when it is still fresh (EARLY_MAX_MS: a challenge lives 5 minutes, a token 300 s); else null
  async _takeEarly() {
    const p = this._early;
    if (!p) return null;
    this._early = null;
    const e = await p.catch(() => null);
    return e && this.clock() - e.at < EARLY_MAX_MS ? e : null;
  }

  async _leaseOnce(src) {
    const ql = this.ql, keys = this.keys;
    let renewedCert = false, renewedChallenge = false, freshTurnstile = false, renewedToken = false, proofAgain = false;
    const early = await this._takeEarly();
    for (let attempt = 0; attempt < 5; attempt++) {
      const pair = attempt === 0 ? early : null;
      await ql.token();
      // (the certificate this ask carries, taken once: another build's attempt that attests again meanwhile changes
      // nothing of this one's request, nor of how its refusal is read)
      const cert = ql.usableCert;
      const challenge = pair ? pair.challenge : await ql.challenge();
      const { core, installSig } = await this.core.leaseAsk(challenge, src.build);
      const askedUnder = !!core && Number(core.piece) > 0; // the proof is made under a piece (core.piece, 0 without one)
      const body = { v: 1, platform: ql.platform, install_cert: cert, install_key: b64u(keys.spki), install_sign_key: b64u(keys.signSpki),
        challenge, install_sig: installSig, model: src.modelId, version: src.version, build: src.build, key_id: src.keyId, core };
      if (!this.turnstilePassed && this.o.turnstile) {
        // null: no widget (no site key: no gate); false: the invisible check gave no token: the lease is asked without
        // one and the server gives the unattested class (18.4.9: never a refusal, never a box). The early
        // pair's token was made for its challenge, the one this ask carries
        let token;
        if (pair) token = pair.token;
        else {
          const cdata = await turnstileCdata(keys.installHex, challenge);
          token = await this.o.turnstile({ action: 'lease', cdata }).catch(() => false);
        }
        if (token) body.turnstile = token;
      }
      // 4.0.2: the stops seen so far, as the request goes out: an answer to a request sent before a stop (one that
      // came by another route while it was in flight) is never handed to the Core (the Core takes any verified lease,
      // even after a stop: a revoked key would open again). As Android's Lease.kt
      const stops = this._stopGen;
      const r = await ql.modelKey(body, (res, status) => this._leaseAnswer(res, status, src, stops));
      const a = r.body || {};
      // 28.7: the lease request's role and whether more than one api host was asked
      const hf = { host_role: 'api', fallback: !!r.fallback };
      // 18.4.7.1: the API's refusal is a 4xx other than 429 whose body is JSON with an error string; any other answer
      // that brings no lease is unreachable
      const refusal = r.status >= 400 && r.status < 500 && r.status !== 429 && r.body !== null && typeof a.error === 'string' && a.error !== '' ? 'refused' : 'unreachable';
      if (r.status >= 200 && r.status < 300 && r.value && r.value.got) {
        // the server gave the unattested class without a Turnstile pass (no token, a doubtful one, or Turnstile down):
        // no page session certificate, so the next lease asks again; reported, silently (ERRORS_40 24.1)
        if (a.turnstile === 'unverified') this._turnstileUnverified(a);
        else if (body.turnstile) this.turnstilePassed = true;
        // the host's answer as taken (28.3): its base, manifest and the lease the Core accepted (_leaseAnswer), which
        // started its save the moment the Core took it
        await this._bounded(this._leaseSaving);
        return r.value.li || this.leaseInfo;
      }
      if (this._closed) throw new SdkError('download_failed', 'the client was closed', { stage: 'lease', why: 'cancelled' });
      // 40.5 (4.0.5): a 2xx that no host's check took (each host unreachable, 28.5): reason invalid_answer, error_code the
      // first host's check (expired_on_arrival: the Core refused the lease as it arrived), download_failed by 24.4 rule 2.
      // It is never handed to the Core again, and never needs_connection: 4.0.2 accepted the first host's answer once
      // more here and gave needs_connection (lease, expired, -5) for a lease the Core refused as expired on arrival
      if (r.status >= 200 && r.status < 300) {
        const check = r.check || null;
        const words = check === 'site_mismatch' ? ': the lease names another site than the one this page is on' : check === 'expired_on_arrival' ? ': the lease had ended when it arrived (check the device clock)' : '';
        throw Object.assign(new SdkError('download_failed', `no api host gave a lease answer this SDK takes (${check || 'invalid_answer'}${words}); the SDK tries again`,
          { stage: 'lease', ...hf, why: 'invalid_answer', http_status: r.status, ...(check ? { error_code: check } : {}) }),
        // (17.8's lease causes as before 4.0.5: expired on arrival is expired, another site a refusal)
        { leaseCause: check === 'expired_on_arrival' ? 'expired' : check === 'site_mismatch' ? 'refused' : 'other', attempt: 'unreachable' });
      }
      // the server cannot answer now (a 5xx, 503 lease_unavailable with Retry-After when a dependency is down, or a
      // 429): never a refusal. Nothing goes to the Core (the piece in force stays: the server checked no proof), the
      // refresh asks again after Retry-After (_scheduleRefresh), and a kept lease or the offline grace goes on
      if (r.status >= 500 || r.status === 429) {
        throw new SdkError('download_failed', `Quran Lab's server answered ${r.status}${a.error ? ` ${a.error}` : ''} for the lease; the SDK tries again`,
          { stage: 'lease', ...hf, why: r.status === 429 ? 'rate_limited' : a.error === 'lease_unavailable' ? 'lease_unavailable' : 'http', http_status: r.status, ...(typeof a.error === 'string' ? { error_code: a.error } : {}),
            retryAfter: retryAfterS(r.retryAfter, a.error), ...(r.held ? { held: true } : {}) });
      }
      // every refusal body goes to the Core: a signed stop it verifies clears its lease and the device-form files
      // (18.4.10); any other refusal while a new data piece is in force sends it back to the last good piece for the
      // next ask (18.6.7)
      let stopped = false;
      if (r.status >= 400 && r.text) {
        try { stopped = this.core.refusalAccept(r.text, certField(cert, 'key') || ''); } catch (_) { stopped = false; }
        if (!stopped) this._persist(); // the Core went back to its last good piece by its own rule: kept
      }
      if ((r.status === 401 || r.status === 403) && typeof a.signed === 'string') {
        const err = new PlatformError(r.status, a.error || 'invalid_key', a.message || '');
        err.reason = a.reason;
        if (stopped) { ql._refusal(err); await this._purge({ stop: true }); throw Object.assign(this._stopError(err), { attempt: 'stop' }); }
        throw Object.assign(new SdkError('server_rejected', `the lease route refused: ${a.error} (an unsigned or unverified stop changes nothing)`, { stage: 'lease', ...hf, why: 'refused', http_status: r.status, error_code: a.error }), { attempt: refusal });
      }
      if (r.status === 401 && a.error === 'install_cert_invalid' && !renewedCert) { renewedCert = true; await ql.reattest(cert); continue; }
      if (r.status === 401 && a.error === 'challenge_invalid' && !renewedChallenge) { renewedChallenge = true; continue; }
      if (r.status === 401 && a.error === 'invalid_token' && !renewedToken) { renewedToken = true; ql._token = null; continue; }
      // (a stored certificate the server no longer counts as a pass, too: a token is asked for now)
      if (r.status === 403 && (a.error === 'turnstile_required' || a.error === 'turnstile_failed') && !freshTurnstile && this.o.turnstile) { freshTurnstile = true; this.turnstilePassed = false; continue; }
      // a proof refused (the Core's digest under the piece in force): one more ask, under the piece the Core falls back to
      if (r.status === 403 && a.error === 'lease_integrity_failed' && a.why === 'core' && askedUnder && !proofAgain) { proofAgain = true; continue; }
      if (r.status === 403 && a.error === 'sdk_too_old') throw Object.assign(new SdkError('sdk_too_old', a.min_sdk ? `this key needs SDK ${a.min_sdk}` : 'the Core release is not served', { stage: 'lease', ...hf, why: 'refused', http_status: 403, error_code: 'sdk_too_old' }), { attempt: 'refused' });
      if (r.status === 404 && a.error === 'build_unknown') { await ql.refreshConfig().catch(() => {}); throw Object.assign(new SdkError('model_unavailable', 'the build is not leased; the config is refreshed', { stage: 'lease', ...hf, why: 'http', http_status: 404, error_code: 'build_unknown' }), { attempt: 'refused' }); }
      // 18.4.10: a 403 lease_integrity_failed names the failed check; the developer's message says it, the report's
      // error_code is why:check (ERRORS_40.md 24.3, contract 69326fb); the code stays server_rejected
      if (r.status === 403 && a.error === 'lease_integrity_failed') {
        throw Object.assign(new SdkError('server_rejected', integrityDetail(a.why, a.check),
          { stage: 'lease', ...hf, why: 'integrity_failed', http_status: 403, error_code: integrityCode(a.why, a.check) || 'lease_integrity_failed' }), { leaseCause: 'refused', attempt: refusal });
      }
      // ERRORS_40.md 24.4: no answer is needs_connection; a server's 5xx or 429 is download_failed, naming it
      // (28.12, 4.0.5: why `connect_timeout` when the first host had no status by the budget's end, 24.3)
      if (r.status === 0) throw Object.assign(new SdkError('needs_connection', 'no lease now (no answer); the SDK tries again', { stage: 'lease', ...hf, why: noStatusReason(r.error) }), { attempt: 'unreachable' });
      // 24.14 (4.0.5): a refusal whose error the catalogue has words for (lease_attestation_required: the web SDK is
      // exempt from strict attestation, Node on a Mac included, but says the words should it ever be refused so)
      throw Object.assign(new SdkError('server_rejected', `the lease route answered ${r.status} ${a.error || ''}`.trim(), { stage: 'lease', ...hf, why: refusal === 'refused' ? 'refused' : 'invalid', http_status: r.status, ...(a.error ? { error_code: String(a.error) } : {}),
        ...(REJECTION_REASONS.includes(a.error) ? { words: String(a.error) } : {}) }),
        { leaseCause: /turnstile|install_cert|attestation/.test(String(a.error)) ? 'attestation' : 'refused', attempt: refusal });
    }
    throw Object.assign(new SdkError('server_rejected', 'no lease after the repeats the contract allows', { stage: 'lease', why: 'invalid' }), { attempt: 'refused' });
  }

  // 28.3 and 28.5: a host's lease answer is taken only when it is one of 18.4.5 (a base on a host of the allow-list,
  // 28.4) and the Core accepts its lease; else that host is unreachable and the next api host is asked the same
  // request. The manifest is read from the base first (the Core checks the lease against it); a manifest that cannot
  // be had ends the attempt with that failure.
  // 40.5 (4.0.5): an answer not taken names the first check it failed, in the order of the contract: the answer's form
  // (leaseAnswerCheck), its base on the allow-list (base_host), then the Core's accept by its status and qlc_detail
  // (coreAcceptCheck: expired_on_arrival, signature, ...). Until 4.0.5 each was the host unreachable with no check.
  async _leaseAnswer(res, status, src, stops = this._stopGen) {
    let text = '';
    try { text = await res.text(); } catch (_) { text = ''; }
    // (a test build's own model host, an http stand-in of its seams, is taken as the endpoint set reads it)
    const check = leaseAnswerCheck(text, { ownBase: (b) => Object.values(this.ep.origins || {}).some((x) => typeof x === 'string' && b.startsWith(x + '/')) });
    if (check) return rejected(check);
    const a = JSON.parse(text);
    if (!this.ep.baseOf(a.base)) return rejected('base_host');
    const man = await this._manifest(src, a.base);
    if (this._closed) return null; // (4.0.2: the Core is gone with the close)
    // (4.0.2: a stop came while the request was in flight: the answer ends the request here, never asked of another
    // host and never handed to the Core)
    if (this._stoppedSince(stops)) throw this._stopNow();
    // (4.1.0, 44.5 item 5: a window's lease ended by a take, the app's open or the close is never accepted: no other
    // build's lease goes into the Core outside a window between takes)
    const win = src.window || null;
    const leaseBytes = unb64u(a.lease);
    // (a window's answer that comes after the window ended is never thrown away: kept as the new
    // build's lease, not accepted into the Core, so the next window or trial takes it with no request)
    const late = () => {
      this._keepLate(src, a, a.base, leaseBytes);
      return new SdkError('download_failed', 'the update window ended', { stage: 'lease', why: 'cancelled' });
    };
    if (this._winEnded(win)) throw late();
    // (an answer for another build than the one a trial runs for, a refused put-back's
    // request or an expired lease's attempt in the background, waits for that trial's end before the Core takes it:
    // taken during the trial it made the trial's next install fail QLC_E_LEASE. Once the trial made its build current,
    // the answer is the old build's, and the Core never takes it)
    // (an attempt asked for the build in use: its answer is never taken once another build is current, however late)
    const wasInUse = !win && this._askedInUse.get(src.build) === true;
    await this._afterTrial(src.build, !win);
    let got;
    if (win) this._windowMark(src.build);
    // spec fix 17 (18.4.7.4, 44.8): the answer's signed time goes to the Core before the accept of the same answer,
    // where the Core exports qlc_lease_time; one the Core refuses changes nothing, and is never the app's error. (The
    // put-back of 44.5 is no answer and hands over none, _acceptKept)
    if (typeof a.time === 'string' && a.time) this.lastLeaseTime = this.core.leaseTime(a.time);
    // (the window's end is checked right before qlc_lease_accept, after the key agreement it waits for: no other
    // build's lease enters the Core once a take has started)
    const ready = () => {
      if (win && this._winEnded(win)) throw Object.assign(late(), { late: true });
      // (a trial of another build that began during the agreement: this answer waits for its end, as above; first, so
      // one that comes while the switch's record is written waits for the switch, and is taken if the switch rolls back)
      if (this._trialRun && this._trialRun.build !== src.build) throw Object.assign(new Error('a trial of another build began'), { trialBegan: true });
      // (an answer for the build in use, and another build current now: never taken)
      if (wasInUse) { const now = this._inUse(); if (now && now.build !== src.build) throw notInUseError(); }
    };
    const accept = async () => {
      for (;;) {
        try { return await this.core.leaseAccept(leaseBytes, man.bytes, src.build, ready); } catch (e) {
          if (!(e && e.trialBegan)) throw e;
          await this._afterTrial(src.build, !win);
        }
      }
    };
    try { got = await accept(); } catch (e) {
      if (e && (e.late || e.notInUse)) throw e;
      // a stop the Core holds: the answer ends the request with it (never a check)
      if (e instanceof CoreError && e.status === QLC.E_STOPPED) throw this._coreError(e, 'the lease');
      // (a failure before the Core's call: the key store's agreement for the lease, WebCrypto's)
      return rejected(e instanceof CoreError ? coreAcceptCheck(e.status, e.detail) : 'core:keystore');
    }
    // 4.0.2: the lease is the Core's from here: kept at once, before anything else waits (a page closed or a close()
    // after this point keeps it)
    const li = this._tookLease(src, a, a.base, man, got, leaseBytes);
    return { base: a.base, man, got, li };
  }

  /**
   * A lease the Core has just accepted (18.4.5), in the same step, with no wait before the save starts: the answer's
   * install certificate, its data piece (spec fix 16: right after the accept, always; the Core keeps it pending in its
   * saved state and puts it in force at the next model open; one that does not verify changes nothing), the frame's
   * lease facts, the end of the row of failures (18.4.7.3) and the next refresh from this lease's refresh_after; then
   * the save (_persist, as `_leaseSaving`), so a page closed or a close() at any later point keeps this lease (4.0.2:
   * before, the save came after more waits, and a close() between lost it).
   */
  _tookLease(src, a, base, man, got, leaseBytes) {
    // (the certificate a lease answer carries is good: one refused before and given again is no longer refused)
    if (typeof a.install_cert === 'string') { this.ql.installCert = a.install_cert; if (this.ql._refusedCert === a.install_cert) this.ql._refusedCert = null; }
    if (typeof a.piece === 'string') {
      try { this.core.piece(unb64u(a.piece)); } catch (_) { /* nothing changes */ }
    }
    // the Core's clock is the lease's anchor now: its offset from the device clock is kept with the lease, for the
    // set-back clock rule of lease-store.js
    let anchorD = null;
    try { anchorD = this.core.tick().now - this._wall() / 1000; } catch (_) { anchorD = null; }
    const li = { exp: got.exp, refreshAfter: got.refreshAfter, iat: leaseIat(leaseBytes, got.exp), base, build: src.build, man, eph: this.core.eph(leaseBytes), anchorD,
      src: { build: src.build, version: src.version, modelId: src.modelId, keyId: src.keyId, pin: null } };
    // 4.1.0 (44.1): the lease kept as the Core accepted it, its bytes and record; the Core holds this build's lease now;
    // a good lease for the build (44.6 item 5)
    this._keep(li, leaseBytes);
    this._coreBuild = src.build;
    this._keptRefused.delete(src.build);
    this._goodLease(src.build);
    const win = src.window || null;
    if (win) {
      // (other builds' lease answers wait from the moment this lease is in the Core: the window's trial runs from here,
      // never from after the save that follows)
      // (a window's own trial only, which ends the run: `trial` is set by _trialWindow)
      if (win.trial && !win.cancel.on && !win.run) win.run = this._trialRunFor(src.build);
      // a new build's lease in a window (44.5): the build in use's lease stays the one the app's opens use (its row, its
      // refresh, the lease record's), and it is put back when the window ends; one that ended while this lease was
      // being accepted puts it back now (44.5 item 2)
      win.accepted = true;
      if (win.cancel.on) this._latePut = this._putBack({ background: true }).catch(() => {});
      this._leaseSaving = this._save();
      return li;
    }
    this.leaseInfo = li;
    if (this._unleasable === src.build) this._unleasable = null; // (leased again: it can be)
    this._setRow(0, 0);
    this._scheduleRefresh(src);
    this._leaseSaving = this._save();
    return li;
  }

  /** The plain fetch: no header of the SDK's (no x-qlab-site, no key, no token), for a public file (section 43). */
  _plainFetch(url, init) { const f = this.o.fetch || globalThis.fetch; return f.call(globalThis, url, init); }

  // the device's wall clock as the Core reads it (ms)
  _wall() { return this.o.coreClock && typeof this.o.coreClock.wall === 'function' ? this.o.coreClock.wall() : this.clock(); }

  // the lease the Core holds, when it is for this build and still valid: this page's, or one kept from an earlier page
  // load (lease-store.js), which is refreshed in the background from its refresh_after like any other (18.4.7)
  async _heldLease(src) {
    const li = this.leaseInfo;
    if (!li || li.build !== src.build) return null;
    if (this._coreBuild && this._coreBuild !== src.build) return null; // (4.1.0: the Core holds another build's)
    let valid = false;
    try { valid = this.core.tick().valid; } catch (_) { valid = false; }
    if (!valid) return null;
    if (!li.man) li.man = await this._manifest(li.src || src, li.base);
    if (!this._refreshTimer) this._scheduleRefresh(li.src || src);
    return li;
  }

  // the lease an open or a prefetch uses: the held one while valid; past its exp, a new one or its grace
  // (_expiredLease); else a new one
  async _leaseFor(src) {
    // 4.1.0 (44.5, 44.6 item 4): the Core holds another build's lease (a window that could not put it back, an earlier
    // page's): this build's kept lease goes back first while it is valid, with no request
    if (this._coreBuild && this._coreBuild !== src.build && this._keptValid(src.build)) { try { await this._acceptKept(src.build, { held: true }); } catch (_) { /* asked below */ } }
    const held = await this._heldLease(src);
    if (held) return held;
    const li = this.leaseInfo;
    let st = null;
    try { st = this.core.tick(); } catch (_) { st = null; }
    // (validity is the build's own: while the Core holds another build's lease, this build's lease is
    // expired when its own exp is past at the Core's clock, and the open goes the expired lease's way: one attempt, at
    // most 10 s, none when one ended less than 60 s ago)
    const own = !!li && li.build === src.build;
    const ownValid = own && st && (this._coreBuild && this._coreBuild !== src.build
      ? Number.isFinite(li.exp) && Number.isFinite(st.now) && Math.max(st.now, Number.isFinite(li.iat) ? li.iat : 0) < li.exp
      : st.valid);
    if (own && st && st.hasLease && !st.stopped && !ownValid) return this._expiredLease(src);
    // no lease held: an attempt that got no HTTP answer at all is needs_connection (ERRORS_40.md 24.4 rule 1), never the
    // raw fetch failure (a TypeError, which read as invalid_argument: the Node path offline with its stored
    // config and a device clock set back, so the lease store handed no state back); an answer keeps its code
    return this._lease(src).catch((e) => { throw noAnswer(e) ? leaseError(e, { held: false }) : e; });
  }

  // (4.1.0: the SDK error keeps the Core's own status and detail, coreStatus and coreDetail, for buildFailure: a lease or
  // memory failure the catalogue names engine_failed is never the build's own)
  _coreError(e, what) {
    const out = Controller.prototype._coreErrorOf.call(this, e, what); // (callable on any this, as the error report tests call it)
    if (e instanceof CoreError && out !== e && out && typeof out === 'object') { try { Object.assign(out, { coreStatus: e.status, coreDetail: e.detailName || null, coreDetailN: e.detail | 0 }); } catch (_) { /* frozen */ } }
    return out;
  }

  _coreErrorOf(e, what) {
    if (!(e instanceof CoreError)) return e;
    if (e.status === QLC.E_LEASE && e.detailName === 'site') {
      return Object.assign(new SdkError('server_rejected', `${what}: the lease names another site than the one this page is on`, { stage: 'lease', why: 'refused', error_code: 'site' }), { leaseCause: 'refused' });
    }
    // the error reports' stage and reason of each Core status (ERRORS_40.md 24.3); error_code is the Core's status
    const at = (stage, reason) => ({ stage, why: reason, error_code: String(e.status) });
    if (e.status === QLC.E_NEEDS_CONNECTION) return new SdkError('needs_connection', `${what}: the lease has expired`, at('lease', 'expired'));
    if (e.status === QLC.E_STOPPED) return new SdkError('invalid_key', `${what}: stopped`, at('lease', 'refused'));
    if (e.status === QLC.E_FILE || e.status === QLC.E_MANIFEST) return new SdkError('model_invalid', `${what} (${e.message})`, at('model_open', 'invalid'));
    if (e.status === QLC.E_STORAGE) {
      // 4.0.2: the store's failure the Core's guard kept (stores.js tags it): a full store is storage_full, and
      // error_code names the store's call (opfs_write, ...); without one, the Core's status as before
      const t = (e.cause && e.cause.qlReport) || null;
      const full = (t && t.reason === 'quota') || (!!e.cause && e.cause.name === 'QuotaExceededError');
      // 4.0.2: with none, the Core call and its detail, and the callback that answered a failure without an error
      // (the field's bare "-3" said neither)
      const named = `${e.where || 'qlc'}:${e.detail | 0}${e.hostOp ? `:${e.hostOp}` : ''}`.slice(0, 32);
      return new SdkError(full ? 'storage_full' : 'storage_failed', `${what} (${e.message})`,
        { stage: 'storage', why: full ? 'quota' : 'write', error_code: t && t.error_code ? t.error_code : named, ...(e.cause ? { cause: e.cause } : {}) });
    }
    if (e.status === QLC.E_KEYSTORE) return new SdkError('engine_failed', `${what}: the key store (${e.message})`, at('storage', 'read'));
    // a status the model open fails with, as errors_40.json core_open names it (24.3): busy, no memory, the engine or an
    // argument told apart in the report's reason and error_code (an engine_failed alone hid which)
    const co = CORE_OPEN[e.status];
    if (co) return new SdkError('engine_failed', `${what} (${e.message})`, { stage: 'model_open', why: co[0], error_code: co[1] });
    return new SdkError('engine_failed', `${what} (${e.message})`, at('model_open', /memory|alloc/i.test(String(e.message)) ? 'memory' : 'engine'));
  }

  /** 18.4.7.3 (4.0.2): the row of failed lease attempts and its next attempt, kept in the SDK's state (28.11 item 3: read
   * back at the next start by init) */
  _setRow(n, at) {
    this.leaseRow = { n, at };
    try { if (this.state) this.state.set('lease.row', n ? { n, at } : null); } catch (_) { /* this process only */ }
  }

  // the lease is refreshed in the background after refresh_after (18.4.7), with the backoff of 18.4.7.3 after failures;
  // a valid lease never waits
  _scheduleRefresh(src, minS = 0) {
    if (this._refreshTimer) this.timers.clearTimeout(this._refreshTimer);
    this._refreshTimer = null;
    const li = this.leaseInfo;
    if (!li || this._closed) return;
    // refresh_after is a time of the Core's clock (anchored at the lease's iat, the server's time, 18.4.7), so it is
    // compared with that clock and never with the device's (with the device's, a clock days ahead asked for a new
    // lease at once and again after every new lease, and one days behind waited days past the time)
    let now;
    try { now = this.core.tick().now; } catch (_) { now = this.clock() / 1000; }
    // after failures: the row's time (18.4.7.3: a fresh draw in [600, 1800] s, a Retry-After only as its floor), however
    // the attempt that failed was made (a refresh, a model open, an app's call with no lease), in this process or before
    // 40.4 (4.0.5): from min(refresh_after, iat + (exp - iat) / 2), so no lease is left to its last day by a late
    // refresh_after (refresh_after alone for a lease kept without its iat)
    const wait = Math.max(minS, !this.leaseRow.n ? Math.max(0, renewDue(li.iat, li.exp, li.refreshAfter) - now) : Math.max(0, (this.leaseRow.at - this.clock()) / 1000));
    this.lastRefreshWaitS = wait;
    const timer = this.timers.setTimeout(async () => {
      // (a timer that fired is no timer: the next open, a put-back or a floor hit arms another)
      if (this._refreshTimer === timer) this._refreshTimer = null;
      if (this._closed) return;
      // (no refresh of the build in use while a window holds the new build's lease: it comes after the window)
      if (this._win) { this._scheduleRefresh(src, 60); return; }
      try {
        await this._lease(src);
        // (a floor hit, 44.6 item 5, takes no new lease: the next refresh is armed here, never at once)
        if (!this._refreshTimer) this._scheduleRefresh(this.leaseInfo && this.leaseInfo.src ? this.leaseInfo.src : src, 60);
      } catch (e) {
        if (this.ql.modelRefusal) return;
        // (the next refresh is the lease in use's: a trial may have made another build current while this one ran)
        const next = this.leaseInfo && this.leaseInfo.src ? this.leaseInfo.src : src;
        // (an answer of a build no longer in use, turned away, is no failure: nothing reported, and the switch armed the
        // new build's refresh, which stays; re-armed for this build it put this build's lease back in the Core later)
        const moved = (next && src && next.build !== src.build) || (this._askedInUse.get(src && src.build) === true && (() => { const u = this._inUse(); return !!u && !!src && u.build !== src.build; })());
        if ((e && e.notInUse) || moved) { if (!this._refreshTimer) this._scheduleRefresh(next, 60); return; }
        // ERRORS_40.md 24.1 (lease, any but network), 40.1 item 4 (4.0.5): a renewal that brought no lease while the held
        // one goes on is a silent report, with its check and chain; until 4.0.5 it was reported nowhere
        if (!this._closed) { try { this.ql.reportFailure(e, { silent: true }); } catch (_) { /* never in the way */ } }
        // (never again at once: the row's time, or a fresh draw when no row was set)
        this._scheduleRefresh(next, this.leaseRow.n ? 1 : leaseBackoffS(Number.isFinite(e && e.retryAfter) ? e.retryAfter : null, this.o.random || Math.random));
      }
    }, Math.min(wait, 2 ** 31 / 1000 - 1) * 1000);
    this._refreshTimer = timer;
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  /**
   * 40.4 (4.0.5): when the platform says the network came back (the Worker's or the window's `online` event; Node gives
   * none), a renewal that is due is tried at once: after a draw of 0 to 3 s, at most once a minute, and only when 18.4.7.3's
   * row of failures has its try due. o.online: a test's own event target (null: none).
   */
  _watchOnline() {
    const t = this.o.online !== undefined ? this.o.online : typeof globalThis.addEventListener === 'function' ? globalThis : null;
    if (!t || typeof t.addEventListener !== 'function') return;
    this._onOnline = () => {
      const at = this.clock();
      if (this._closed || (this._onlineAt && at - this._onlineAt < 60_000)) return;
      this._onlineAt = at;
      const draw = this.o.random || Math.random;
      this.timers.setTimeout(() => this._renewNow(), Math.floor(draw() * 3000));
    };
    try { t.addEventListener('online', this._onOnline); this._onlineTarget = t; } catch (_) { /* no signal */ }
  }

  // the held lease renewed now when its renewal is due (40.4) and the row's try is due (18.4.7.3); never while an
  // attempt runs or a stop is in force
  _renewNow() {
    const li = this.leaseInfo;
    if (this._closed || !li || !li.src || this._attempts.size || this.ql.modelRefusal) return;
    if (this.leaseRow.n > 0 && this.clock() < this.leaseRow.at) return;
    let st = null;
    try { st = this.core.tick(); } catch (_) { return; }
    if (!st || !st.hasLease || st.stopped || (st.valid && st.now < renewDue(li.iat, li.exp, li.refreshAfter))) return;
    const src = li.src;
    this._lease(src).then(() => {}, (e) => {
      if (this.ql.modelRefusal || this._closed) return;
      // (as the refresh timer's: the lease in use's next refresh, and none for a build no longer in use)
      const next = this.leaseInfo && this.leaseInfo.src ? this.leaseInfo.src : src;
      const moved = (next && src && next.build !== src.build) || (this._askedInUse.get(src && src.build) === true && (() => { const u = this._inUse(); return !!u && !!src && u.build !== src.build; })());
      if ((e && e.notInUse) || moved) { if (!this._refreshTimer) this._scheduleRefresh(next, 60); return; }
      try { this.ql.reportFailure(e, { silent: true }); } catch (_) { /* never in the way */ }
      this._scheduleRefresh(next);
    });
  }

  // 40.6 (4.0.5): diagnose()'s protected.lastFailure, the cause of the last lease attempt of this process that brought
  // no lease, with its chain (camelCase)
  _noteLastFailure(e) {
    try {
      const c = classify(e);
      this._lastLeaseFailure = { stage: c.stage, reason: c.reason, httpStatus: Number.isInteger(c.http_status) ? c.http_status : null,
        errorCode: c.error_code !== undefined ? String(c.error_code) : null, hostRole: c.host_role || null,
        fallback: typeof c.fallback === 'boolean' ? c.fallback : null, chain: chainCamel(c.chain) };
    } catch (_) { /* never in the way */ }
  }

  // DIAGNOSIS_40 25 (the object web had not given yet) and 25.4 (4.0.5): the protected model's state, no key or path
  _protected(st) {
    let g = { inGrace: false, until: 0 };
    try { g = this.core.leaseGrace(); } catch (_) { /* none */ }
    const lease = !st.hasLease ? 'none' : st.stopped ? 'stopped' : st.valid ? 'valid' : g.inGrace ? 'grace' : 'expired';
    const held = lease !== 'none' && lease !== 'stopped';
    return { keyStore: 'webcrypto', lease, leaseExpires: lease !== 'none' ? st.exp : null, refreshAfter: held ? st.refreshAfter : null,
      graceUntil: lease === 'grace' && g.until > 0 ? g.until : null, core: this.core.version, lastFailure: this._lastLeaseFailure || null };
  }

  // the entries a model of `context` needs, by decoded path
  _needed(m, context, { recited }) {
    return m.files.filter((f) => {
      if (f.context !== '*' && f.context !== context) return false;
      if (f.role === 'calibration') return f.encoding !== 'gzip' || canInflate(); // (data: the model opens without it)
      if (f.role === 'recited') return recited;
      return ENGINE_ROLES.has(f.role);
    });
  }

  _recitedOn() {
    const flags = this.ql.flags || {};
    return this.ql.telemetry.enabled && flags.analytics !== false && flags.recited !== false;
  }

  // the entries of `context` not stored yet in the manifest's build: an encrypted entry's device form, a plain entry's
  // file
  async _missing(man, context) {
    const todo = [];
    const fs = this._fs(man.build);
    for (const f of this._needed(man.m, context, { recited: this._recitedOn() })) {
      const dec = storedPath(f);
      const form = f.encoding === 'qle1' ? QLC.FORM_DEVICE : QLC.FORM_PLAIN;
      if (await fs.has(form, dec)) continue;
      todo.push(f);
    }
    return todo;
  }

  /**
   * 4.0.1: a build's files FILE_LANES at a time on the models host the order chose, the largest first, so the small
   * files come while the weights do instead of before them. Each file is one request as before (SPEC 16.2, its
   * resumes and pauses its own; one stream per file: 16.3, ranges in parallel are not faster). After a failure no
   * other file is started; the ones in flight end, then the first failure is the call's.
   */
  async _lanes(files, one) {
    const queue = [...files].sort((a, b) => b.size - a.size);
    let failed = null;
    const lane = async () => {
      while (queue.length && !failed) {
        const f = queue.shift();
        try { await one(f); } catch (e) { if (!failed) failed = e; }
      }
    };
    await Promise.all(Array.from({ length: Math.min(FILE_LANES, queue.length) }, lane));
    if (failed) throw failed;
  }

  // the progress of files fetched side by side: the bytes of the files done and of each file in flight (never back)
  _progress(todo, done0, onProgress) {
    const total = todo.reduce((n, f) => n + f.size, 0);
    const inflight = new Map();
    let done = done0, last = 0;
    const tell = () => {
      if (!onProgress) return;
      let n = done;
      for (const v of inflight.values()) n += v;
      if (n < last) return;
      last = n;
      onProgress({ bytesDone: n, bytesTotal: total });
    };
    return {
      of: (f) => (onProgress ? (n) => { inflight.set(f.path, n); tell(); } : null),
      done: (f) => { inflight.delete(f.path); done += f.size; tell(); },
    };
  }

  // One entry downloaded and stored as it came: an encrypted entry's CDN form (ciphertext, installed later by the
  // Core), a plain entry as the file. The bytes stored, or an error. The stores' puts go one at a time (files fetched
  // side by side, _lanes: a store writes its index after each put)
  /**
   * CONTINUITY_40.md 38.5 item 7, 38.7 (4.0.5): one fetch per file in a process. A second caller of the same file (the
   * app's call while the start's resume fetches it, the early fetch beside the lease's own) joins the fetch in flight:
   * no second request for the same bytes, two sets of kept blocks never write one part record. The joiner's progress is
   * the fetch's; its cancel ends its own wait and nothing else (16.3).
   */
  _fetchEntry(base, f, o = {}) {
    // (4.1.0: per build too: each build stores its own copy, o.build)
    const key = `${o.build}|${f.path}|${String(f.sha256).toLowerCase()}`;
    const live = this._fetching || (this._fetching = new Map());
    let x = live.get(key);
    if (!x) {
      x = { listeners: new Set(), promise: null, dlx: o.dlx || null };
      if (o.onBytes) x.listeners.add(o.onBytes);
      const onBytes = (n) => { for (const l of x.listeners) { try { l(n); } catch (_) { /* the caller's own */ } } };
      x.promise = this._fetchEntryOnce(base, f, { ...o, onBytes });
      live.set(key, x);
      const done = () => { if (live.get(key) === x) live.delete(key); };
      x.promise.then(done, done);
      return x.promise;
    }
    if (o.onBytes) x.listeners.add(o.onBytes);
    // (the joiner's download learns where the file came from, for its outcome and its send, 34.9.7 and 34.9.2)
    const owner = x.dlx;
    const learn = (v) => { if (o.dlx && owner && o.dlx !== owner) { o.dlx.lastHost = owner.lastHost || o.dlx.lastHost; o.dlx.lastAsked = owner.lastAsked || o.dlx.lastAsked; } return v; };
    const cancel = o.cancel;
    if (!cancel) return x.promise.then(learn);
    // a joiner that may be cancelled: its own wait ends, the fetch goes on for the other caller
    return new Promise((resolve, reject) => {
      if (cancel.on) { reject(new SdkError('download_failed', 'the download was cancelled', { stage: 'download', why: 'cancelled' })); return; }
      const h = () => { x.listeners.delete(o.onBytes); reject(new SdkError('download_failed', 'the download was cancelled', { stage: 'download', why: 'cancelled' })); };
      cancel.hooks.add(h);
      x.promise.then((v) => { cancel.hooks.delete(h); resolve(learn(v)); }, (e) => { cancel.hooks.delete(h); reject(e); });
    });
  }

  async _fetchEntryOnce(base, f, { onBytes = null, cancel = null, dlx = null, build } = {}) {
    const fs = this._fs(build);
    // 4.0.2 (SPEC 16.7): the CDN form an early fetch stored before its lease failed to come (_preKeep), checked again
    // against the signed manifest, is used with no request (0 bytes downloaded); one that is not the signed bytes is
    // fetched again and replaced
    if (f.encoding === 'qle1') {
      const had = await fs.get(QLC.FORM_CDN, f.decoded.path).catch(() => null);
      if (had && had.length === f.size && (await sha256Hex(had)) === String(f.sha256).toLowerCase()) return 0;
    }
    const keep = this._keepOf(f, build);
    let bytes, got, good;
    for (let again = false; ; again = true) {
      try {
        bytes = await this._get(base + f.path.split('/').map(encodeURIComponent).join('/'), { onProgress: onBytes, size: f.size, keep, cancel, sha256: f.sha256, dlx });
      } catch (e) {
        // 34.9.7 item 2: the file did not come: cancelled, paused (no network), or failed on the last host asked, by the
        // class of its last request
        const h = e && e.lastHost;
        if (h) {
          if (dlx) dlx.lastAsked = h;
          const why = e.why === 'cancelled' ? 'cancelled' : e.cls === 'offline' ? 'paused' : 'failed';
          this._outcome(h, why, why === 'failed' ? e.cls || 'no_answer' : null);
        }
        throw e;
      }
      got = this._got.get(bytes) || null;
      // the container as the signed manifest names it (16.1): its size and SHA-256 (checked once: the split run checks it
      // where its decide reads it, 35.7). Kept blocks that made a file that is not the signed bytes are dropped, so the
      // next request downloads it whole
      good = bytes.length === f.size && (this._verified.has(bytes) || (await sha256Hex(bytes)) === String(f.sha256).toLowerCase());
      await this._dropBlocks(keep);
      // 4.1.0: blocks an earlier call kept made a file that is not the signed bytes (another build's blocks at the same
      // path): the whole file is asked again at once, in this call, once
      if (!good && !again && got && got.kept) { this._restarted(keep, 'hash'); continue; }
      break;
    }
    if (got && got.host && dlx) { dlx.lastAsked = got.host; if (good) dlx.lastHost = got.host; }
    if (!good) {
      // 34.9.1: bad_body once, on the host that brought its last byte; the file failed there (34.9.7)
      if (got && got.host) {
        try { const t = this.ql && this.ql.telemetry; if (t && typeof t.recordHost === 'function') t.recordHost(got.host, { cls: 'bad_body' }); } catch (_) { /* never in the way */ }
        this._outcome(got.host, 'failed', 'bad_body');
      }
      throw new SdkError('checksum_mismatch', `${f.path}: not the signed bytes`, { stage: 'download', why: 'hash' });
    }
    // 34.9.7: finished after a move: `moved` on the host of its last byte (finished on the first host is `files` alone)
    if (got && got.moved && got.host) this._outcome(got.host, 'moved');
    if (f.encoding === 'qle1') await this._serial(() => fs.put(QLC.FORM_CDN, f.decoded.path, bytes));
    else await this._putPlain(f, bytes, build);
    return bytes.length;
  }

  // the download's writes to the file store one at a time (files fetched side by side, _lanes): a store writes its
  // index after each put or drop, and two at once could leave one out of the index kept for the next page load
  _serial(op) {
    const p = (this._writes || Promise.resolve()).then(op, op);
    this._writes = p.catch(() => {});
    return p;
  }

  /**
   * The build's model folder, made from the signed config as every lease answer makes it (18.4.5: MODEL_BASE's path
   * /models, then the config's model, the build and its folder), on the first models host (a test build's stand-in),
   * or null when the config does not name them. Its requests go through the models order like every model request
   * (28.4, endpoints_40.json first_manifest). Used only by the early fetch below; the lease answer's base stays the one
   * that counts.
   */
  _predictedBase(src) {
    const rec = this.ql.config && this.ql.config.recommended;
    if (!rec || rec.revision !== src.build) return null;
    const model = String(rec.model || ''), folder = String(rec.folder || '').replace(/^\/+|\/+$/g, '');
    if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]*\/[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(model)) return null;
    if (!folder || folder.split('/').some((s) => !/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(s))) return null;
    const base = `${(this.ql.modelsUrl || MODELS_URL).replace(/\/+$/, '')}/${model}/${src.build}/${folder}/`;
    return this.ep.modelTarget(base) ? base : null;
  }

  /**
   * 4.0.1: a fresh install (no lease of this build held) fetches the signed manifest and the ciphertext while its
   * lease is asked and Turnstile runs, instead of after: the lease is needed to install, not to fetch. From the
   * build's model folder (_predictedBase), each file checked against the signed manifest and stored as it came (the
   * CDN form of an encrypted entry); nothing is installed here: the Core turns a CDN form into its device form only
   * once it holds the lease (18.2.1). The bytes are used only when the lease answer names this same base (_preJoin);
   * a lease that names another, that is refused or that stops the model drops everything this fetched (_preDrop).
   * From 4.0.2 (SPEC 16.7) a lease that is only unreachable (no answer, a stall, a 5xx, a 429, 503 lease_unavailable)
   * keeps what verified (_preKeep): ciphertext the page cannot open without a lease, used by the next call with no
   * request (4.0.1 dropped it, and the next call asked every file again). Returns null when nothing is fetched early.
   */
  _preStart(src, onProgress = null, context = null) {
    if (this.leaseInfo && this.leaseInfo.build === src.build) return null;
    const base = this._predictedBase(src);
    if (!base) return null;
    const pre = { base, build: src.build, entries: [], inflight: new Set(), bytes: 0, manStored: false, cancel: { on: false, hooks: new Set() },
      dl0: this.dl ? { ...this.dl } : { resumes: 0, keptBlocks: 0 }, arrived: false, kept: false };
    pre.done = (async () => {
      const had = this.state.get(`manifest:${src.build}`) !== null;
      const man = await this._manifest(src, base);
      pre.manStored = !had;
      const todo = await this._missing(man, this._contextFor(man.m, context));
      const progress = this._progress(todo, 0, onProgress);
      pre.kept = await this._anyKept(todo, src.build);
      // 4.0.5 (35.1): the download's context, which the lease's own fetch of the rest goes on with (_ensureFiles)
      pre.dlx = await this._download(todo);
      // 38.3: owed before its first request (the folder every lease names for the build; unconfirmed until one does)
      if (todo.length) pre.dlx.owedKey = this._owe(src, base, this._contextFor(man.m, context), man);
      await this._lanes(todo, async (f) => {
        if (pre.cancel.on) return;
        pre.inflight.add(f);
        try {
          // (the count after the await: `x += await` reads x before the lanes beside it add to it, and a slow file
          // put back what they had added; 4.0.1 under-counted prefetch()'s bytesDone that way)
          const n = await this._fetchEntry(base, f, { onBytes: arrived(pre, progress.of(f)), cancel: pre.cancel, dlx: pre.dlx, build: src.build });
          pre.bytes += n;
        } catch (e) {
          // a file that failed (after its resumes, SPEC 16): the call's error once the lease is in (_preJoin), as if
          // it had been asked after the lease; its kept blocks stay for the next call
          if (!pre.error) pre.error = e;
          throw e;
        } finally { pre.inflight.delete(f); }
        pre.entries.push(f);
        progress.done(f);
      });
    })();
    pre.done.catch(() => {});
    return pre;
  }

  // the early fetch for the lease's base, once it has ended: what it stored is used, and a file it could not get is
  // the call's error (one call asks a file at most six times, SPEC 16, early or not). Another base: nothing of it is
  // kept (null). A manifest it could not get is no error: the lease's own ask for it decided.
  async _preJoin(pre, base, { trial = false } = {}) {
    if (!pre) return null;
    // the same folder on any models host is the same files (28.4: the folder is the base's path; every file is held
    // to the signed manifest): a lease from a backup host's API naming its own model host keeps the early bytes
    const folder = (u) => { const t = this.ep.modelTarget(u); return t ? t.path : null; };
    if (folder(pre.base) === null || folder(pre.base) !== folder(base)) { await this._preDrop(pre); return null; }
    await pre.done.catch(() => {});
    this.state.set(`early:${pre.build}`, null); // (4.0.2) what an early fetch kept is this lease's now
    // 4.0.2: the early fetch's write failed as an install's would: the page load goes on in memory, and the call's
    // install asks for every file again there (4.1.0: never in a trial, _ensureFiles)
    if (pre.error && !trial && this._toMemory(pre.error)) return null;
    if (pre.error) throw this._noAnswer(pre.error, pre.arrived || pre.entries.length > 0 || pre.kept);
    return pre;
  }

  // the early fetch stopped and everything it stored dropped: its files (CDN forms, plain files), the blocks of the
  // file it was fetching, and the manifest when it was the one that stored it. 4.0.2: and what an early fetch of this
  // build kept before (_preKeep: every CDN form and kept block of its files, and its manifest)
  async _preDrop(pre) {
    if (!pre) return;
    pre.cancel.on = true;
    for (const h of [...pre.cancel.hooks]) { try { h(); } catch (_) { /* gone */ } }
    await pre.done.catch(() => {});
    const fs = this._fs(pre.build);
    for (const f of pre.entries) {
      await this._serial(() => fs.drop(f.encoding === 'qle1' ? QLC.FORM_CDN : QLC.FORM_PLAIN, storedPath(f))).catch(() => {});
    }
    for (const f of pre.inflight) await this._dropBlocks(this._keepOf(f, pre.build)).catch(() => {});
    pre.inflight.clear();
    const keptBefore = this.state.get(`early:${pre.build}`) === true;
    if (keptBefore) {
      const m = this._storedManifest(pre.build);
      for (const f of (m ? m.files : [])) {
        if (f.encoding === 'qle1') await this._serial(() => fs.drop(QLC.FORM_CDN, f.decoded.path)).catch(() => {});
        else await this._serial(() => fs.drop(QLC.FORM_PLAIN, plainPath(f))).catch(() => {});
        await this._dropBlocks(this._keepOf(f, pre.build)).catch(() => {});
      }
      this.state.set(`early:${pre.build}`, null);
    }
    if (pre.manStored || keptBefore) this.state.set(`manifest:${pre.build}`, null);
    pre.entries = [];
    await this.state.flush().catch(() => {});
  }

  // 4.0.2 (SPEC 16.7): the lease is only unreachable: the early fetch stops (a file in flight keeps its whole blocks)
  // and what it stored stays: the files that verified against the signed manifest (ciphertext the page cannot open
  // without a lease) and the manifest, marked as an early fetch's (early:<build>) so a refusal, a stop or a lease that
  // names another folder still drops all of it (_preDrop)
  async _preKeep(pre) {
    if (!pre) return;
    pre.cancel.on = true;
    for (const h of [...pre.cancel.hooks]) { try { h(); } catch (_) { /* gone */ } }
    await pre.done.catch(() => {});
    pre.inflight.clear();
    this.state.set(`early:${pre.build}`, true);
    await this.state.flush().catch(() => {});
  }

  // (4.1.0: never in a trial, `trial`: the build on the device is in the store, and memory would leave the page without
  // it, the new build taken in memory alone and every later load doing the same; a storage failure fails the trial,
  // "not now", and the old build opens from the store)
  async _ensureFiles(base, man, context, onProgress, pre = null, { trial = false, soft = false } = {}) {
    try { return await this._ensureFilesIn(base, man, context, onProgress, pre, { soft }); } catch (e) {
      if (trial || !this._toMemory(e)) throw e;
      // 4.0.2: the page load goes on in memory; what OPFS held (an early fetch's files) is not there: asked again
      return this._ensureFilesIn(base, man, context, onProgress, null);
    }
  }

  /**
   * 4.0.2: an install's OPFS write failed for a reason other than another page holding the file (memoryFallbackOf):
   * the frame's file store is memory for the rest of the page load (the Core's view too), and that is said once,
   * silently, as a failed OPFS probe is (storage/unavailable, error_code the call, error_name its error). False when
   * the failure is not one, or the page load is in memory already.
   */
  _toMemory(e) {
    const why = memoryFallbackOf(e);
    if (!why || !this.o.files || this.o.files.kind !== 'opfs') return false;
    const old = this.o.files;
    // (the reference pack stays in the persistent store, read and written there; only
    // the model's files go to memory)
    if (!this._packFiles) this._packFiles = old;
    const mem = new MemoryFiles();
    mem.onFailure = old.onFailure || null;
    mem.unavailable = why;
    this.o.files = mem;
    if (this.files) this.files.f = mem;
    Promise.resolve().then(() => old.close()).catch(() => {});
    try { this.ql._silent('storage', 'unavailable', why); } catch (_) { /* never in the way */ }
    return true;
  }

  async _ensureFilesIn(base, man, context, onProgress, pre = null, { soft = false } = {}) {
    const todo = await this._missing(man, context);
    const stats = { bytesDownloaded: 0, installMs: 0, files: 0 };
    // what the early fetch stored (from this lease's base, already checked) is not asked again
    const ready = new Set(pre ? pre.entries.map((f) => f.path) : []);
    const progress = this._progress(todo, todo.filter((f) => ready.has(f.path)).reduce((n, f) => n + f.size, 0), onProgress);
    if (pre) stats.bytesDownloaded += pre.bytes;
    const dl0 = pre ? pre.dl0 : this.dl ? { ...this.dl } : { resumes: 0, keptBlocks: 0 };
    // 24.4 rule 1 (4.0.2): whether part of these files is on the device (blocks an earlier call kept, a file the early
    // fetch stored) or arrived in this call; a call that has none of it and gets no answer is needs_connection
    const build = await this._manBuild(man);
    const seen = { arrived: !!(pre && (pre.arrived || pre.entries.length)), kept: !!(pre && pre.kept) || await this._anyKept(todo.filter((f) => !ready.has(f.path)), build) };
    const left = todo.filter((f) => !ready.has(f.path));
    // 4.0.5 (35.1): one download's context: the early fetch's when there was one, else this call's own
    const dlx = (pre && pre.dlx) || (left.length ? await this._download(left) : null);
    // 38.3: owed from its first request until it ends ready; this lease's answer named the folder (confirmed, 38.6)
    if (dlx) dlx.owedKey = this._owe(sourceOf(man), base, context, man, { confirmed: true });
    // (4.1.0, `soft`: an optional file that cannot be had now is left out, the model opening without it)
    const without = new Set();
    try {
      await this._lanes(left, async (f) => {
        let n;
        try { n = await this._fetchEntry(base, f, { onBytes: arrived(seen, progress.of(f)), dlx, build }); } catch (e) {
          if (soft && f.need === 'optional' && !(e && (e.code === 'invalid_key' || e.code === 'sdk_too_old'))) { without.add(f.path); return; }
          throw e;
        }
        stats.bytesDownloaded += n;
        seen.arrived = true;
        progress.done(f);
      });
    } catch (e) {
      this._downloadEnd(dlx, false);
      // 38.8 (4.0.5): a failed download is counted in the day's `downloads` (4.0.2 recorded none)
      // (its why read by telemetryReason into the server's closed failure_reasons; a cancel is no failure)
      try { if (this.ql && typeof this.ql.downloadFailed === 'function' && !(e && e.why === 'cancelled')) this.ql.downloadFailed({ revision: man.m.version, build: this._buildOf(man), bytes: stats.bytesDownloaded, reason: (e && (e.code === 'checksum_mismatch' ? 'hash' : e.why)) || 'network' }); } catch (_) { /* never in the way */ }
      throw this._noAnswer(e, seen.arrived || seen.kept);
    }
    this._downloadEnd(dlx, true);
    // 38.8: `resumed` is a download that went on from kept bytes an earlier call or process left (not a resume inside
    // this call), once per download
    stats.resumedEarlier = !!seen.kept;
    // 38.8 continued.call: a download an app's call went on with from kept bytes, the start's resume not having taken it
    if (seen.kept && dlx) {
      if (!(this._resumedBuilds && this._resumedBuilds.has(build))) this._continuity(man.m.version, build, { continued: 'call', resumedKb: Math.floor((dlx.keptBytes || 0) / 1000) });
    }
    // CDN form to device form, the plaintext SHA-256 checked once (18.2.4); the CDN form is dropped after
    const t0 = this.clock();
    const later = await this._install(man, todo.filter((x) => x.encoding === 'qle1' && !without.has(x.path)), stats);
    stats.installMs = this.clock() - t0;
    stats.later = later.length;
    // 38.3: a download that ended ready (every file in place and installed) is owed no more; any other end keeps the
    // record for the next start (4.1.0: files left for later, "not now", are in place: owed as fetched)
    if (dlx && dlx.owedKey) {
      if (!later.length && !without.size) { this.state.set(dlx.owedKey, null); this.state.set(`early:${dlx.owedKey.split(':')[1]}`, null); } else {
        const r = this.state.get(dlx.owedKey);
        if (r) this.state.set(dlx.owedKey, { ...r, fetched: true });
      }
    }
    // the requests asked again inside the call and the blocks an earlier call kept (the day's delivery health)
    const dl = this.dl || dl0;
    stats.rangesResumed = (dl.resumes - dl0.resumes) + (dl.keptBlocks - dl0.keptBlocks);
    return stats;
  }

  /**
   * CDN form to device form for each of `files` of the manifest's build (18.2.4: the plaintext SHA-256 checked once), its
   * CDN form dropped after. 4.1.0:
   *   - the Core holds the lease of another build (an update leased it beside this one: QLC_E_LEASE, detail key_id or
   *     build): this build is leased again and the install asked again, once;
   *   - "not now": a Core that refuses an install beside the open model (QLC_E_BUSY, a file that model reads) is never
   *     the call's failure, nor a failed download. With no take running, the model is closed, the files installed and
   *     the model opened again and warmed (the Core's rule: close it, install, open again); while a take runs they
   *     stay in their CDN form, and the model's next open installs them.
   * Returns the files left for later.
   */
  async _install(man, files, stats) {
    const build = await this._manBuild(man);
    const later = [];
    let leased = false;
    const one = (f) => this._withFiles(build, () => this.core.install(man.bytes, f.decoded.path), [[QLC.FORM_DEVICE, f.decoded.path]]);
    for (const f of files) {
      for (;;) {
        try { await one(f); } catch (e) {
          if (e instanceof CoreError && e.status === QLC.E_BUSY) { later.push(f); break; }
          if (!leased && otherLease(e)) { leased = true; if (await this._reLease(sourceOf(man))) continue; }
          throw this._coreError(e, `install of ${f.decoded.path}`);
        }
        await this._serial(() => this._fs(build).drop(QLC.FORM_CDN, f.decoded.path));
        stats.files++;
        break;
      }
    }
    if (!later.length || this.take || !this.model || !this.core.model) return later;
    const md = this.model, { context, rate } = md;
    this.core.closeModel();
    try {
      for (const f of later) {
        try { await one(f); } catch (e) { throw this._coreError(e, `install of ${f.decoded.path}`); }
        await this._serial(() => this._fs(build).drop(QLC.FORM_CDN, f.decoded.path));
        stats.files++;
      }
    } finally {
      if (this.model === md && md.context) { await this._open(context, rate); this._warm(); }
    }
    return [];
  }

  _context(m, app) {
    if (app !== undefined && app !== null) {
      if (!m.contexts.includes(app)) throw new SdkError('invalid_argument', `unknown context ${JSON.stringify(app)}; this model has ${m.contexts.join(', ')}`);
      return app;
    }
    const c = this.ql.config && this.ql.config.inference && this.ql.config.inference.context;
    return typeof c === 'string' && m.contexts.includes(c) ? c : m.default_context;
  }

  /**
   * API_40.md 37.5 (4.0.5): the time from the app's first ask for a model in this process (model() or prefetch()) to a
   * model ready to take (open and warm; for prefetch(), every file in place), counted once per process: `first` in the
   * install's first launch, else `later`; an ask that failed or was cancelled is `not_ready`.
   */
  async _timedAsk(op) {
    const r = this._readyAsk ? null : (this._readyAsk = { t0: this._mono() });
    try {
      const out = await op();
      if (r) this._readyCount(this.ql && this.ql.firstLaunch ? 'first' : 'later', (this._mono() - r.t0) / 1000);
      return out;
    } catch (e) {
      if (r) this._readyCount('not_ready');
      throw e;
    }
  }
  _readyCount(kind, s = null) {
    try { const t = this.ql && this.ql.telemetry; if (t && typeof t.recordReady === 'function') t.recordReady(kind, s); } catch (_) { /* never in the way */ }
  }

  /** client.model(version): the model's public facts, the engine opened and warmed. */
  openModel(a = {}) { return this._appCall(() => this._timedAsk(() => this._openModel(a))).then((v) => { this._goodStart(); return v; }); }
  /**
   * An app call in progress (model(), start(), prefetch(), removeModels(), close()):
   * from its first step to its last, no update window starts, and one running ends at its next step (_appBusy). A call
   * ends a running window at its start (_endWindow), and this keeps one from starting while the call goes on: start()
   * sets the take only after it reopened the model and flushed its records.
   */
  async _appCall(fn, take = false) {
    if (take) this._takeStarting = (this._takeStarting || 0) + 1; else this._calling = (this._calling || 0) + 1;
    try { return await fn(); } finally { if (take) this._takeStarting -= 1; else this._calling -= 1; }
  }
  // what keeps a window from going on: 'take' (a take starting or running), 'app_open' (another app call), or null
  _appBusy() { return this.take || this._takeStarting ? 'take' : this._calling ? 'app_open' : null; }
  // a window's next step: ended when it was cancelled, or an app call is in progress (it is cancelled for that call)
  _winEnded(win) {
    if (!win) return false;
    if (win.app) return win.cancel.on;
    const busy = this._appBusy();
    if (!win.cancel.on && busy) { win.why = busy; cancelled(win.cancel); }
    return win.cancel.on;
  }

  /**
   * 4.1.0 (never brick: an update never bricks an install, and recitation goes on with the build on
   * the device while a new one downloads). With no version asked for, and another build on the device that this key
   * opened before (its current-build record, whole for its context; 4.1.2: never another key's, section 50), the build
   * the config names is taken only once it is on the device and its trial open passes (lease, install, open, one chunk
   * warmed: _openBuild):
   *   - not on the device yet, from a folder the config names: the build on the device opens now, and the new one
   *     downloads beside it with no lease and no Core call (_updateAhead); a later model() takes it;
   *   - on the device (or with no folder to fetch it from first): its trial open; a failure that is the build's own
   *     (buildFailure) is not taken: one report, the build on the device opens again, and no trial of that build is
   *     made until the config names another (update.bad, kept in the KV). Any other failure (the network, a lease)
   *     opens the build on the device this time, and the next model() tries again;
   *   - the build on the device that cannot open (its lease refused) is no reason to fail: the new one the usual way.
   * A model() that asks for a version, and an install with no other build, open the build named the usual way.
   */
  async _openModel(a = {}) {
    // (4.1.0: 4.0.x files that failed their tags as one candidate are tried as the next, from the start: _nextLegacy)
    for (let i = 0; ; i++) {
      try { return await this._openModelOnce(a); } catch (e) { if (!e || !e.legacyNext || i >= 32) throw e; }
    }
  }

  async _openModelOnce({ version = null } = {}) {
    if (version !== null && !MODEL_VERSION_RE.test(version)) throw new SdkError('invalid_argument', `version ${JSON.stringify(version)} is not a model version (x.y.z)`);
    const t0 = this.clock();
    this._refused();
    const src = await this._source(version);
    // 44.3: an app's open ends a window still in its lease or install (not now); the open then chooses the build
    await this._endWindow('app_open');
    const old = version === null ? await this._fallback(src) : null;
    if (!old) return this._openBuild(src, t0);
    // (the build in use opens in a context whose files it has; the new context's files are the new build's, installed
    // in its trial)
    let oldContext = null;
    try { oldContext = await this._contextOnDevice(old.build, this._storedManifest(old.build)); } catch (_) { oldContext = null; }
    this._updateRecords(src);
    // (44.3: nothing of the runtime points at the new build during its trial: the reports name the build in use)
    this.ql.modelRevision = old.version;
    this.ql.modelBuild = old.build;
    // the build on the device, and the new one when that cannot open (never fail while one of them opens)
    const openOld = async () => {
      try { return await this._openBuild(old, t0, { soft: true, context: oldContext }); } catch (e) {
        if (this.ql.modelRefusal || (e && e.legacyNext)) throw e;
        // (a failure of the build in use that is not its own, the network, a lease, memory, the
        // engine, is that build's error to the app; never an untried new build in its place. Only its own files or
        // manifest refused leave the new build, opened the usual way, its files kept whatever its lease answers)
        if (!buildFailure(e)) {
          // (44.5 item 1: the build in use cannot be leased, its lease
          // ended past any grace and its attempt refused (404 build_unknown once it is retired, a refusal that is no
          // stop) or failed: the window runs anyway with no model open, and the new build, downloaded and complete, is
          // leased and tried, and opened when its trial passes; never an untried new build. One that cannot run now
          // runs in the background with no model open, _runWindow)
          if (unleasable(e)) this._unleasable = old.build;
          // (a verified stop the rescue met is the app's error, invalid_key, never the build in use's)
          let r = null;
          try { r = await this._rescue(src, e, t0); } catch (x) { if (this.ql.modelRefusal || (x && x.attempt === 'stop')) throw x; r = null; }
          if (r) return r;
          if (this._unleasable === old.build) this._windowSoon();
          throw e;
        }
        try { return await this._openBuild(src, t0); } catch (e2) { throw this.ql.modelRefusal ? e2 : e; }
      }
    };
    // a build the failed-build record names is no new build (44.4); one held after a not-now waits out its hold (44.6)
    if (this._badBuild(src) || this._heldOff(src.build)) return openOld();
    // (not on the device: never leased beside the build in use; with no folder in the config to fetch it from beside,
    // it waits, as it does while its download waits out a failure)
    if (!(await this._downloaded(src))) {
      if (this._predictedBase(src) && this._mayTry(src.build, 'ahead')) this._updateAhead(src);
      return openOld();
    }
    // 44.3: at the app's open a trial makes no request: it runs only when the new build's lease is held, or kept and
    // valid at the Core's clock; otherwise the build in use opens, and the lease is asked in a window between takes
    if (!this._keptValid(src.build)) {
      const r = await openOld();
      this._windowSoon();
      return r;
    }
    const d = await this._trial(src);
    let switched = false;
    try { switched = d.expected === 'passed' && await this._switchTo(src, d.run); } finally { if (d.run) d.run.end(); }
    if (switched) return this._openBuild(src, t0);
    // (a trial that did not switch leaves a window to come between takes: the new
    // build's lease asked again when the switch found it ended (1.23.1) or the Core refused the kept one, in this page,
    // never only at the next model(); a hold or a failed record keeps it off, _runWindow)
    const r = await openOld();
    this._windowSoon();
    return r;
  }

  // ------------------------------------------------------------------ section 44 (UPDATE_41.md, SDK 4.1.0)

  /**
   * (The contract 1.23.3, 44.5 item 1) the build in use cannot be leased: its lease ended
   * past any grace and its attempt was refused (never a stop: 404 build_unknown after it is retired, a 403 that stops
   * nothing) or failed. The new build the config names, when it is downloaded and complete and nothing holds it off,
   * gets its lease (as a window's) and its trial with no model open, with nothing of the build in use to keep or put
   * back, and is opened when the trial passes and the switch is made. Null otherwise: the app gets the build in use's
   * error. Never an untried new build.
   */
  async _rescue(src, e, t0) {
    if (!unleasable(e) || this._closed || (this.ql && (this.ql.modelRefusal || this.ql.stopped))) return null;
    if (this._badBuild(src) || this._heldOff(src.build) || !(await this._downloaded(src))) return null;
    if (!this._keptValid(src.build)) {
      // (the new build's own row of failed attempts holds it off here as in a window: none while it waits;
      // a background window asks when the row allows)
      if (this._rowWaits(src.build)) return null;
      // (the app's own call asks it: `app`, so the call in progress never ends it)
      const win = { build: src.build, cancel: { on: false, hooks: new Set() }, accepted: false, why: null, app: true };
      // (the call waits at most 10 s for it, as an open waits for an expired lease's attempt; beyond that the app gets
      // the build in use's error, and the attempt goes on as a window's: its answer kept, not accepted, for the window
      // with no model open, or the next model(), to try)
      const p = this._lease({ ...src, window: win });
      const wait = Number.isFinite(this.o.attemptWaitMs) ? this.o.attemptWaitMs : ATTEMPT_WAIT_MS;
      let t = null;
      const r = await Promise.race([p.then(() => ({ ok: true }), (x) => ({ e: x })), new Promise((res) => { t = this.timers.setTimeout(() => res({ late: true }), wait); })]);
      this.timers.clearTimeout(t);
      if (r.late) { win.app = false; cancelled(win.cancel); p.catch(() => {}); return null; }
      // (a stop ends it with its own error; an attempt it joined that a window's end left kept, not accepted, is
      // the new build's lease all the same: its kept lease is valid, and the trial goes on)
      if (r.e && (this.ql.modelRefusal || r.e.attempt === 'stop')) throw r.e;
      if (!this._keptValid(src.build)) return null;
    }
    const d = await this._trial(src, { rescue: true });
    let switched = false;
    try { switched = d.expected === 'passed' && await this._switchTo(src, d.run); } finally { if (d.run) d.run.end(); }
    if (switched) return this._openBuild(src, t0);
    return null;
  }

  /**
   * 4.1.0: the download beside of the build the config names while another is on the device (`ahead`: its download
   * beside, the start's resume of it included) is made at most once per UPDATE_RETRY_MS after one that failed, or until
   * the config names another build (update.try, kept in the KV: { build, ahead }). A CDN that serves other bytes: one
   * download a day, never one per model() or page load. (The trial's own bounds are section 44's: the hold, the new
   * build's lease row and the lease floor, _heldOff, _updateRow, _floorLease.)
   */
  _mayTry(build, kind) {
    const r = this.state.get('update.try');
    return !(r && r.build === build && Number.isFinite(r[kind]) && this.clock() < r[kind]);
  }
  _tried(build, kind) {
    const r = this.state.get('update.try');
    const next = r && r.build === build ? { ...r } : { build };
    next[kind] = this.clock() + UPDATE_RETRY_MS;
    this.state.set('update.try', next);
    this.state.flush().catch(() => {});
  }

  // the build in use (44.1): this key's current-build record's (50.2 item 3), as a source, or null
  _inUse() {
    const cur = this._current();
    return cur && BUILD_HEX.test(String(cur.build)) ? this._storedSource(cur.build) : null;
  }

  // the records of a build the config no longer names go (44.4: a config that names another build clears the failed
  // record, the hold, the death count; 44.6: the new build's lease row)
  _updateRecords(src) {
    for (const k of ['update.bad', 'update.hold', 'update.deaths', 'update.row', 'update.fresh']) {
      const r = this.state.get(k);
      if (r && r.build !== src.build) this.state.set(k, null);
    }
  }

  // 44.6 item 2: the hold after a not-now that followed the new build's lease; one whose end is more than 6 hours
  // ahead of the clock (a clock moved back) ends now (28.11 item 3)
  _heldOff(build) {
    const h = this.state.get('update.hold');
    if (!h || h.build !== build || !Number.isFinite(h.until)) return false;
    const now = this.clock();
    if (h.until - now > HOLD_S * 1000) { this.state.set('update.hold', null); return false; }
    return now < h.until;
  }

  // 44.6 item 3: the new build's lease attempts that brought no lease, in a row of their own (never the build in use's),
  // kept across restarts: a fresh draw of 600 to 1,800 s, a Retry-After its floor. `ok`: a lease ends the row
  _updateRow(build, retryAfter, ok = false) {
    if (ok) { if ((this.state.get('update.row') || {}).build === build) this.state.set('update.row', null); return; }
    const r = this.state.get('update.row');
    const n = r && r.build === build ? r.n + 1 : 1;
    this.state.set('update.row', { build, n, at: this.clock() + 1000 * leaseBackoffS(retryAfter, this.o.random || Math.random) });
    this.state.flush().catch(() => {});
  }
  _rowWaits(build) {
    const r = this.state.get('update.row');
    if (!r || r.build !== build || !Number.isFinite(r.at)) return false;
    const now = this.clock();
    return now < r.at && r.at - now <= HOLD_MAX_S * 1000;
  }

  // ---- the kept leases (44.1, 44.5)

  // a lease the Core accepted, kept: its bytes and record (the build in use's, and a new build's after its trial's
  // lease); only those of the build in use, the config's build and this one stay
  _keep(li, bytes, late = null) {
    this._kept.set(li.build, { build: li.build, bytes: new Uint8Array(bytes), exp: li.exp, refreshAfter: li.refreshAfter, iat: li.iat, base: li.base, anchorD: li.anchorD,
      src: { build: li.src.build, version: li.src.version, modelId: li.src.modelId, keyId: li.src.keyId }, ...(late ? { late } : {}) });
    const cur = this.state && this._current();
    const rec = this.ql && this.ql.config && this.ql.config.recommended;
    const keep = new Set([li.build, cur && cur.build, rec && rec.revision, this.model && this.model.src.build].filter(Boolean));
    for (const b of [...this._kept.keys()]) if (!keep.has(b)) this._kept.delete(b);
  }
  // a window's lease answer that came after the window ended, kept as the build's lease without being accepted:
  // its record from the answer (the server's exp, refresh_after and iat), valid while max(now, iat) < exp
  _keepLate(src, a, base, bytes) {
    if (!Number.isFinite(a.exp) || !this.ep.baseOf(base)) return;
    const li = { exp: a.exp, refreshAfter: Number.isFinite(a.refresh_after) ? a.refresh_after : a.exp, iat: Number.isFinite(a.iat) ? a.iat : null, base, build: src.build, anchorD: null,
      src: { build: src.build, version: src.version, modelId: src.modelId, keyId: src.keyId } };
    // (what the answer hands over with its lease, kept with it for its first accept:
    // the signed time (before the accept, 44.8 item 1), the data piece and the install certificate (after it))
    const late = { time: typeof a.time === 'string' && a.time ? a.time : null, piece: typeof a.piece === 'string' ? a.piece : null, installCert: typeof a.install_cert === 'string' ? a.install_cert : null };
    this._keep(li, bytes, late);
    this._keptRefused.delete(src.build);
    this._save();
  }
  _keptRecords() {
    return [...this._kept.values()].map((k) => ({ ...k, bytes: b64u(k.bytes) }));
  }
  // a kept lease of `build` valid at the Core's clock (max(now, iat) < exp, as its accept checks it), not refused at a
  // put-back; else null
  _keptValid(build) {
    const k = this._kept.get(build);
    if (!k || this._keptRefused.has(build)) return null;
    let now = null;
    try { now = this.core.tick().now; } catch (_) { now = null; }
    if (!Number.isFinite(now)) return null;
    return Math.max(now, Number.isFinite(k.iat) ? k.iat : 0) < k.exp ? k : null;
  }
  /**
   * The kept lease of `build` accepted again (qlc_lease_accept, no network): no answer, so no time, no piece and no
   * attempt told to the Core, and no row changed (44.5 item 2). `held`: it is the lease the app's opens use from now
   * (the build in use's put back, the switch). A refusal marks it refused (the floor lifts, 44.6 item 5) and throws.
   */
  async _acceptKept(build, { held = false } = {}) {
    // (a kept lease of another build than a running trial's, the floor's in a background attempt, waits for its end)
    await this._afterTrial(build, held);
    let k = this._kept.get(build);
    const text = this.state.get(`manifest:${build}`);
    if (!k || !text) throw new SdkError('needs_connection', 'no lease kept for the build', { stage: 'lease', why: 'expired' });
    let got;
    // (a fresh answer for the build taken while this accept ran, an answer a trial held back that resumed with this
    // put-back, replaced the kept lease: the newest is accepted again, so the Core and leaseInfo never end on the older)
    let prevK = null, prevGot = null;
    for (let round = 0; ; round++) {
      // (the newer's accept waits for a trial of another build too, as the first did)
      if (round > 0) await this._afterTrial(build, held);
      // (a late answer's signed time goes to the Core before its first accept, as the answer's own would have)
      if (k.late && k.late.time) { try { this.lastLeaseTime = this.core.leaseTime(k.late.time); } catch (_) { /* refused: nothing changes */ } }
      try { got = await this.core.leaseAccept(k.bytes, utf8(text), build); } catch (e) {
        // (the refusal is this lease's: a fresher one kept meanwhile is neither marked nor dropped. The first refused:
        // the fresher is accepted next; the fresher refused after the first was taken: the first stands)
        const cur = this._kept.get(build);
        if (round === 0 && cur && cur !== k) { k = cur; continue; }
        if (prevK) { k = prevK; got = prevGot; break; }
        this._keptRefused.add(build);
        // (a kept lease the Core refuses (expired at its clock, another release after a Core update, a late answer it
        // never checked) is dropped for good, from the record too: kept, every page load tried it again until its exp
        // and the build was never leased again. One the Core could not judge now (busy, memory, storage, the key store) stays)
        if (e instanceof CoreError && !ACCEPT_NOT_JUDGED.has(e.status)) { this._kept.delete(build); this._leaseSaving = this._save(); }
        throw e;
      }
      const newer = this._kept.get(build);
      if (!newer || newer === k || round >= 1) break;
      prevK = k; prevGot = got; k = newer;
    }
    this._coreBuild = build;
    // (and its install certificate and data piece right after it, once: the kept record keeps no answer after that)
    if (k.late) {
      const late = k.late;
      delete k.late;
      if (late.installCert) this.ql.installCert = late.installCert;
      if (late.piece) { try { this.core.piece(unb64u(late.piece)); } catch (_) { /* nothing changes */ } }
    }
    if (held) {
      const was = this.leaseInfo && this.leaseInfo.build === build ? this.leaseInfo : null;
      this.leaseInfo = { exp: got.exp, refreshAfter: got.refreshAfter, iat: k.iat, base: k.base, build, man: was ? was.man : null, eph: this.core.eph(k.bytes), anchorD: k.anchorD,
        src: { ...k.src, pin: null }, ...(was && was.restored ? { restored: true } : {}) };
      // (its refresh armed now, from its own refresh_after; it was cleared and never armed again until an open)
      this._scheduleRefresh(this.leaseInfo.src);
    }
    this._leaseSaving = this._save();
    return got;
  }
  // whether the Core holds `build`'s kept lease now (the lease it holds ends when that kept lease ends)
  _coreHolds(build) {
    const k = this._kept.get(build);
    if (!k) return this._coreBuild === build;
    try { const st = this.core.tick(); return !!st.hasLease && st.exp === k.exp && this._coreBuild === build; } catch (_) { return false; }
  }
  // 44.5 item 1: the mark of a window that is about to hand another build's lease to the Core, persisted first: a page
  // that dies before the put-back finds it at its next start
  _windowMark(build) {
    this.state.set('update.window', { build, at: this.clock(), session: this._session });
    this._holdWindow();
    this.state.flush().catch(() => {});
  }
  // 44.6 item 5: a good lease for `build` (the Core accepted it): in memory, and on disk (a write that fails never
  // lifts it; a value read back never lowers the one in memory)
  _goodLease(build) {
    const now = this.clock();
    this._leaseGood.set(build, Math.max(now, this._leaseGood.get(build) || 0));
    const all = this.state.get('lease.good') || {};
    const out = {};
    for (const [b, at] of Object.entries(all)) if (BUILD_HEX.test(b) && Number.isFinite(at) && now - at < LEASE_FLOOR_S * 1000) out[b] = at;
    out[build] = now;
    this.state.set('lease.good', out);
  }
  // 44.6 item 5: within 30 minutes of a good lease for the build, the kept one valid: no request; the kept lease is put
  // back when the Core holds another. A promise of the lease, or null (a request may go)
  _floorLease(src) {
    if (!src || !src.build) return null;
    const good = this._leaseGood.get(src.build);
    const now = this.clock();
    if (!good || now < good || now - good >= LEASE_FLOOR_S * 1000 || !this._keptValid(src.build)) return null;
    return (async () => {
      const win = src.window || null;
      if (!this._coreHolds(src.build)) {
        if (win) this._windowMark(src.build);
        // (refused: the floor lifts; a build no longer in use, a trial's switch meanwhile: nothing asked for it)
        try { await this._acceptKept(src.build, { held: !win }); } catch (e) { if (e && e.notInUse) throw e; return this._leaseOnce(src); }
        if (win) win.accepted = true;
      }
      const k = this._kept.get(src.build);
      // (with its manifest, which an open reads, never null)
      if (!win && this.leaseInfo && this.leaseInfo.build === src.build) {
        if (!this.leaseInfo.man) this.leaseInfo.man = await this._manifest(this.leaseInfo.src || src, this.leaseInfo.base);
        return this.leaseInfo;
      }
      return { exp: k.exp, refreshAfter: k.refreshAfter, iat: k.iat, base: k.base, build: src.build, man: await this._manifest({ ...k.src, pin: null }, k.base), eph: this.core.eph(k.bytes), anchorD: k.anchorD, src: { ...k.src, pin: null } };
    })();
  }

  /**
   * 44.5 item 2: the build in use's kept lease put back (qlc_lease_accept of its bytes, its manifest and its build) on
   * every way out of a window that handed another build's lease to the Core, and at the next start after a death in
   * one; never after a stop (it would undo the stop in the Core), and not when the Core holds it still (44.5 item 4: an
   * accept is not neutral). Refused (expired at the Core's clock, or QLC_E_LEASE): a lease attempt for the build in use,
   * as an open past exp makes one (44.5 item 3); one that fails leaves the next open to lease it again (44.6 item 4).
   */
  async _putBack({ background = false } = {}) {
    const mark = this.state.get('update.window');
    const inUse = this._inUse();
    const done = () => this._clearWindow();
    if (this._stopping || (this.ql && this.ql.modelRefusal)) return done();
    if (!inUse || this._coreHolds(inUse.build)) return done();
    // (1.23.3, 44.5 item 1: nothing of a build in use that cannot be leased is put back, and no request is made for it)
    if (this._unleasable === inUse.build) return done();
    if (!mark && this._coreBuild === inUse.build) return done();
    try { await this._acceptKept(inUse.build, { held: true }); } catch (_) {
      try {
        const p = this._lease(inUse);
        p.catch(() => {});
        if (!background) {
          const wait = Number.isFinite(this.o.attemptWaitMs) ? this.o.attemptWaitMs : ATTEMPT_WAIT_MS;
          let t = null;
          await Promise.race([p.catch(() => {}), new Promise((r) => { t = this.timers.setTimeout(r, wait); })]);
          this.timers.clearTimeout(t);
        }
      } catch (_) { /* the next open leases it */ }
    }
    done();
  }

  /**
   * At each start, before any other work of the update (44.4 item 1, 44.5 item 2): a window that died after another
   * build's lease was accepted puts the build in use's lease back; a sentinel found set adds one to that build's death
   * count (persisted beside it) and is cleared. The second death fails the build (trial:<stage>:crash: the web cannot
   * tell a death for memory from another), the first is not now with the hold.
   */
  async _updateAtStart() {
    // (the lock first: a window another tab runs, its lock held, is that tab's; only
    // the tab that runs it, or a start after that tab died, puts back and clears its mark)
    const mark = this.state.get('update.window');
    const others = !!mark && typeof mark.session === 'string' && mark.session !== this._session && (await this._heldNames()).includes(`${WINDOW_LOCK}${mark.session}`);
    if (mark && !others) await this._putBack();
    const s = this.state.get('update.sentinel');
    if (!s || !BUILD_HEX.test(String(s.build))) return;
    // (a sentinel whose session still holds its trial's lock is a trial running in another tab: no death)
    if (typeof s.session === 'string' && (await this._heldNames()).includes(`${TRIAL_LOCK}${s.session}`)) return;
    // (a trial that gave up before its open left its sentinel: no death, the sentinel cleared)
    if (s.trial && !s.opened) { this.state.set('update.sentinel', null); await this._flushBounded(); return; }
    const d = this.state.get('update.deaths');
    const n = (d && d.build === s.build ? d.n : 0) + 1;
    this.state.set('update.deaths', { build: s.build, n });
    this.state.set('update.sentinel', null);
    await this.state.flush();
    const src = this._storedSource(s.build) || { build: s.build, version: s.version || '', modelId: s.modelId || '', keyId: '', pin: null };
    const stage = s.stage === 'warm' ? 'warm' : 'open';
    await this._trialEnd(src, stage, { platform: 'crash' }, { fresh: this.state.get('update.fresh') && this.state.get('update.fresh').build === s.build, afterLease: true, crashes: n });
  }

  // ---- the trial (44.3)

  // the free checks (44.6 item 1), before any lease: no take running; the new build's files complete and checked, or
  // installed; a network the SDK may use; room for what the install writes (its sizes in the manifest)
  async _freeChecks(src, man, win = null) {
    if (this.take || (win && this._appBusy() === 'take')) throw new TrialCondition('take_running');
    if (this._winEnded(win)) throw new SdkError('download_failed', 'the update window ended', { why: 'cancelled' });
    if (!(await this._downloaded(src))) throw new TrialCondition('files_incomplete');
    const on = this.o.online !== undefined ? (typeof this.o.online === 'function' ? this.o.online() : this.o.online) : globalThis.navigator ? globalThis.navigator.onLine : true;
    if (on === false) throw new TrialCondition('offline');
    const fs = this._fs(src.build);
    let need = 0;
    for (const f of this._trialFiles(man)) if (!(await fs.has(QLC.FORM_DEVICE, f.decoded.path).catch(() => false))) need += f.decoded.size || f.size || 0;
    if (need > 0) {
      let est = null;
      try {
        const S = globalThis.navigator && globalThis.navigator.storage;
        est = typeof this.o.storageEstimate === 'function' ? await this.o.storageEstimate() : S && typeof S.estimate === 'function' ? await S.estimate() : null;
      } catch (_) { est = null; }
      if (est && Number.isFinite(est.quota) && Number.isFinite(est.usage) && est.quota - est.usage < need) throw new TrialCondition('no_space');
    }
  }
  // the encrypted files of the new build's download profile for the context the app uses
  _trialFiles(man) {
    return this._needed(man.m, this._context(man.m, null), { recited: this._recitedOn() }).filter((f) => f.encoding === 'qle1' && f.decoded);
  }
  // 44.5 item 1: the build in use's lease kept, its bytes and record persisted, before the window's first request
  // a lease of `build` about to enter the Core waits for a trial of another build to end; one for the build in use
  // (`own`) that is no longer in use then (the trial made its build current) never enters it
  async _afterTrial(build, own) {
    if (!this._trialRun || this._trialRun.build === build) return;
    while (this._trialRun && this._trialRun.build !== build) await this._trialRun.done;
    const inUse = this._inUse();
    if (own && inUse && inUse.build !== build) throw notInUseError();
  }
  // a trial's run for `build`, from its free checks to its end: lease answers for other builds wait for end()
  _trialRunFor(build) {
    let end = null;
    const run = { build, done: new Promise((r) => { end = r; }) };
    run.end = () => { if (this._trialRun === run) this._trialRun = null; end(); };
    this._trialRun = run;
    return run;
  }

  async _keepInUse() {
    const inUse = this._inUse();
    // (1.23.3, 44.5 item 1: a build in use that cannot be leased has nothing to keep; the window never waits on its lease)
    if (inUse && this._unleasable === inUse.build) return;
    if (!inUse || !this._kept.get(inUse.build)) throw new TrialCondition('no_kept_lease');
    // (the record's save bounded as every other is (_persist): a save that never ends,
    // IndexedDB on iOS, never holds the window, nor a take that ends it)
    await this._persist();
  }

  // 44.3 item 4: each encrypted file installed (CDN form to device form) unless its device form is there; a take that
  // starts stops it between files (`win`). `flags.fresh`: the trial's device forms are fresh (made by this trial's own
  // install, from its first file on: 44.1), kept in update.fresh until the trial ends; `flags.installed` how many
  async _trialInstall(src, man, flags, win = null) {
    const fs = this._fs(src.build);
    // (44.1: freshness per file and per page load: update.fresh names the device forms
    // this load's trial made, across its windows; the open's forms are fresh only when it made every one of them, and
    // forms an earlier load made, mixed with this load's, are not fresh)
    const f0 = this.state.get('update.fresh');
    const made = new Set(f0 && f0.build === src.build && f0.session === this._session && Array.isArray(f0.files) ? f0.files : []);
    const files = this._trialFiles(man);
    for (const f of files) {
      if (await fs.has(QLC.FORM_DEVICE, f.decoded.path).catch(() => false)) continue;
      if (this._winEnded(win)) throw win.why === 'take' ? new TrialCondition('take_started') : Object.assign(new SdkError('download_failed', 'the update window ended', { why: 'cancelled' }));
      // (an install that fails is of a fresh install: the file this trial installs now)
      flags.fresh = true;
      this.state.set('update.fresh', { build: src.build, session: this._session, files: [...made] });
      await this._untilEnded(win, this._flushBounded()); //
      if (this._winEnded(win)) throw win.why === 'take' ? new TrialCondition('take_started') : Object.assign(new SdkError('download_failed', 'the update window ended', { why: 'cancelled' }));
      await this._withFiles(src.build, () => this.core.install(man.bytes, f.decoded.path), [[QLC.FORM_DEVICE, f.decoded.path]]);
      made.add(f.decoded.path);
      this.state.set('update.fresh', { build: src.build, session: this._session, files: [...made] });
      flags.installed = (flags.installed || 0) + 1;
      await this._serial(() => fs.drop(QLC.FORM_CDN, f.decoded.path));
    }
    flags.fresh = files.every((f) => made.has(f.decoded.path));
  }

  // 44.3 items 5 to 7: the sentinel, the open, one warm chunk of silence, the close
  async _trialOpenWarm(src, man, flags) {
    const context = this._context(man.m, null);
    // (the sentinel names this page load's session, which holds a Web Lock while its trial runs:
    // another tab's start, or a reload, never takes a trial that still runs for a death)
    // (44.3 item 5: the trial opens only once the sentinel is on the device, its own write waited for at most the save
    // bound; one the store cannot keep now is not now, after the lease: the hold, and the build in use's lease back.
    // The sentinel names its trial, and says once the open has started: a death is counted only for a trial that
    // opened, and a sentinel a trial left before its open is cleared at the next start)
    const trial = hex(globalThis.crypto.getRandomValues(new Uint8Array(6)));
    let opened = false;
    const sentinel = async (stage) => { this.state.set('update.sentinel', stage ? { build: src.build, version: src.version, stage, at: this.clock(), session: this._session, trial, ...(opened ? { opened: true } : {}) } : null); return this._landed('update.sentinel'); };
    flags.stage = 'open';
    this._holdTrial();
    if (!(await sentinel('open'))) throw new SdkError('storage_failed', 'the trial\'s sentinel could not be saved: the trial does not open', { stage: 'storage', why: 'write' });
    // (the open's mark is on the device before the Core's open starts: that open blocks the event loop the store needs,
    // and the open that kills the page for memory must count its death at the next start; one the store cannot keep is
    // not now, as the sentinel's own)
    const open = async () => {
      if (!opened) {
        opened = true;
        this.state.set('update.sentinel', { ...this.state.get('update.sentinel'), opened: true });
        if (!(await this._landed('update.sentinel'))) throw new SdkError('storage_failed', 'the trial\'s open could not be marked: the trial does not open', { stage: 'storage', why: 'write' });
      }
      return this._withFiles(src.build, () => this.core.openModel(man.bytes, { context, sampleRate: 16000, threads: this.o.threads || 0 }));
    };
    try { await open(); } catch (e) {
      // 44.6 item 4: the Core holds another build's lease: this build's leased again (its kept lease put back), once
      if (!otherLease(e) || flags.reLeased) throw e;
      flags.reLeased = true;
      if (!(await this._reLease(src, { held: false }))) throw e;
      await open();
    }
    flags.stage = 'warm';
    await sentinel('warm');
    // one chunk of that context's silence through one stream on the CPU engine, its heads read: no take, no session, no
    // recording, no search, nothing counted (44.3 item 6)
    let heads = 0;
    this.core.startStream(1, () => { heads++; });
    try { this.core.push(new Float32Array(Math.ceil((16000 * Math.max(20, this.core.chunkMs())) / 1000))); this.core.finish(); } finally { this.core.endStream(); }
    this.core.closeModel();
    await sentinel(null);
    return heads;
  }

  /**
   * The trial at the app's open (44.3), the new build's lease held or kept and valid: the free checks, the build in
   * use's lease kept, the new build's kept lease accepted again (no request), what is not installed installed, then
   * the open, one warm chunk and the close, with no model of the app open. Its outcome (_trialEnd); one that did not
   * pass after the Core accepted the new build's lease puts the build in use's back (44.5).
   */
  async _trial(src, { rescue = false } = {}) {
    if (this.model) this.closeModel();
    const man = await this._manifest(src, null);
    const f = this.state.get('update.fresh');
    // (forms another page load or process installed are not fresh, 44.1)
    const flags = { stage: 'lease', afterLease: false, reLeased: false, fresh: !!(f && f.build === src.build && f.session === this._session) };
    let err = null;
    const run = this._trialRunFor(src.build);
    try {
      await this._freeChecks(src, man);
      // (a rescue has no lease of the build in use to keep: the server refused it)
      if (!rescue) await this._keepInUse();
      if (!this._coreHolds(src.build)) { this._windowMark(src.build); await this._acceptKept(src.build); }
      flags.afterLease = true;
      flags.stage = 'install';
      await this._trialInstall(src, man, flags);
      await this._trialOpenWarm(src, man, flags);
    } catch (e) { err = e; } finally {
      try { if (this.core.model) this.core.closeModel(); } catch (_) { /* closed */ }
      if (this.state.get('update.sentinel')) { this.state.set('update.sentinel', null); await this._flushBounded(); }
      this._releaseTrial();
    }
    if (err && err.condition === 'take_running') flags.stage = 'wait';
    // (a QLC_E_LEASE another build's accept caused, the Core holding another build's lease now, charges no hold; the
    // build in use's lease is still put back)
    if (leaseLostTo(err, this._coreBuild, src.build)) flags.noHold = true;
    let d;
    // (a trial that passed keeps its run through the switch: an answer of the build in use waits until the switch is
    // made, and is then not taken; the caller ends it, _switchTo before any put-back)
    try { d = await this._trialEnd(src, flags.stage, err, flags); } finally { if (d && d.expected === 'passed') d.run = run; else run.end(); }
    if (d.expected !== 'passed' && flags.afterLease) await this._putBack();
    return d;
  }

  /**
   * One trial's end (44.4), decided by the contract's rules (update41.js): failed, the build recorded, reported once and
   * its files and kept lease removed; not now, the hold after the new build's lease (none after a take), device forms
   * that were not fresh and that the Core refused removed; passed, the death count and any hold cleared. A host or
   * security signal of the fetch still goes out. Returns the decision.
   */
  async _trialEnd(src, stage, e, { fresh = false, afterLease = false, crashes = 0, installed = 0, noHold = false } = {}) {
    const err = trialErrorOf(e);
    // (noHold: an end that draws no hold, an app call's or another build's QLC_E_LEASE; afterLease stays what it was)
    const d = trialOutcome(stage, err, { fresh, afterLease: afterLease && !noHold, crashes });
    if (d.signal && e && typeof e === 'object') { try { this.ql.reportFailure(e, { silent: true }); } catch (_) { /* never in the way */ } }
    if (d.expected === 'failed') await this._failBuild(src, stage, d.report_code);
    else if (d.expected === 'not_now') {
      if (d.hold_s) this.state.set('update.hold', { build: src.build, until: this.clock() + d.hold_s * 1000 });
      if (!fresh && err.kind === 'core' && (err.core_status === QLC.E_FILE || err.core_status === QLC.E_MANIFEST) && (stage === 'open' || stage === 'warm')) await this._dropDevice(src);
      this.state.set('update.fresh', null);
    } else {
      for (const k of ['update.deaths', 'update.hold', 'update.fresh', 'update.row']) this.state.set(k, null);
    }
    this.lastTrial = { build: src.build, stage, fresh: !!fresh, afterLease: !!afterLease, installed, error: err, ...d };
    await this._flushBounded(); //
    return d;
  }

  // a build's device forms removed (refused when not fresh: the next trial installs fresh ones from the CDN forms, or
  // downloads them)
  async _dropDevice(src) {
    if (await this._keepsFiles(src.build)) return;
    const m = this._storedManifest(src.build);
    const fs = this._fs(src.build);
    await this._serial(async () => {
      for (const f of (m ? m.files : [])) if (f.encoding === 'qle1' && f.decoded) fs.remove(QLC.FORM_DEVICE, f.decoded.path);
      await this.o.files.close();
    }).catch(() => {});
  }

  /**
   * 44.4, failed: the failed-build record (the model, the build, the stage, the code, the day), the issue update_failed
   * with code trial:<stage>:<code> sent once per build and install (the record says it was), and the build's files in
   * both forms, its records and its kept lease removed. It is neither downloaded nor tried until the config names
   * another build (_updateRecords).
   */
  async _failBuild(src, stage, code) {
    const had = this.state.get('update.bad');
    const rec = had && had.build === src.build ? had : { model: src.modelId, build: src.build, version: src.version, stage, code, day: utcDayOf(this.clock()), reported: false };
    if (!rec.reported) {
      try { if (this.ql && typeof this.ql.reportUpdateFailed === 'function') this.ql.reportUpdateFailed(code, src.version); } catch (_) { /* never in the way */ }
      rec.reported = true;
    }
    this.state.set('update.bad', rec);
    for (const k of ['update.deaths', 'update.hold', 'update.fresh', 'update.row']) this.state.set(k, null);
    this._kept.delete(src.build);
    if (!(await this._keepsFiles(src.build))) {
      let list = [];
      try { list = (await this.o.files.list()).filter((x) => buildOf(x.path) === src.build); } catch (_) { list = []; }
      await this._serial(async () => { for (const x of list) this.o.files.remove(x.form, x.path); await this.o.files.close(); }).catch(() => {});
      for (const k of [...this.state.m.keys()]) {
        if ((k.startsWith('owed:') || k.startsWith('early:')) && k.split(':')[1] === src.build) this.state.set(k, null);
        if (k.startsWith('part:') && buildOf(k.slice(5)) === src.build) this.state.set(k, null);
      }
      this.state.set(`manifest:${src.build}`, null);
    }
    await this._flushBounded(); //
    this._save();
  }

  /**
   * 44.2 item 3, the switch at the app's open after a passed trial: the current-build record written atomically (one
   * IndexedDB transaction, waited on) and confirmed (read back from the store, naming the new build); only then may the
   * old build be pruned. The new build's kept lease, which the Core holds from its trial, is the one in use from now
   * (44.5 item 6). A record that cannot be written or confirmed: not now, the build in use as it was (false).
   * (44.3 and 44.5 item 6: the switch happens only while the new build's lease is held by the Core and
   * valid, or its kept lease is valid at the Core's clock and the Core takes it again; else no switch, no record and no
   * lease attempt: the build in use opens, and the switch waits for an open that finds the lease usable.)
   */
  async _switchTo(src, run = null) {
    let held = false;
    try { held = !!this._kept.get(src.build) && this._coreHolds(src.build) && !!this.core.tick().valid; } catch (_) { held = false; }
    if (!held) {
      let taken = false;
      if (this._keptValid(src.build)) { try { await this._acceptKept(src.build); taken = true; } catch (_) { taken = false; } }
      if (!taken) { if (run) run.end(); await this._putBack(); return false; }
    }
    const rec = sourceRecord(src);
    // (section 50: this key's own record)
    const name = currentName(this.keyTag);
    const before = this.state.get(name);
    let ok = false;
    // (on the app's path the record's write and its read-back are waited for at most SWITCH_WAIT_MS: a store that never
    // answers is not now, and a record that lands later is rolled back, `before` set again after it)
    const waitMs = Number.isFinite(this.o.switchWaitMs) ? this.o.switchWaitMs : SWITCH_WAIT_MS;
    try {
      await this.state.flush();
      ok = (await this._within(this.state.writeIf(name, rec, () => true), waitMs)) === true;
      if (ok && this.state.backend && typeof this.state.backend.load === 'function') {
        const back = await this._within(this.state.backend.load(), waitMs);
        const got = back && typeof back.get === 'function' ? back.get(name) : null;
        ok = !!got && got.build === src.build;
      }
    } catch (_) { ok = false; }
    if (!ok) {
      this.state.set(name, before);
      // (not now after the new build's lease (44.4), so the hold of 44.6 item 2, kept in memory
      // even while the store refuses writes: the next model() opens the build in use and repeats no trial)
      this.state.set('update.hold', { build: src.build, until: this.clock() + HOLD_S * 1000 });
      if (this.lastTrial && this.lastTrial.build === src.build) this.lastTrial = { ...this.lastTrial, expected: 'not_now', hold_s: HOLD_S, switched: false };
      await this.state.flush().catch(() => {});
      if (run) run.end(); // (the build in use's lease is put back: its answers wait no longer)
      await this._putBack();
      return false;
    }
    // (the Core holds the new build's lease, checked above: from now it is the one in use)
    const k = this._kept.get(src.build);
    this.leaseInfo = { exp: k.exp, refreshAfter: k.refreshAfter, iat: k.iat, base: k.base, build: src.build, man: null, eph: this.core.eph(k.bytes), anchorD: k.anchorD, src: { ...k.src, pin: null } };
    this._scheduleRefresh(this.leaseInfo.src); // (the new lease in use refreshed from its own refresh_after)
    this.state.set('update.window', null);
    this._releaseWindow();
    this._unleasable = null;
    await this.state.flush().catch(() => {});
    await this._persist();
    return true;
  }

  /**
   * 44.6 item 4: an open (the app's or a trial's) that the Core refused for another build's lease (QLC_E_LEASE, detail
   * build, key_id or model): the folder's own build leased again, its kept lease put back while valid, else a lease
   * attempt; one asked of the server for this at most once per build per 30 minutes across opens (lease.relet, kept).
   */
  async _reLease(src, { held = true } = {}) {
    if (this._keptValid(src.build)) {
      try { await this._acceptKept(src.build, { held }); return true; } catch (_) { /* refused: asked below */ }
    }
    const all = this.state.get('lease.relet') || {};
    const at = all[src.build];
    const now = this.clock();
    if (Number.isFinite(at) && now >= at && now - at < RE_LEASE_S * 1000) return false;
    const out = {};
    for (const [b, t] of Object.entries(all)) if (BUILD_HEX.test(b) && Number.isFinite(t) && now - t < RE_LEASE_S * 1000) out[b] = t;
    out[src.build] = now;
    this.state.set('lease.relet', out);
    await this._flushBounded(); //
    await this._lease(src);
    return true;
  }

  // ---- the window between takes (44.3, 44.5)

  // a window soon, when one is due: the build in use open or not, no take running
  _windowSoon() {
    if (this._winTimer || this._closed) return;
    this._winDue = true;
    this._winTimer = setTimeout(() => { this._winTimer = null; this._window(); }, 0);
    if (this._winTimer && typeof this._winTimer.unref === 'function') this._winTimer.unref();
  }
  // the window's work, one at a time (`_winP` while it runs, its checks included)
  _window() {
    if (this._winP) return this._winP;
    const p = this._runWindow().catch(() => {}).finally(() => { if (this._winP === p) { this._winP = null; this._winHold = null; } });
    this._winP = p;
    // (what a take or an app call waits for when it ends the window: the window until it starts its trial,
    // then only its Core work and its put-back, never the records it writes after them)
    this._winHold = p;
    return p;
  }

  /**
   * The window's work for the build the config names, when it is a new build on the device with its trial still to do
   * and nothing holds it off (the failed record, the hold, its lease row): its lease, and the install of what is not
   * installed, beside the build in use (44.3: the Core installs a file of another build beside an open model), then
   * the build in use's lease back (44.5). The open, the warm chunk and the close wait for the app's next open, which
   * finds the new build's lease kept (44.3). Resolves when it ended; `this._winP` while it runs.
   */
  async _runWindow() {
    // (only once the app has opened a model in this page or process: the lease of a window is never the first request
    // of a page that asked for nothing, 38.5 item 2)
    // (1.23.3, 44.5 item 1: and with no model open when the build in use cannot be leased, _unleasable)
    const noModel = !this.model && !!this._unleasable && (this._inUse() || {}).build === this._unleasable;
    if (this._win || this._closed || this._appBusy() || (!this.model && !noModel) || (this.ql && (this.ql.modelRefusal || this.ql.stopped))) return;
    const gen = this._winGen || 0;
    const rec = this.ql && this.ql.config && this.ql.config.recommended;
    const inUse = this._inUse();
    if (!rec || !inUse || rec.revision === inUse.build) { this._winDue = false; return; }
    const src = this._storedSource(rec.revision);
    if (!src) return;
    this._updateRecords(src);
    if (this._badBuild(src) || this._heldOff(src.build) || (this._rowWaits(src.build) && !this._keptValid(src.build))) return;
    if (!(await this._downloaded(src))) return;
    const man = await this._manifest(src, null).catch(() => null);
    if (!man) return;
    const fs = this._fs(src.build);
    let installed = true;
    for (const f of this._trialFiles(man)) if (!(await fs.has(QLC.FORM_DEVICE, f.decoded.path).catch(() => false))) { installed = false; break; }
    if (installed && this._keptValid(src.build)) { this._winDue = false; return; } // (the trial's open waits for the app's open)
    // (a take, the app's open or the close came during the checks, or an app call is in progress: no window now)
    if (this._win || this._appBusy() || this._closed || gen !== (this._winGen || 0)) return;
    await this._trialWindow(src, man);
  }

  async _trialWindow(src, man) {
    const win = this._win = { build: src.build, cancel: { on: false, hooks: new Set() }, accepted: false, why: null, trial: true };
    let freed = null;
    this._winHold = new Promise((r) => { freed = r; });
    // (the window's end is known from its first moment: a take, the app's open or the close
    // that ends it while it checks never waits for a lease request it starts after)
    const endedError = () => new SdkError('download_failed', 'the update window ended', { why: 'cancelled' });
    const ended = new Promise((_, reject) => { win.cancel.hooks.add(() => reject(endedError())); });
    ended.catch(() => {});
    const alive = () => { if (this._winEnded(win)) throw endedError(); };
    const f = this.state.get('update.fresh');
    // (the free checks end a trial at the lease, before it; a take running, waiting: 44.4's table)
    const flags = { stage: 'lease', afterLease: false, fresh: !!(f && f.build === src.build && f.session === this._session) };
    let err = null, done = false, lost = false, noHold = false;
    // (the window's trial run, which other builds' lease answers wait for, starts once the new build's
    // lease is in the Core: a window that is itself waiting on a lease holds no other build's answer)
    let run = null;
    try {
      await this._freeChecks(src, man, win);
      alive();
      await Promise.race([this._keepInUse(), ended]); // (a take that ends the window never waits for this save)
      alive();
      // the new build's lease: its kept lease accepted again (no request) while valid, else a lease attempt within the
      // bounds of 44.6; a take, the app's open or the close ends the wait for it at once
      const viaKept = async () => {
        this._windowMark(src.build);
        await this._acceptKept(src.build);
        if (!win.run) win.run = this._trialRunFor(src.build); // (held back from the accept on)
        win.accepted = true;
        return this._kept.get(src.build);
      };
      let li;
      if (this._keptValid(src.build)) li = await viaKept();
      else {
        try { li = await Promise.race([this._lease({ ...src, window: win }), ended]); } catch (e) {
          // (an attempt an earlier window started, joined here, whose answer came after that window ended: kept,
          // not accepted, and taken now with no request)
          if (win.cancel.on || !e || e.why !== 'cancelled' || !this._keptValid(src.build)) throw e;
          li = await viaKept();
        }
      }
      flags.afterLease = win.accepted;
      run = win.run || this._trialRunFor(src.build);
      if (win.cancel.on) throw new SdkError('download_failed', 'the update window ended', { why: 'cancelled' });
      // 44.3 item 3: the answer names the folder the files came from (38.6); another folder: not now, until they are
      const owed = [...this.state.m.keys()].filter((k) => k.startsWith(`owed:${src.build}:`)).map((k) => this.state.get(k)).find((r) => r && r.folder);
      const t = li && li.base ? this.ep.modelTarget(li.base) : null;
      if (owed && t && t.path !== owed.folder) throw new SdkError('needs_connection', 'the lease names another folder for the files', { stage: 'download', why: 'network' });
      flags.stage = 'install';
      await this._trialInstall(src, man, flags, win);
      done = true;
    } catch (e) {
      err = e;
      // (whose accept caused a QLC_E_LEASE is decided now, before the put-back hands the build in use's
      // lease back to the Core)
      lost = leaseLostTo(e, this._coreBuild, src.build);
      if (win.cancel.on && win.why === 'take') err = new TrialCondition(flags.stage === 'install' ? 'take_started' : 'take_running');
      // (44.7 item 0, contract 1.23.5: a window the app's own call ended, its open, a warm or a context change, draws no
      // hold, as one a take ended; the close under it, and the SDK's own cancellation, keep theirs)
      else if (win.cancel.on && win.why === 'app_open') noHold = true;
      if (err && err.condition === 'take_running') flags.stage = 'wait';
    } finally {
      // (the trial's run ends before the put-back: an answer of the build in use it asks for is taken at once)
      if (run) run.end();
      if (win.run) win.run.end();
      // (the put-back is local; one the Core refuses asks the server in the background, never in the way of a take)
      if (win.accepted) await this._putBack({ background: true });
      if (this._win === win) this._win = null;
      freed(); // (the Core is the build in use's again: a take waits no longer)
    }
    if (done) { this._winDue = false; return null; }
    // (a take that met the window: the window comes again once it ends, 44.7)
    if (err && (err.condition === 'take_running' || err.condition === 'take_started')) this._winDue = true;
    if (lost || noHold) flags.noHold = true;
    return this._trialEnd(src, flags.stage, err, flags);
  }

  // a window running ends now (`why`: 'take', 'app_open', 'close'): what it does stops between steps, the build in
  // use's lease back before this resolves (44.5 item 2, 44.7 item 2)
  async _endWindow(why) {
    this._winGen = (this._winGen || 0) + 1;
    const w = this._win;
    if (w) {
      // (the first cause wins: a close after the app's open never turns a window's end that draws no hold into one)
      if (!w.cancel.on) w.why = why === 'take_started' ? 'take' : why;
      cancelled(w.cancel);
    }
    // (a take or an app call waits for the window's Core work and put-back; the close for all of it)
    const hold = why === 'close' ? this._winP : (this._winHold || this._winP);
    if (hold) await hold.catch(() => {});
    // (a put-back a late accept started is local: done before the take, the open or the close goes on)
    if (this._latePut) await this._latePut;
  }

  // (44.9 item 5) whether a build's files must stay: the open model's, the build in use's, or one any page of the site
  // has open (its Web Lock); 4.1.2 (50.2 item 4): the build in use of any key of this store (all of them when the store
  // cannot be read)
  async _keepsFiles(build) {
    if (this.model && this.model.src.build === build) return true;
    const cur = this._current();
    if (cur && cur.build === build) return true;
    const named = await this._namedBuilds();
    if (!named || named.includes(build)) return true;
    return (await this._buildsInUse()).includes(build);
  }

  // this key's build on the device (its current-build record: the last one it opened) other than `src`, with every file
  // its context needs installed and its manifest stored: { build, version, modelId, keyId, pin }, or null. 4.1.2 (50.2
  // item 3): only this key's own record is read (inUseOf); with none of its own the open is a first install of the build
  // its config names, never another key's build in use
  async _fallback(src) {
    try {
      const records = currentRecords(this.state.m).records.filter((r) => BUILD_HEX.test(r.build));
      const u = inUseOf(this.keyTag, records, null, src.build);
      if (u.open !== 'in_use_update') return null;
      const old = this._storedSource(u.inUse), m = this._storedManifest(u.inUse);
      if (!old || (this._badBuild(old) && !(this.model && this.model.src.build === old.build))) return null;
      // (4.1.0: required files only: an optional one it never installed, a recited index the flags now want, does not
      // stop it opening, _openBuild's `soft`; in any context it has, so a config that names
      // another context with the new build still tries the new build, and the build in use opens meanwhile)
      return (await this._contextOnDevice(u.inUse, m)) ? old : null;
    } catch (_) { return null; }
  }

  // the context a build opens in with the files on the device: the config's when its required files are there,
  // else another of the build's own that has them (its default first); null when none has
  async _contextOnDevice(build, m) {
    const order = [this._context(m, null), m.default_context, ...m.contexts].filter((c, i, a) => m.contexts.includes(c) && a.indexOf(c) === i);
    for (const c of order) if (!(await this._missing({ m, build }, c)).some((f) => f.need !== 'optional')) return c;
    return null;
  }
  // a context asked for one open (the build in use's) when the build has it, else the config's
  _contextFor(m, want) { return want && m.contexts.includes(want) ? want : this._context(m, null); }

  // whether every file `src` needs for its context is on the device: installed, or (an encrypted one) in its CDN form
  async _downloaded(src) {
    try {
      const m = this._storedManifest(src.build);
      if (!m) return false;
      const fs = this._fs(src.build);
      for (const f of await this._missing({ m, build: src.build }, this._context(m, null))) {
        if (!(f.encoding === 'qle1' && await fs.has(QLC.FORM_CDN, f.decoded.path).catch(() => false))) return false;
      }
      return true;
    } catch (_) { return false; }
  }

  _badBuild(src) { const b = this.state.get('update.bad'); return !!b && !!src && b.build === src.build; }

  /**
   * 4.1.0: the files of `src` (the build the config names) fetched beside the model in use, into its CDN form in its
   * own names, with no lease and no Core call: an owed download (38.3, from the folder every lease names for the build,
   * unconfirmed until one does), so the next start goes on with it (38.5) and a lease that names another folder drops
   * it (38.6). `onProgress` as prefetch()'s; `cancel` ends it. Returns { bytes }. Counted as a download (38.8).
   */
  async _fetchBeside(src, onProgress = null, cancel = null, by = 'app') {
    const base = this._predictedBase(src);
    if (!base) throw new SdkError('needs_connection', 'the config names no folder for the build', { stage: 'config', why: 'network', needs: 'model' });
    const man = await this._manifest(src, base);
    const context = this._context(man.m, null);
    const fs = this._fs(src.build);
    const todo = [];
    for (const f of await this._missing(man, context)) if (!(f.encoding === 'qle1' && await fs.has(QLC.FORM_CDN, f.decoded.path).catch(() => false))) todo.push(f);
    const progress = this._progress(todo, 0, onProgress);
    if (!todo.length) return { bytes: 0 };
    const seen = { arrived: false, kept: await this._anyKept(todo, src.build) };
    const dlx = await this._download(todo);
    const key = this._owe(src, base, context, man, { kind: 'update', by });
    if (key && !(this.state.get(key) || {}).confirmed) this.state.set(`early:${src.build}`, true);
    let bytes = 0;
    try {
      await this._lanes(todo, async (f) => {
        if (cancel && cancel.on) return;
        const n = await this._fetchEntry(base, f, { onBytes: arrived(seen, progress.of(f)), dlx, build: src.build, cancel });
        bytes += n;
        progress.done(f);
      });
    } catch (e) {
      const off = e && e.why === 'cancelled';
      if (!off) this._downloadEnd(dlx, false);
      try { if (!off && this.ql && typeof this.ql.downloadFailed === 'function') this.ql.downloadFailed({ revision: man.m.version, build: src.build, bytes, reason: (e && (e.code === 'checksum_mismatch' ? 'hash' : e.why)) || 'network' }); } catch (_) { /* never in the way */ }
      throw this._noAnswer(e, seen.arrived || seen.kept);
    }
    if (cancel && cancel.on) return { bytes };
    this._downloadEnd(dlx, true);
    const r = key && this.state.get(key);
    if (r) this.state.set(key, { ...r, fetched: true });
    try { if (bytes > 0) this.ql.telemetry.download({ revision: man.m.version, build: src.build, profile: 'web-cpu', bytes, success: true, resumed: !!seen.kept }); } catch (_) { /* never in the way */ }
    await this.state.flush().catch(() => {});
    return { bytes };
  }

  // the build the config names, downloading beside the model in use (_fetchBeside), in the background: one at a time,
  // stopped with the resume (_stopResume); its failure is reported as a download's and waits out _mayTry. (4.1.0: one
  // for another build that still runs is cancelled and waited for first, so nothing of it writes after; _stopResume
  // waits for the latest, which waits for it.) Section 44: a fetch that fails is not now (44.4), and the host and
  // security signals still go out (a file whose SHA-256 is not the manifest's, a manifest that does not verify: the
  // silent report of stage verify or manifest, 24.9); once on the device, its trial's window comes (_windowSoon)
  _updateAhead(src) {
    const prev = this._ahead;
    if (prev && !prev.done && prev.build === src.build) return prev.p;
    if (this._closed || !this._predictedBase(src)) return null;
    const ahead = { build: src.build, cancel: { on: false, hooks: new Set() }, done: false, p: null };
    this._ahead = ahead;
    const before = prev && !prev.done ? (cancelled(prev.cancel), prev.p.catch(() => {})) : Promise.resolve();
    ahead.p = before.then(() => (ahead.cancel.on ? null : this._fetchBeside(src, null, ahead.cancel, 'sdk')))
      .then((r) => { if (r && !ahead.cancel.on) this._windowSoon(); return r; })
      .catch((e) => {
        if (ahead.cancel.on || (e && e.why === 'cancelled')) return null;
        this._tried(src.build, 'ahead');
        this._trialEnd(src, 'fetch', e, {}).catch(() => {});
        return null;
      })
      .finally(() => { ahead.done = true; });
    return ahead.p;
  }

  // one build opened as model() opens it: the held model closed, the lease, the files, the open and one chunk warmed.
  // `trial` (4.1.0): the new build's trial open (_openModel): no repair download inside it (_open), never the memory
  // store (_ensureFiles)
  // `soft`: the build on the device opened as the fallback: an optional file it cannot get now is done without
  async _openBuild(src, t0, { trial = false, soft = false, context: want = null } = {}) {
    if (this.model) this.closeModel();
    this.ql.modelRevision = src.version;
    this.ql.modelBuild = src.build;
    // (4.0.x files with no manifest to name their build: the first build opened is their candidate, its tags decide)
    if (this._legacyPending && !this._legacy) {
      this._legacyPending = false;
      this._legacy = src.build;
      this.state.set('files.legacy', { build: src.build, next: [] });
    }
    const { li, pre } = await this._leaseWithFiles(src, null, { trial, context: want });
    const man = li.man, base = li.base;
    const context = this._contextFor(man.m, want);
    const stats = await this._ensureFiles(base, man, context, null, pre, { trial, soft });
    const recited = this._recitedOn() && man.m.files.some((f) => f.role === 'recited');
    this.recitedReady = false;
    if (recited) {
      try { await this._withFiles(src.build, () => this.core.recitedIndex(man.bytes)); this.recitedReady = true; } catch (_) { this.recitedReady = false; }
    }
    this.model = { src, man, base, context: null, rate: 0, pin: src.pin || null, trial, soft };
    try {
      await this._open(context, 16000);
      this._warm();
      this.model.trial = false;
    } catch (e) {
      // (4.1.0: a build that does not open is never left as the open model: the caller may open the one it had)
      try { this.closeModel(); } catch (_) { /* closed */ }
      throw e;
    }
    // an open in the lease's grace: said once per open (ERRORS_40 24.1, silent: the page gets no error)
    const graceUntil = li.grace ? li.grace.until : null;
    if (li.grace) { this._reportGrace(li); li.grace = null; }
    const cal = this.core.calibration();
    const calEntry = man.m.files.find((f) => f.role === 'calibration');
    const loadMs = this.clock() - t0;
    this.ql.modelOpened({ revision: man.m.version, build: src.build, context, backend: 'cpu' }, { loadMs, delivery: { bytesDownloaded: stats.bytesDownloaded, rangesResumed: stats.resumedEarlier ? 1 : 0 } });
    // 4.1.0: the build opened is the one the next open falls back to, and what no build in use names goes (4.1.2: this
    // key's record, 50.2 item 3)
    this._setCurrent(sourceRecord(src));
    if (this._badBuild(src)) this.state.set('update.bad', null);
    if ((this.state.get('update.try') || {}).build === src.build) this.state.set('update.try', null);
    await this._recover();
    await this.state.flush();
    this._holdBuild(src.build);
    await this._sweep().catch(() => {});
    await this._persist(); // the open moved the piece rule on (a pending piece in force): the Core's state, kept
    // the vocabulary from the Core (R4), else the known V4 one by the manifest's tokens_sha256
    const tokens = this.core.tokenNames() || KNOWN_VOCABULARIES[String(man.m.tokens_sha256).toLowerCase()] || null;
    const clips = await this._clipList(man);
    return {
      id: man.m.model_id, version: man.m.version, build: src.build, contexts: [...man.m.contexts], defaultContext: context,
      chunkMs: Object.fromEntries(man.m.contexts.map((c) => [c, contextChunk(c)])), tokens, tokensSha256: man.m.tokens_sha256,
      calibration: cal ? { text: fromUtf8(cal), sha256: calEntry ? plainSha(calEntry) : await sha256Hex(cal) } : null,
      clips, pin: src.pin || null, loadMs, installMs: stats.installMs, bytesDownloaded: stats.bytesDownloaded,
      lease: { exp: li.exp, refreshAfter: li.refreshAfter, kept: li.restored === true, graceUntil }, engine: this.core.version, recited: this.recitedReady,
      // 43.4.1: the reference exists when the config names a pack for the model's tokens, a stored pack has them, or
      // the build ships its own table; whether what it reads is on the device
      reference: this._refPresent(man), referenceDownloaded: await this._refDownloaded(man),
      // section 52: the model's heads, the twelve then the build's own (the twelve on an engine without the head calls)
      heads: this.core.modelHeads(),
    };
  }

  async _open(context, rate) {
    const md = this.model;
    if (this.core.model && md.context === context && md.rate === rate) return;
    if (this.core.model) this.core.closeModel();
    if (md.context !== context) await this._ensureFiles(md.base, md.man, context, null, null, { soft: !!md.soft });
    const build = md.src.build;
    const open = () => this._withFiles(build, () => this.core.openModel(md.man.bytes, { context, sampleRate: rate, threads: this.o.threads || 0 }));
    let failed = null;
    try { await open(); } catch (e) { failed = e; }
    // 4.1.0: the Core holds the lease of another build (an update leased it while this one was in use, on this page or
    // an earlier one: QLC_E_LEASE, detail key_id, or build where the key is the same; as Apple, Android and C do): this
    // build is leased again and opened again, once. A lease that cannot be had is the open's error
    // (section 44.6 item 4: its kept lease put back while valid, else a lease attempt, at most one asked of the server
    // per build per 30 minutes across opens; with none, the open fails as it did)
    if (failed && !md.leased && otherLease(failed)) {
      md.leased = true;
      if (await this._reLease(md.src)) {
        failed = null;
        try { await open(); } catch (e) { failed = e; }
      }
    }
    if (failed) {
      // up to 4.0.5 files were stored by decoded path only, so the device forms of another build at the same
      // paths (a new build of an installed version: the same paths, another key) failed their tag here. Once per model,
      // this build's device forms are dropped and installed again from its CDN forms, then the model is opened again.
      // (4.1.0: each build has its own names; this stays for the files a 4.0.x SDK stored, read as one build's, which
      // all go when that build's fail: _layout)
      // (4.1.0: never inside a trial: the new build's files were just installed, so a tag that fails is the build's own,
      // and a repair would download it all again while the learner waits; the trial fails, the old build opens)
      if (md.repaired || md.trial || !(failed instanceof CoreError) || failed.status !== QLC.E_FILE) throw this._coreError(failed, 'the model could not be opened');
      md.repaired = true;
      if (build === this._legacy) {
        // (the 4.0.x files are not this build's: the next candidate is tried, by the model() that asked, from the start;
        // dropped only once none is left)
        if (this._nextLegacy()) throw Object.assign(this._coreError(failed, 'the model could not be opened'), { legacyNext: true });
        await this._dropLegacy();
      } else {
        const fs = this._fs(build);
        await this._serial(async () => {
          for (const f of md.man.m.files) if (f.encoding === 'qle1' && f.decoded) fs.remove(QLC.FORM_DEVICE, f.decoded.path);
          await this.o.files.close();
        });
      }
      await this._ensureFiles(md.base, md.man, context, null);
      try { await open(); } catch (e) { throw this._coreError(e, 'the model could not be opened'); }
    }
    md.context = context;
    md.rate = rate;
  }

  // one chunk of silence through the engine, so the first take starts at once
  _warm() {
    this.core.startStream(1, () => {});
    try { this.core.push(new Float32Array(Math.ceil((this.model.rate * Math.max(320, this.core.chunkMs())) / 1000) * 2)); } finally { this.core.endStream(); }
  }

  /**
   * A plain entry's bytes as downloaded (checked against its signed size and SHA-256 already) kept on the device: a
   * gzip one inflated and checked against its signed `decoded` size and SHA-256, at its decoded path (plainPath); a copy
   * an older version kept under the stored path is dropped. Returns the plain bytes.
   */
  async _putPlain(f, bytes, build) {
    let plain = bytes;
    if (f.encoding === 'gzip' && f.decoded) {
      try { plain = await gunzip(bytes); } catch (e) { throw new SdkError('checksum_mismatch', `${f.path}: not a gzip file (${(e && e.message) || e})`, { stage: 'download', why: 'hash' }); }
      if (plain.length !== f.decoded.size || (await sha256Hex(plain)) !== plainSha(f)) {
        throw new SdkError('checksum_mismatch', `${f.path}: its plain bytes are not the signed ones`, { stage: 'download', why: 'hash' });
      }
    }
    const fs = this._fs(build);
    await this._serial(async () => {
      await fs.put(QLC.FORM_PLAIN, plainPath(f), plain);
      if (plainPath(f) !== f.path) await fs.drop(QLC.FORM_PLAIN, f.path).catch(() => {});
    });
    return plain;
  }

  /** A plain entry's plain bytes: the device's copy in the open model's build, else downloaded from its base and kept
   * (_putPlain). */
  async _plainFile(f) {
    const build = this.model.src.build;
    const had = await this._fs(build).get(QLC.FORM_PLAIN, plainPath(f)).catch(() => null);
    if (had) return had;
    const b = await this._get(this.model.base + f.path.split('/').map(encodeURIComponent).join('/'));
    if (b.length !== f.size || (await sha256Hex(b)) !== String(f.sha256).toLowerCase()) {
      throw new SdkError('checksum_mismatch', `${f.path}: not the signed bytes`, { stage: 'download', why: 'hash' });
    }
    return this._putPlain(f, b, build);
  }

  async _clipList(man) {
    const entry = man.m.files.find((f) => f.encoding !== 'qle1' && plainPath(f) === 'selftest/selftest.json');
    if (!entry) return [];
    try {
      const st = JSON.parse(fromUtf8(await this._plainFile(entry)));
      return (Array.isArray(st.clips) ? st.clips : []).filter((c) => typeof c.id === 'string' && c.sample_rate > 0 && man.m.files.some((f) => f.encoding !== 'qle1' && plainPath(f) === `selftest/${c.file}`))
        .map((c) => ({ name: c.id, kind: String(c.kind || 'clean'), durationMs: Math.round((1000 * c.samples) / c.sample_rate), file: c.file, sampleRate: c.sample_rate }));
    } catch (_) { return []; }
  }

  /**
   * One ayah's expected units (R3, SPEC 13.7): { units, words, wordCount }, or null for an ayah the table does not have.
   * The Core reads the build's reference file at the first call after each open of its model, so the files are open
   * around the call as around the install and the model open: with them closed OPFS reads nothing, and the Core marks
   * the reference failed for the life of that model (web 4.0.0: reference_missing in every browser with OPFS).
   * Once the table is in the Core's memory (core.referenceLoaded) a call reads no file, so the files stay closed: in
   * OPFS each open takes every committed file's handle, which costs 30 to 55 ms a call and locks the files against
   * another page of the site. A file another page holds past the store's wait is never handed to the Core: the call
   * fails now (reference_missing, the files busy) and the next one reads the table, where the Core would have kept
   * the failed read for the life of the model.
   */
  async reference({ surah, ayah }) {
    if (!this.model) throw new SdkError('model_missing', 'no model is open');
    if (!Number.isInteger(surah) || surah < 1 || surah > 114 || !Number.isInteger(ayah) || ayah < 1) throw new SdkError('invalid_argument', 'surah and ayah are positive whole numbers');
    const md = this.model;
    // 43.4.3: units() reads what it read before, the build's own table through the Core, when the
    // build ships one and it is on the device. When it is not on the device (a build that ships none, or one whose
    // optional reference file is not there) it reads the pack in force (no lease, no key, offline), when that pack
    // names the model's tokens, opened without the option unless already open with it. A build that ships none and
    // has no such pack says why with the pack's causes (43.7); one that ships a table not on the device and has no
    // such pack answers as before
    const ships = md.man.m.files.some((f) => f.role === 'reference');
    if (!(await this._ownTable(md.man)) && (!ships || this._packForTokens(md.man))) {
      const r = (await this._packReader({ all: false })).units(surah, ayah);
      if (!r) return null;
      return { units: r.units, words: r.words, wordCount: r.wordCount };
    }
    const ask = () => {
      if (this.core.referenceLoaded) return this.core.referenceExpected(surah, ayah);
      return this._withFiles(md.src.build, (busy) => {
        if (busy.length) throw new SdkError('reference_missing', 'the reference data is in use by another page of this site; ask again');
        return this.core.referenceExpected(surah, ayah);
      });
    };
    let failed;
    try { return await ask(); } catch (e) { failed = e; }
    // 4.1.0: the first read needs this build's lease, as the open does: the Core holding another build's (an update
    // leased it) leases this one again, once a model
    if (!md.refLeased && otherLease(failed) && this.model === md) {
      md.refLeased = true;
      try { if (await this._reLease(md.src)) return await ask(); } catch (e) { failed = e; }
    }
    if (failed instanceof SdkError) throw failed;
    if (failed instanceof CoreError && failed.status === QLC.E_FILE) throw new SdkError('reference_missing', failed.message);
    throw this._coreError(failed, 'the reference data');
  }

  // ------------------------------------------------------------------ the whole reference data (section 43)

  // the model's tokens: the build's signed manifest's tokens_sha256 (the SHA-256 of the plain tokens.txt)
  _tokensOf(man) { return String((man && man.m && man.m.tokens_sha256) || '').toLowerCase(); }
  // the pack the config in force names (43.3), or null; the config stored on the device when this page has none
  _namedPack() { return packOf(this.ql && this.ql.config) || null; }
  // the packs stored on the device, [{ riwaya, sha256, size, tokens_sha256 }]: the KV record reference.stored, by
  // sha256 (43.4.2 step 6: a riwaya may hold two, the build in use's and a new build's), outside what
  // removeModels() and a purge clear; the bytes in the pack store, _packs. (A record of one pack per riwaya, as
  // 73520b7 wrote it, reads the same.)
  _storedPacks() {
    const r = this.state.get('reference.stored');
    if (!r || typeof r !== 'object') return [];
    // (a pack stored in memory, after the page load's files fell back to it, names that load's session: in
    // any other load it is no stored pack)
    // (and one in the persistent store is none in a load that cannot reach that store, its files in memory from the
    // start: isDownloaded false, and fetch() gets the pack into this load's memory)
    return Object.entries(r).filter(([, v]) => v && typeof v.sha256 === 'string' && (v.memory ? v.memory === this._session : this._packsReachable())).map(([k, v]) => ({ ...v, riwaya: v.riwaya || k }));
  }
  _setStoredPacks(list) {
    // (the persistent store's packs a load that cannot reach it does not see stay in the record for the loads that can;
    // a pack in memory has a record of its own, beside the persistent one of the same sha256, never in its place)
    const raw = this.state.get('reference.stored') || {};
    const hidden = this._packsReachable() ? [] : Object.entries(raw).filter(([, v]) => v && !v.memory && typeof v.sha256 === 'string' && !list.some((x) => packKey(x) === packKey(v))).map(([k, v]) => ({ ...v, riwaya: v.riwaya || k }));
    const all = [...hidden, ...list];
    this.state.set('reference.stored', all.length ? Object.fromEntries(all.map((p) => [packKey(p), p])) : null);
  }
  // whether the persistent pack store can be asked in this page load (not one whose files were in memory from its start)
  _packsReachable() { return !!this.o.packs || !!this._packFiles || !(this.o.files && this.o.files.unavailable); }
  // (the persistent copy first, then this load's copy in memory)
  _storedPack(sha) { const all = this._storedPacks().filter((p) => p.sha256 === sha); return all.find((p) => !p.memory) || all[0] || null; }
  _storedForTokens(tokens) { const all = this._storedPacks().filter((p) => p.tokens_sha256 === tokens); return all.find((p) => !p.memory) || all[0] || null; }
  /**
   * 43.4.1 (1.23.2): the pack in force for a model, stored: the named pack when it names the model's tokens and is
   * stored, else the stored pack with the model's tokens (a new build's pack named while the build in use keeps its own).
   * Null when none is stored.
   */
  _packInForce(man) {
    const tokens = this._tokensOf(man), named = this._namedPack();
    if (named && named.tokens_sha256 === tokens) { const p = this._storedPack(named.sha256); if (p) return p; }
    return this._storedForTokens(tokens);
  }
  // the tokens of every build still on the device (its manifest stored: the sweep removes it with the build's files)
  _deviceTokens() {
    const t = new Set();
    for (const k of this.state.m.keys()) if (k.startsWith('manifest:')) { const m = this._storedManifest(k.slice(9)); if (m && m.tokens_sha256) t.add(String(m.tokens_sha256).toLowerCase()); }
    if (this.model) t.add(this._tokensOf(this.model.man));
    return t;
  }
  /**
   * 43.4.2: the pack store: the plain table at reference/<riwaya>/<sha256>/expected_tj3.zfx, apart from the model's
   * builds (o.packs: the Node path's folder, <storage>/reference/...; else the frame's file store under that name,
   * which removeModels(), a purge and a sweep leave alone)
   */
  _packs() {
    if (this.o.packs) return this.o.packs;
    // the persistent store (OPFS), and after the page load's files fell back to memory (_toMemory) that memory: a pack
    // stored after the fallback goes to memory, as the model's files do, and its record says so (on iOS
    // Safari opfs_put fails UnknownError for the rest of the load); a pack stored before it is read where it is
    const persistent = () => this._packFiles || this.o.files;
    const memory = () => (this._packFiles ? this.o.files : null);
    const name = (riwaya, sha) => `reference/${riwaya}/${sha}/${PACK_FILE}`;
    return {
      // (null when the store has no such file; a read that fails throws, so it is never taken for a damaged copy)
      get: (riwaya, sha, { inMemory = false } = {}) => this._serial(() => (inMemory ? memory() || persistent() : persistent()).get(QLC.FORM_PLAIN, name(riwaya, sha))),
      // { memory }: whether the pack went to memory
      put: (riwaya, sha, bytes, keep = []) => this._serial(async () => {
        const files = memory() || persistent();
        await files.put(QLC.FORM_PLAIN, name(riwaya, sha), bytes);
        const stay = new Set([sha, ...keep].map((k) => name(riwaya, k)));
        for (const x of await files.list()) if (x.path.startsWith(`reference/${riwaya}/`) && !stay.has(x.path)) files.remove(x.form, x.path);
        await files.close();
        // (in memory whatever the reason: a fallback in this load, or a store that was memory from the start, with no
        // OPFS (a private window) or a probe that failed)
        return { memory: !!memory() || !!files.unavailable };
      }),
      remove: (riwaya, sha, { inMemory = false } = {}) => this._serial(async () => { const files = inMemory ? memory() || persistent() : persistent(); files.remove(QLC.FORM_PLAIN, name(riwaya, sha)); await files.close(); }),
      // whether the persistent store can be asked in this page load (not one whose files were in memory from its start)
      reachable: () => !!this._packFiles || !(this.o.files && this.o.files.unavailable),
    };
  }

  /**
   * A stored pack read: { bytes } when they are its
   * record's (size and sha256); { gone } when it is not stored: no record, the store answered and has no such file, or
   * bytes were read and are not the record's (then removed), the record dropped, so the app's fetch() gets it again
   * (43.4.2); { error } when it could not be read now (a store full or busy, EBUSY or EMFILE, or the persistent store not
   * reachable in a page load whose files were in memory from its start): an error of that call only, the record kept.
   */
  async _readStored(riwaya, sha) {
    const rec = this._storedPack(sha);
    if (!rec) return { gone: true };
    const p = this._packs();
    const inMemory = !!rec.memory;
    if (!inMemory && typeof p.reachable === 'function' && !p.reachable()) return { error: new Error('the pack store is not reachable in this page load (its files are in memory)'), unreachable: true };
    let bytes;
    try { bytes = await p.get(riwaya, sha, { inMemory }); } catch (e) { return { error: e }; }
    if (bytes && bytes.length === rec.size && (await sha256Hex(bytes)) === rec.sha256) return { bytes };
    if (bytes && typeof p.remove === 'function') { try { await p.remove(riwaya, sha, { inMemory }); } catch (_) { /* the next fetch() replaces it */ } }
    this._setStoredPacks(this._storedPacks().filter((x) => packKey(x) !== packKey(rec)));
    await this.state.flush().catch(() => {});
    return { gone: true };
  }
  _refPresent(man) {
    const tokens = this._tokensOf(man), named = this._namedPack();
    return (!!named && named.tokens_sha256 === tokens) || !!this._storedForTokens(tokens) || man.m.files.some((f) => f.role === 'reference');
  }
  // isDownloaded (1.23.2, 43.4.1): the pack in force for the model is stored; or the config names no pack and the
  // build's own file is on the device. It agrees with fetch(): true exactly when fetch() has nothing to get for it
  async _refDownloaded(man) {
    if (this._packInForce(man)) return true;
    return !this._namedPack() && await this._ownTable(man);
  }
  // whether the build's own reference table is on the device (its device form, or a plain one)
  async _ownTable(man) {
    const f = man.m.files.find((x) => x.role === 'reference');
    if (!f) return false;
    const fs = this._fs(man.build);
    return f.encoding === 'qle1' ? fs.has(QLC.FORM_DEVICE, f.decoded.path).catch(() => false) : fs.has(QLC.FORM_PLAIN, plainPath(f)).catch(() => false);
  }
  // a pack in force that names the model's tokens: the named one when stored, else a stored one with the tokens
  _packForTokens(man) { return !!this._packInForce(man); }
  // 43.7: a reference_missing of the pack, its cause's errorCode (pack_download, pack_mismatch), stage and reason
  _packError(code, stage, reason, detail, extra = {}) {
    return new SdkError('reference_missing', detail, { stage, why: reason, error_code: code, ...extra });
  }

  /**
   * 43.4.2, model.reference.fetch(): the pack the config names, once per install: from the models hosts (16.x: resume,
   * no redirect, the per-host bounds; a 404 asks the next host), held to gz_size and gz_sha256, inflated and held to
   * size and sha256, read by the open reader with every section and its header's tokens, then stored apart from the
   * builds; every other pack of the riwaya goes. Stored already: no request. The config names none: what it fetched
   * before (the build's own table comes with its files). A failure stores nothing and changes no pack in force.
   */
  async referenceFetch() {
    if (!this.model) throw new SdkError('model_missing', 'no model is open');
    // (43.4.2: no request whenever the pack in force is stored, the config naming a pack or not, so
    // fetch() and isDownloaded always agree; a read that fails now is this call's error, the record kept)
    const inForce = this._packInForce(this.model.man);
    if (inForce) {
      const got = await this._readStored(inForce.riwaya, inForce.sha256);
      if (got.bytes) return { stored: true };
      // (a persistent copy this load cannot reach, its files in memory from the start: fetched again, into memory)
      if (got.error && !got.unreachable) throw this._packError('pack_download', 'download', 'storage', `the stored pack could not be read now (${(got.error && got.error.message) || got.error})`);
    }
    const pack = this._namedPack();
    if (!pack) return { stored: false };
    const tokens = this._tokensOf(this.model.man);
    if (pack.tokens_sha256 !== tokens) {
      // (1.23.2 43.4.2: a fetch() for a model whose tokens the named pack does not name fetches nothing: stored
      // when a stored pack has the model's tokens (not a damaged one), else incompatible, whatever else is stored)
      const own = this._storedForTokens(tokens);
      if (own && !(await this._readStored(own.riwaya, own.sha256)).gone) return { stored: true };
      throw this._packError('pack_mismatch', 'verify', 'incompatible', 'the pack the config names is for other tokens than this model\'s');
    }
    // (stored means bytes that are the record's; a damaged or absent copy is downloaded again; a read that fails
    // now is this call's error, the record kept)
    if (this._storedPack(pack.sha256)) {
      const got = await this._readStored(pack.riwaya, pack.sha256);
      if (got.bytes) return { stored: true };
      if (got.error) throw this._packError('pack_download', 'download', 'storage', `the stored pack could not be read now (${(got.error && got.error.message) || got.error})`);
    }
    let gz;
    try { gz = await this._get(this.ep.origin(this.ep.roles.models.p) + pack.path, { stage: 'download', size: pack.gz_size, publicFile: true }); } catch (e) {
      if (e instanceof SdkError && e.code === 'checksum_mismatch') throw this._packError('pack_mismatch', 'download', 'hash', 'the pack is not the signed bytes');
      const s = Number(e && (e.http_status || e.status)) || 0;
      throw this._packError('pack_download', 'download', (e && (e.why || (e.qlReport && e.qlReport.reason))) || 'network', `the pack could not be downloaded (${(e && e.message) || e})`, s ? { http_status: s } : {});
    }
    // (1.23.4, 43.7: a length that is not gz_size is the answer's (http, no security signal); only bytes of the right
    // length that fail their hash are pack_mismatch, hash)
    if (gz.length !== pack.gz_size) throw this._packError('pack_download', 'download', 'http', `the answer is ${gz.length} bytes, not the pack's ${pack.gz_size}`, { http_status: 200 });
    if ((await sha256Hex(gz)) !== pack.gz_sha256) throw this._packError('pack_mismatch', 'download', 'hash', 'the pack is not the signed bytes (gz_sha256)');
    let plain;
    try { plain = await inflateBounded(gz, pack.size + 1); } catch (_) { throw this._packError('pack_mismatch', 'download', 'hash', 'the pack does not inflate'); }
    if (plain.length !== pack.size || (await sha256Hex(plain)) !== pack.sha256) throw this._packError('pack_mismatch', 'download', 'hash', 'the inflated pack is not the signed table (size, sha256)');
    let r;
    try { r = await PackReader.open(plain, { all: true }); } catch (e) { throw this._packError('pack_mismatch', 'verify', 'invalid', `the open reader refused the pack (${(e && e.readerError) || e})`); }
    try { if (r.tokensSha256() !== pack.tokens_sha256) throw this._packError('pack_mismatch', 'verify', 'incompatible', 'the table\'s header names other tokens'); } finally { r.close(); }
    // (1.23.2, 43.4.2 step 6: every other pack of the riwaya goes, but one whose tokens are those of a build still on the
    // device, the build in use's while a new build is pending, and not this pack's own tokens)
    const devTokens = this._deviceTokens();
    const keep = this._storedPacks().filter((x) => x.riwaya === pack.riwaya && x.sha256 !== pack.sha256 && x.tokens_sha256 !== pack.tokens_sha256 && devTokens.has(x.tokens_sha256));
    let put = null;
    try { put = await this._packs().put(pack.riwaya, pack.sha256, plain, keep.map((x) => x.sha256)); } catch (e) {
      throw this._packError('pack_download', 'download', e && e.name === 'QuotaExceededError' ? 'quota' : 'storage', `the pack could not be stored (${(e && e.message) || e})`);
    }
    // (one stored in memory names this page load's session: no other load takes it for stored)
    this._setStoredPacks([...this._storedPacks().filter((x) => x.riwaya !== pack.riwaya || keep.some((k) => k.sha256 === x.sha256)),
      { riwaya: pack.riwaya, sha256: pack.sha256, size: pack.size, tokens_sha256: pack.tokens_sha256, ...(put && put.memory ? { memory: this._session } : {}) }]);
    await this.state.flush();
    return { stored: true };
  }

  /**
   * 43.4.1, 43.4.3: the pack in force, read: the config's named pack when it is stored, else a stored pack with the
   * model's tokens. Opened at the first call (`all`: every section, for words, crossAyah and names) and kept with the
   * model until it closes. Its failures are 43.7's.
   */
  async _packReader({ all = true } = {}) {
    const md = this.model;
    const ref = this._ref;
    if (ref && ref.model === md && (ref.reader.all || !all)) return ref.reader;
    const tokens = this._tokensOf(md.man), named = this._namedPack();
    // (43.4.1: the pack in force for the model's tokens: the named one when it is for them and
    // stored, else a stored one with them, whatever other pack the config names, a new build's say)
    const pack = this._packInForce(md.man);
    if (!pack && named && named.tokens_sha256 !== tokens) throw this._packError('pack_mismatch', 'verify', 'incompatible', 'the pack the config names is for other tokens than this model\'s');
    // (a pack named and not stored is the one the app's fetch() gets; none named and none stored: no usable pack)
    if (!pack) throw named ? this._packError('pack_download', 'verify', 'missing', 'the reference pack is not on this device: call model.reference.fetch() once') : this._packError('pack_mismatch', 'verify', 'missing', 'no reference pack: the config names none and none is stored');
    // (the stored bytes checked against their record, size and sha256; a damaged copy is dropped, and the pack in
    // force chosen again: the named one then is not stored, and fetch() gets it again)
    const got = await this._readStored(pack.riwaya || 'hafs', pack.sha256);
    // (not stored after all, its record dropped: the pack in force chosen again)
    if (got.gone) return this._packReader({ all });
    // (nothing read now: this call's error; the record stays, and the next call reads it again)
    if (got.unreachable) throw this._packError('pack_download', 'verify', 'missing', 'the reference pack is not in this page load\'s store: call model.reference.fetch()');
    if (!got.bytes) throw this._packError('pack_download', 'verify', 'storage', `the stored reference pack could not be read now (${(got.error && got.error.message) || got.error})`);
    const bytes = got.bytes;
    let reader;
    try { reader = await PackReader.open(bytes, { all }); } catch (e) { throw this._packError('pack_mismatch', 'verify', 'invalid', `the open reader refused the stored pack (${(e && e.readerError) || e})`); }
    if (reader.tokensSha256() !== tokens) { reader.close(); throw this._packError('pack_mismatch', 'verify', 'incompatible', 'the pack\'s header names other tokens than this model\'s'); }
    if (ref && ref.model === md) ref.reader.close();
    if (this.model !== md) { reader.close(); throw new SdkError('model_missing', 'the model was closed'); }
    this._ref = { model: md, reader };
    return reader;
  }
  _closeRef() { if (this._ref) { try { this._ref.reader.close(); } catch (_) { /* closed */ } this._ref = null; } }

  // 43.5: the records of an ayah, read from the pack in force (a surah or ayah the Quran does not have is
  // invalid_argument, before any read)
  async _packAyah(surah, ayah) {
    if (!this.model) throw new SdkError('model_missing', 'no model is open');
    if (!ayahExists(surah, ayah)) throw new SdkError('invalid_argument', `surah ${surah} has no ayah ${ayah}`);
    const rec = (await this._packReader({ all: true })).ayah(surah, ayah);
    if (!rec) throw new SdkError('invalid_argument', `surah ${surah} has no ayah ${ayah} in the pack`);
    return rec;
  }
  /** model.reference.words(surah, ayah): TajweedReferenceWord[] (43.5.1). */
  async referenceWords({ surah, ayah }) { return (await this._packAyah(surah, ayah)).words; }
  /** model.reference.crossAyah(surah, ayah): TajweedReferenceCrossAyah (43.5.2). */
  async referenceCrossAyah({ surah, ayah }) { return (await this._packAyah(surah, ayah)).crossAyah; }
  /** model.reference.names(): the wajh names (43.5.3). */
  async referenceNames() {
    if (!this.model) throw new SdkError('model_missing', 'no model is open');
    return (await this._packReader({ all: true })).names();
  }
  /** Whether the pack the reference reads is on the device (43.4.1 isDownloaded). */
  async referenceState() { return this.model ? { present: this._refPresent(this.model.man), downloaded: await this._refDownloaded(this.model.man) } : { present: false, downloaded: false }; }

  /** A sample clip's samples (a plain self-test file, public data). */
  async clipSamples(name) {
    const md = this.model;
    const clips = await this._clipList(md.man);
    const c = clips.find((x) => x.name === name);
    if (!c) throw new SdkError('invalid_argument', 'not a sample clip of this model');
    const path = `selftest/${c.file}`, e = md.man.m.files.find((f) => f.encoding !== 'qle1' && plainPath(f) === path);
    const b = await this._plainFile(e);
    const n = b.length >> 1, dv = new DataView(b.buffer, b.byteOffset, b.byteLength), out = new Float32Array(n);
    for (let i = 0; i < n; i++) out[i] = dv.getInt16(2 * i, true) / 32768;
    return { samples: out, sampleRate: c.sampleRate };
  }

  closeModel() {
    if (this.take) this.cancel();
    this._settleLast();
    this.state.flush().catch(() => {});
    if (this._refreshTimer) this.timers.clearTimeout(this._refreshTimer);
    this._refreshTimer = null; // the next open of the held lease schedules its refresh again (_heldLease)
    if (this.core.model) this.core.closeModel();
    this.model = null;
    this._closeRef(); // (43.4.3: the pack is kept with the model until it closes)
    this._releaseBuild();
    this._persist();
  }

  // ------------------------------------------------------------------ takes (the 3.x engine host's calls)
  // (an app call: a window running ends first, the build in use's lease back, before the model reopens)
  warm(a) { return this._appCall(async () => { await this._endWindow('app_open'); return this._warmOpen(a); }); }
  async _warmOpen({ context, sampleRate = 16000 }) { await this._open(context, sampleRate); return { chunkMs: this.core.chunkMs() }; }

  /** Start a take on `context` at `sampleRate`, computing `heads` (names). */
  start(a) { return this._appCall(() => this._start(a), true); }
  async _start({ context, sampleRate = 16000, heads = null }) {
    if (!this.model) throw new SdkError('model_missing', 'no model is open');
    // 44.7 item 2: a take that starts during an update window ends it at once: the install stops between files, and the
    // build in use's lease is back before the take starts
    await this._endWindow('take');
    if (this.take) this.cancel();
    // a report after the next take starts is too late: the last take counts as it is, before this one begins in the
    // Core (4.1.0: its search, when the app named no range, needs its units, which the next take's begin drops)
    this._settleLast();
    await this._open(this._context(this.model.man.m, context), sampleRate);
    // the lease must still be valid at a take's start (18.4.7: a model open keeps running until it is closed)
    // (section 52: the names are the open model's heads, which the page checked against model.heads; one the context
    // opened here does not keep sets no bit, and its head is null in the take)
    const all = this.core.modelHeads();
    const names = heads || all.map((h) => h.name);
    const take = { id: this._nextTakeId(), out: [], report: null, recited: this.recitedReady && this._recitedOn(), samples: 0, rate: sampleRate,
      day: DayMath.utc(this.clock()) };
    this.core.startStream(modelMask(all, names), (h) => take.out.push(h));
    if (take.recited) {
      // the take's record before the Core's: a kill at any later point finds it and counts the take once (17.6)
      this.state.set(`take:${take.id}`, { day: DayMath.utc(this.clock()), report: null });
      await this._flushBounded(); // (a store that never answers holds no take)
      try { if (this.core.recitedBegin(take.id) === 1) take.recited = false; } catch (_) { take.recited = false; }
    }
    this.take = take;
    await this._flushBounded(); //
    return { chunkMs: this.core.chunkMs(), takeId: take.id };
  }

  _settleLast() {
    const t = this.lastTake;
    this.lastTake = null;
    if (t && !t.counted) this._count(t);
  }

  _nextTakeId() { const n = (this.state.get('take.next') || 1); this.state.set('take.next', n + 1); return n; }

  _takeOut(take) {
    const out = take.out;
    take.out = [];
    let frame0 = take.frames || 0;
    const chunks = out.map((h) => { const c = { index: 0, firstFrame: frame0, n40: h.n40, heads: h.heads }; frame0 += h.n40; return c; });
    take.frames = frame0;
    return chunks;
  }

  /** Audio in (mono float at the take's rate); the chunks it completed and the compute time. */
  async push(samples) {
    const take = this.take;
    if (!take) throw new SdkError('session_closed', 'no take is open');
    const t = now();
    this.core.push(samples);
    const computeMs = now() - t;
    take.samples += samples.length;
    // (4.1.0: a take the app named the range of is never searched: its units are not fed)
    if (take.recited && !take.report && take.out.length) { try { this.core.recitedFeedStream(); } catch (_) { /* never in the way of a take */ } }
    return { chunks: this._takeOut(take), computeMs };
  }

  /**
   * The end of the take: the last chunks; the take's recited range counted (17.1). 4.1.0, one ayah search a take: a
   * take the app named the range of (reportRecited) counts the app's range, and the SDK's own search never runs; with
   * no report yet its units are kept in the Core, and the take waits for one for REPORT_WAIT_MS, or until the next take
   * starts or the model or the client closes (17.1): a report then still wins, and with none the search runs then.
   */
  async finish() {
    const take = this.take;
    if (!take) throw new SdkError('session_closed', 'no take is open');
    const t = now();
    this.core.finish();
    const computeMs = now() - t;
    const chunks = this._takeOut(take);
    // the take's last units, for the search that runs when no report comes
    if (take.recited && !take.report) { try { this.core.recitedFeedStream(); } catch (_) { /* never in the way of a take */ } }
    this.core.endStream();
    this.take = null;
    take.ended = true;
    take.counted = false;
    this._settleLast();
    this.lastTake = take;
    // with the app's report in hand the take counts now; without one it waits for a report, its record kept for a kill
    // meanwhile (17.6)
    if (this._winDue) this._windowSoon(); // (44.7: a window a take held back comes between takes)
    if (take.report) this._count(take);
    else if (take.recited) {
      take.timer = this.timers.setTimeout(() => {
        take.timer = null;
        if (this.lastTake === take && !take.counted) { this._settleLast(); this.state.flush().catch(() => {}); }
      }, REPORT_WAIT_MS);
      if (take.timer && typeof take.timer.unref === 'function') take.timer.unref();
    }
    await this._flushBounded(); // (a store that never answers holds no take's end)
    return { chunks, computeMs, recited: take.recited ? { source: take.report ? 'app' : 'pending' } : null };
  }

  async cancel() {
    if (this.take) {
      this.core.endStream();
      // a cancelled take counts nothing (4.1.0: and its units go now, a blank take in the Core's place: never searched)
      if (this.take.recited) { this.state.set(`take:${this.take.id}`, null); this._blankTake(this.take.id); }
      this.take = null;
      await this._flushBounded();
      if (this._winDue) this._windowSoon();
    }
    return {};
  }

  /** session.reportRecited: held with its take (before or after the take ends), counted once at finalise. */
  reportRecited({ takeId, surah, from, to, outcome = null, perAyah = null }) {
    const report = checkReport(surah, from, to, { outcome, perAyah });
    const take = this.take && this.take.id === takeId ? this.take : this.lastTake && this.lastTake.id === takeId ? this.lastTake : null;
    if (!take) return { counted: false };
    if (!take.ended) {
      take.report = report;
      if (take.recited) { const rec = this.state.get(`take:${take.id}`) || {}; this.state.set(`take:${take.id}`, { ...rec, report }); this.state.flush().catch(() => {}); }
      return { held: true };
    }
    if (take.counted) return { counted: false };
    take.report = report;
    this._count(take);
    return { counted: true };
  }

  // one take into the day's totals and out of the take journal: one KV transaction (the caller flushes). 4.1.0: a take
  // fed to the detector and not settled yet is the app's when it named the range (the Core's take closed with no
  // search, _blankTake), else the Core searches its units now (_search)
  _count(take) {
    if (take.counted) return;
    take.counted = true;
    if (take.timer) { this.timers.clearTimeout(take.timer); take.timer = null; }
    if (take.recited && take.measured === undefined) take.measured = take.report ? this._blankTake(take.id) : this._search(take.id);
    const c = takeCounts(take.measured, take.report, this.session.seen);
    if (c.source === 'measured') {
      c.range = { surah: take.measured.surah, first: take.measured.first, last: take.measured.last };
      c.context = !!take.measured.context; // R5: the session context decided this take (recited_takes.context)
    }
    if (!take.day && take.measured && take.measured.day > 0) take.day = DayMath.utc(take.measured.day * 86_400_000);
    this.ql.telemetry.countTake(c, { repeatSeen: this.session.recited, detectorRan: !!take.recited, recovered: !!take.recovered, day: take.day || null });
    this.state.set(`take:${take.id}`, null);
    take.source = c.source;
  }

  // the Core's search of a take's units (17.1), or null
  _search(id) { try { return this.core.recitedFinish(id); } catch (_) { return null; } }
  // 4.1.0: a take the app named the range of is closed in the Core with no search: a blank take (BLANK_TAKE + its id)
  // begins in its place and its units go, as the C SDK's tf__recited_cancel does; the blank stays open until the next
  // take replaces it, and is never searched (_recover). Nothing measured: null
  // (a blank that fails is never silent: take.unclosed names the take, and the next recovery closes
  // it blank, as it does any take the Core holds open with no record of the SDK's)
  _blankTake(id) {
    try { this.core.recitedBegin(BLANK_TAKE + id); if (this.state.get('take.unclosed') === id) this.state.set('take.unclosed', null); } catch (_) { this.state.set('take.unclosed', id); }
    return null;
  }

  // takes the page left open or finished but uncounted (a closed tab, a kill): finalised once (17.6). 4.1.0: one search
  // a take: a take whose record holds the app's report is the app's, never searched (its units go, _blankTake, when it
  // is the Core's open take); the others are searched first, while their units are there
  async _recover() {
    if (!this.recitedReady) return;
    const open = (() => { try { return this.core.recitedOpen(); } catch (_) { return null; } })();
    const recs = [...this.state.m.keys()].filter((x) => x.startsWith('take:')).map((k) => ({ id: Number(k.slice(5)), rec: this.state.get(k) }));
    const reported = (r) => !!(r.rec && r.rec.report);
    for (const r of [...recs.filter((x) => !reported(x)), ...recs.filter(reported)]) {
      const report = reported(r) ? r.rec.report : null;
      const measured = !report ? this._search(r.id) : open === r.id ? this._blankTake(r.id) : null;
      this._count({ id: r.id, measured, report, counted: false, recovered: true, recited: true, day: r.rec && r.rec.day });
    }
    // a take the Core holds open with no record of the SDK's (a cancelled take, a reported one whose blank failed): closed
    // blank, never searched (a blank one is closed already)
    if (open !== null && open < BLANK_TAKE && !recs.some((r) => r.id === open)) this._blankTake(open);
    if (this.state.get('take.unclosed') !== null && this.state.get('take.unclosed') !== open) this.state.set('take.unclosed', null); // (closed since)
    await this.state.flush();
  }

  /** The sharing sheet's counters, from the host page (share_asked, share_yes, share_no). */
  telemetryCount({ field, n = 1 }) {
    if (!['share_asked', 'share_yes', 'share_no'].includes(field) || !Number.isInteger(n) || n < 1 || n > 10) throw new SdkError('invalid_argument', `counter ${field}`);
    this.ql.telemetry.count(field, n);
    this.state.flush();
    return {};
  }

  /** analytics.reportChecks (validated by the loader). */
  reportChecks({ rule, checked, flagged }) { this.ql.telemetry.checks(rule, checked, flagged); this.state.flush(); return {}; }

  /** A take's numbers for the day's telemetry (the 3.x session's _report). */
  takeReport({ cohort, data }) {
    this.ql.telemetry.take(cohort, data);
    this.ql.telemetry.recordTake(data);
    this.state.flush();
    return {};
  }

  // ------------------------------------------------------------------ device and app life
  // the model's files gone (removeModels), and with a verified stop also the kept lease: its keys, certificate and the
  // Core's state (the stop itself is remembered by the platform client, SPEC 15.3)
  /** 4.0.2: whether a stop came since `stops` (this._stopGen when a lease request went out), or one is in force. */
  _stoppedSince(stops) { return this._stopGen !== stops || !!(this.ql && this.ql.modelRefusal); }
  // the stop in force, as the error of the lease attempt it ended (an attempt that ends on a stop: 18.4.7.3's row ends)
  _stopNow() {
    const e = this.ql && this.ql.modelRefusal ? this.ql.modelRefusal : { code: 'invalid_key', message: 'the model was stopped', reason: null, status: 401 };
    return Object.assign(this._stopError(e), { stage: 'lease', attempt: 'stop' });
  }

  async _purge({ stop = false } = {}) {
    if (stop) this._stopGen += 1; // (4.0.2: a lease answer to a request sent before this stop is never taken)
    // (4.1.0: an update window ends; after a stop nothing is put back, 44.5 item 4)
    if (stop) this._stopping = true;
    await this._endWindow('close').catch(() => {});
    if (stop) { this._kept.clear(); this.state.set('update.window', null); this._releaseWindow(); }
    // 38.3: removeModels and a stop end every owed download: the resume stops first, then its records go
    await this._stopResume();
    for (const k of [...this.state.m.keys()]) if (k.startsWith('owed:') || k.startsWith('part:') || k.startsWith('early:')) this.state.set(k, null);
    try { this.core.closeModel(); } catch (_) { /* closed */ }
    this.model = null;
    this._releaseBuild();
    this._closeRef();
    // (43.4.2: the reference pack stays: every other file goes)
    await this._serial(async () => {
      const f = this.o.files;
      const list = await f.list().catch(() => null);
      if (!list || !list.some((x) => x.path.startsWith('reference/'))) { await f.clear(); return; }
      for (const x of list) if (!x.path.startsWith('reference/')) f.remove(x.form, x.path);
      await f.close();
    });
    for (const k of [...this.state.m.keys()]) if (k.startsWith('manifest:')) this.state.set(k, null);
    // (4.1.0: no build is on the device now; 4.1.2: so no key's current-build record names one)
    this._legacy = null;
    this.state.set('files.legacy', null);
    for (const k of [...this.state.m.keys()]) if (k === CURRENT || k.startsWith(`${CURRENT}:`)) this.state.set(k, null);
    await this.state.flush();
    if (stop) {
      if (this._refreshTimer) this.timers.clearTimeout(this._refreshTimer);
      this._refreshTimer = null;
      this.leaseInfo = null;
      // (bounded as the switch's record is: a lease store that never answers holds no lease attempt, nor the open)
      if (this.store) await this._within(this.store.clear(), Number.isFinite(this.o.switchWaitMs) ? this.o.switchWaitMs : SWITCH_WAIT_MS);
    } else if (this.leaseInfo) this.leaseInfo.man = null; // read again (from the base) at the next open
  }

  async storage() {
    const list = await this.o.files.list();
    const models = [];
    for (const k of [...this.state.m.keys()].filter((x) => x.startsWith('manifest:'))) {
      let m;
      try { m = JSON.parse(this.state.get(k)); } catch (_) { continue; }
      const build = k.slice(9);
      let bytes = 0;
      for (const f of m.files || []) {
        const name = this._name(build, storedPath(f));
        for (const x of list) if (x.path === name) bytes += x.size;
      }
      models.push({ version: m.version, build, bytes });
    }
    return { models, sharingQueueBytes: 0 };
  }

  removeModels() { return this._appCall(async () => { await this._purge(); return {}; }); }

  // (with a model open, prefetch() ends no window: it fetches another build's files beside, never the Core's)
  prefetch(a = {}, onProgress = null) {
    const ask = () => this._timedAsk(() => this._prefetch(a, onProgress));
    return this.model ? ask() : this._appCall(ask);
  }

  async _prefetch({ version = null } = {}, onProgress = null, called = false) {
    this._refused();
    const src = await this._source(version);
    // (the open model's own build: an app call, which ends a window running, as model() does; another build's files
    // come beside it with no Core call and end none)
    if (!called && this.model && this.model.src.build === src.build) return this._appCall(async () => { await this._endWindow('app_open'); return this._prefetch({ version }, onProgress, true); });
    const progress = monotonic(onProgress);
    // 4.1.0 (never brick): a model of another build is open: this build's files come beside it with no lease (leasing
    // this build would leave the open model's next open asking for its own again) and no install; the next model()
    // takes it after a trial open (_openModel)
    if (this.model && this.model.src.build !== src.build) {
      // (no folder in the config to fetch it from beside: not now, never a lease beside the open model)
      if (!this._predictedBase(src)) return { bytesDone: 0, complete: false };
      const r = await this._fetchBeside(src, progress);
      return { bytesDone: r.bytes, complete: true };
    }
    const { li, pre } = await this._leaseWithFiles(src, progress);
    const stats = await this._ensureFiles(li.base, li.man, this._context(li.man.m, null), progress, pre);
    // 38.8 (4.0.5): a prefetch()'s download is counted as model()'s is (4.0.2 recorded none)
    try {
      if (stats.bytesDownloaded > 0) this.ql.telemetry.download({ revision: li.man.m.version, build: src.build, profile: 'web-cpu', bytes: stats.bytesDownloaded, success: true, resumed: !!stats.resumedEarlier });
    } catch (_) { /* never in the way */ }
    return { bytesDone: stats.bytesDownloaded, complete: true };
  }

  // the lease of an open or a prefetch, and on a fresh install the early fetch of its files beside it (_preStart):
  // { li, pre } with pre the early fetch to use (null: none, or none usable). A lease refused or stopped drops what the
  // early fetch stored before its error goes on; one only unreachable keeps it (4.0.2, _preKeep)
  async _leaseWithFiles(src, onProgress, { trial = false, context = null } = {}) {
    const pre = this._preStart(src, onProgress, context);
    let li;
    try { li = await this._leaseFor(src); } catch (e) {
      // (4.1.0: a trial's lease that fails, refused as well, keeps the new build's files: they were downloaded beside the
      // build on the device, and dropping them made the next model() download it all again; a verified stop removes
      // them with everything else, _purge)
      // (and the files of a new build downloaded beside the build in use are kept whatever its lease answers: only a
      // verified stop removes them, _purge; dropping them made every model() download it all again)
      const beside = !!this._inUse() && this._inUse().build !== src.build;
      if (trial || beside || leaseUnreachable(e)) await this._preKeep(pre); else await this._preDrop(pre);
      if (pre) this._downloadEnd(pre.dlx, false);
      throw e;
    }
    return { li, pre: await this._preJoin(pre, li.base, { trial }) };
  }

  diagnose() {
    const ql = this.ql;
    const st = this.core.tick();
    return { key: { accepted: ql.stopped ? false : ql.keyAccepted ? true : null, stopped: ql.stopped || null }, config: ql.config ? 'fresh' : 'none',
      model: this.model ? { version: this.model.man.m.version, build: this.model.src.build, verified: true } : null,
      context: this.model ? this.model.context : null, lease: { valid: st.valid, refreshDue: st.refreshDue, kept: this.kept }, engine: this.core.version,
      storage: this.o.files.kind, protected: this._protected(st),
      // 28.7: the host each role asks first and the last failover (the page adds the frame's host; Node, the engine's P)
      endpoints: this.ep.diagnose(this.o.desktop ? this.ep.roles.web_frame.p : undefined) };
  }

  /** The background timer of the Core (18.6.3 checks, the journal of the units fed, the day's audio). */
  tick() {
    try { return this.core.tick(); } finally {
      this.state.flush().catch(() => {});
      // the Core saved its state since the last keep (its clock, the day's audio): kept for the next page load
      if (this.core.saves !== this._persistedSaves) this._persist();
    }
  }

  /** The page went to the background; `leaving`: it is being left (pagehide), which ends the page session. */
  async background({ leaving = false } = {}) {
    // (22.8 item 1: a take's report window ends 30 s after the take, at the next take's start or at the Client's close;
    // a page that only goes to the background keeps it. A page being left, pagehide, ends the page session)
    if (leaving) this._settleLast();
    if (leaving) this.ql.telemetry.closeSession();
    this.tick();
    await this._persist();
    await this.ql.background().catch(() => {}); await this.state.flush(); return {}; }
  foreground() { this.ql.foreground(); return {}; }

  async close() {
    this._calling = (this._calling || 0) + 1; // (no window starts while the close goes on, nor after it)
    // 44.5 item 2: an update window ends with the Client, the build in use's lease back first
    await this._endWindow('close').catch(() => {});
    if (this._winTimer) { clearTimeout(this._winTimer); this._winTimer = null; }
    if (this._refreshTimer) this.timers.clearTimeout(this._refreshTimer);
    this._refreshTimer = null;
    if (this._onlineTarget) { try { this._onlineTarget.removeEventListener('online', this._onOnline); } catch (_) { /* gone */ } this._onlineTarget = null; }
    // 4.0.2: a lease attempt in flight (a refresh, a renewal past exp in its grace) and the save of a lease it took are
    // waited for, at most CLOSE_WAIT_MS, before this close saves and destroys the Core: the lease and the attempt's
    // outcome are kept for the next start (a renewal lost here left an offline start without its lease). o.closeWaitMs:
    // a test's own bound (as o.attemptWaitMs and o.leaseSaveWaitMs)
    await this._settleLease(Number.isFinite(this.o.closeWaitMs) ? this.o.closeWaitMs : CLOSE_WAIT_MS);
    this._closed = true; // an attempt still in flight now is given up: it counts as nothing (_lease)
    this._settleLast();
    this.ql.telemetry.closeSession();
    // 38.3: the resume stops with the Client and is waited for; its owed records and kept bytes stay for the next start
    await this._stopResume();
    try { await this.ql.sendTelemetry('close', { keepalive: true }); } catch (_) { /* kept */ }
    this.ql.stopSchedule();
    this.ql.stopRefresh();
    // (the writes waited for until they land, as before 4.1.0, at most CLOSE_FLUSH_MS: an app that reloads after
    // `await close()` finds them; a store that never answers holds the close no longer)
    this.state.flush();
    await this._persist();
    await this._within(this.state.idle(), Number.isFinite(this.o.closeFlushMs) ? this.o.closeFlushMs : CLOSE_FLUSH_MS);
    this._releaseBuild();
    this.core.destroy();
    this.keys.forget();
    return {};
  }
}

/** close(): the longest it waits for a lease attempt in flight and its save (4.0.2). */
export const CLOSE_WAIT_MS = 3_000;
/** 4.1.0: after an update's download beside failed, how long before the next one of that build (_mayTry): a day. (Its
 * trial's bounds are section 44's: the hold, its lease row, the lease floor.) */
export const UPDATE_RETRY_MS = 86_400_000;
/** 4.1.0: how long a finished take waits for the app's report before the SDK's own search runs (finish). */
export const REPORT_WAIT_MS = 30_000;

// 4.1.0: a build's source as the KV keeps it (a current-build record), and a verified manifest's
const sourceRecord = (src) => ({ build: src.build, version: src.version, modelId: src.modelId, keyId: src.keyId });
const sourceOf = (man) => ({ build: man.build, version: man.m.version, modelId: man.m.model_id, keyId: man.m.encryption && man.m.encryption.key_id, pin: null });

/** 4.1.0: a refusal of the Core because the lease it holds is another build's (QLC_E_LEASE, detail build, key_id or
 * model: 44.6 item 4; the 4.1.0 Core's open names key_id or model, qlc_lease_accept build). */
export function otherLease(e) {
  return e instanceof CoreError && e.status === QLC.E_LEASE && (e.detailName === 'key_id' || e.detailName === 'build' || e.detailName === 'model');
}

/**
 * 4.1.0: a failure that is a build's own: the Core refused its own files or its manifest (QLC_E_FILE: a tag, the
 * plaintext's SHA-256; QLC_E_MANIFEST). (Section 44 decides a trial with update41.js trialOutcome: these only after a
 * fresh install.) Read on the Core's raw status (a CoreError, or the SDK error _coreError made of it), never
 * on the catalogue's code, which names a lease or memory failure engine_failed. Nothing transient is one: the network,
 * a lease refused or expired, the device's storage, memory (QLC_E_NOMEM), the engine (QLC_E_ENGINE), a busy Core.
 */
// an answer for the build in use that is no longer in use (a switch made the new build current meanwhile): never taken,
// and the attempt ends there, never asked of another host
function notInUseError() { return Object.assign(new SdkError('needs_connection', 'the build is no longer the one in use', { stage: 'lease', why: 'cancelled' }), { attempt: 'unreachable', notInUse: true }); }
// (44.5 item 1) an open of the build in use that failed at its lease,
// past any grace: refused (never a stop) or failed (no answer, a 5xx, a 429)
export function unleasable(e) {
  return !!e && typeof e === 'object' && (e.attempt === 'refused' || e.attempt === 'unreachable') && (!e.qlReport || e.qlReport.stage === 'lease' || e.stage === 'lease');
}
// a trial's QLC_E_LEASE while the Core holds another build's lease: that build's
// accept caused it, not the trial's build
export function leaseLostTo(e, coreBuild, build) {
  const s = e instanceof CoreError ? e.status : e && Number.isInteger(e.coreStatus) ? e.coreStatus : null;
  return s === QLC.E_LEASE && !!coreBuild && coreBuild !== build;
}
export function buildFailure(e) {
  const s = e instanceof CoreError ? e.status : e && Number.isInteger(e.coreStatus) ? e.coreStatus : null;
  return s === QLC.E_FILE || s === QLC.E_MANIFEST;
}
/** close(): the longest it waits for the state's writes to land. */
export const CLOSE_FLUSH_MS = 30_000;
/** The longest the app's call waits for the switch record's write and read-back, and a stop's clear of the lease store. */
export const SWITCH_WAIT_MS = 30_000;
/** 4.0.2: the longest a call waits for the lease record's save (it goes on behind). */
export const LEASE_SAVE_WAIT_MS = 5_000;

// A model request's token that could not be had (ql.modelHeaders): a stop or an answer of the API stays as the platform
// client made it (its code is read from its status and reason); no answer at all is the request's failure, at the
// token's stage (24.4 rule 3a), never a TypeError that the page would take for its own invalid argument (4.0.1)
function tokenFailure(e) {
  if (!e || e.name === 'PlatformError' || e instanceof SdkError) return e;
  const out = new SdkError('download_failed', `no answer to the token request (${(e && e.message) || e})`, { stage: 'attest', why: noStatusReason(e), host_role: 'api' });
  if (typeof e.qlFallback === 'boolean') out.fallback = e.qlFallback;
  return out;
}

// a cancel ({ on, hooks }) turned on: its hooks run once (a request aborted, a pause ended)
function cancelled(cancel) {
  if (!cancel || cancel.on) return;
  cancel.on = true;
  for (const h of [...cancel.hooks]) { try { h(); } catch (_) { /* gone */ } }
}

// an onBytes for _fetchEntry that marks `seen.arrived` once a byte of the call came, then calls `of` (or nothing)
const arrived = (seen, of) => (n) => { if (n > 0) seen.arrived = true; if (of) of(n); };
const contextChunk = (c) => { const m = /^c(\d+)_l(\d+)$/.exec(String(c)); return m ? Number(m[1]) * 20 : 0; };

/** How long a model open past exp waits for a lease attempt before it counts as unreachable (18.4.7.1). */
export const ATTEMPT_WAIT_MS = 10_000;
/** The grace after a lease's exp while Quran Lab cannot be reached (18.4.7.1), seconds of the Core's clock. */
export const GRACE_S = 86_400;
/** 4.0.1: how long the first lease's early challenge and Turnstile token are used after the challenge came (a
 * challenge lives 5 minutes, 18.4.1; a Turnstile token 300 s); older, the lease asks for both again. */
export const EARLY_MAX_MS = 240_000;

// a progress callback that never goes back (the early fetch and the files after the lease report the same total)
function monotonic(f) {
  if (!f) return null;
  let best = -1;
  return (p) => { if (p.bytesDone > best) { best = p.bytesDone; f(p); } };
}

/**
 * 18.4.7.1: how a lease attempt that brought no lease ended, from the error that ended it. 'stop': a stop the Core
 * verified (already the Core's). 'refused': the API's refusal, a 4xx other than 429 whose body is JSON with an `error`
 * string (after 18.4.10's retries inside the attempt), signed or not. 'unreachable': everything else (no answer, a
 * stall, no outcome in time, any 5xx, a 429, a redirect, a 4xx that is not the API's, a 2xx that is not a lease the
 * Core accepts, a Turnstile that gave no token).
 */
/**
 * 4.0.2 (SPEC 16.7): a lease failure that is only the server not answering (no answer, a stall, a 5xx, a 429, 503
 * lease_unavailable), after which an early fetch's verified files stay; a refusal, a verified stop and anything else
 * drop them.
 */
export function leaseUnreachable(e) {
  if (!e || attemptOutcome(e) !== 'unreachable') return false;
  if (e.name === 'PlatformError') { const s = Number(e.status) || 0; return s === 0 || s === 429 || s >= 500; }
  // (40.5: an answer whose model folder is not Quran Lab's drops them, as before 4.0.5)
  if (e.name === 'SdkError') return (e.code === 'download_failed' || e.code === 'needs_connection') && e.why !== 'refused' && e.why !== 'invalid' && e.why !== 'cancelled'
    && !(e.why === 'invalid_answer' && (e.error_code === 'schema:base' || e.error_code === 'base_host'));
  return e instanceof TypeError || e.name === 'AbortError' || e.name === 'TimeoutError';
}

export function attemptOutcome(e) {
  if (!e) return 'unreachable';
  if (e.attempt === 'stop' || e.attempt === 'refused' || e.attempt === 'unreachable') return e.attempt;
  if (e.name === 'PlatformError') {
    const s = Number(e.status) || 0;
    // a token or attest route's answer: refused only when the API answered a 4xx (not 429) with its own error string;
    // `http_<status>` is a body without one (a proxy's page, an empty answer)
    if (s >= 400 && s < 500 && s !== 429 && typeof e.code === 'string' && !/^http_\d+$/.test(e.code) && e.code !== 'invalid_answer') return 'refused';
    return 'unreachable';
  }
  return 'unreachable';
}

/** One answer of the lease exchange as grace.json names it ({ status, body: json|html|empty, error, core }), or a
 * missing answer ({ answer: none|stalled|late }): the attempt's outcome when it is the answer that ended it. */
export function answerOutcome(a) {
  if (!a || a.answer) return 'unreachable';
  if (a.core === 'stop') return 'stop';
  if (a.status >= 200 && a.status < 300) return a.core === 'accepted' ? 'lease' : 'unreachable';
  if (a.status >= 400 && a.status < 500 && a.status !== 429 && a.body === 'json' && typeof a.error === 'string' && a.error) return 'refused';
  return 'unreachable';
}

// the error a model open past exp gives when there is no grace: the attempt's own, as the catalogue names it (24.4:
// no answer is needs_connection, an answer of the server download_failed, a refusal server_rejected)
function leaseError(f, { held = true } = {}) {
  if (!f) return new SdkError('needs_connection', 'the lease has expired', { stage: 'lease', why: 'expired' });
  if (f instanceof SdkError) return f;
  const s = Number(f.status) || 0, attempt = attemptOutcome(f);
  const extra = { stage: 'lease', ...(s ? { http_status: s } : {}), ...(typeof f.code === 'string' ? { error_code: f.code } : {}) };
  const what = held ? 'the lease has expired' : 'no lease is held';
  if (!s) return Object.assign(new SdkError('needs_connection', `${what} and Quran Lab gave no answer (${(f && f.message) || f})`, { ...extra, why: noStatusReason(f) }), { attempt });
  if (attempt === 'refused') return Object.assign(new SdkError('server_rejected', `the lease has expired and Quran Lab refused: ${f.code}`, { ...extra, why: 'refused' }), { attempt });
  return Object.assign(new SdkError('download_failed', `the lease has expired and Quran Lab answered ${s}`, { ...extra, why: s === 429 ? 'rate_limited' : 'http' }), { attempt });
}

// a failure with no HTTP answer behind it: a raw fetch failure (a TypeError), never one of the SDK's own errors or an
// answer of the API (a PlatformError carries its status; status 0 is its own offline reading, already needs_connection)
export function noAnswer(e) {
  return !!e && !(e instanceof SdkError) && e.name !== 'PlatformError' && e.name !== 'TajweedError' && e.name !== 'DeliveryError' && !(Number(e.status) > 0);
}

// 24.3's reason of the failure that ended an attempt, for the grace report's error_code
function graceCause(f) {
  if (!f) return 'network';
  if (f.error_code === 'lease_unavailable') return 'lease_unavailable'; // 18.4.10 (1c971ab): named as such
  if (f.why === 'invalid_answer' || f.code === 'invalid_answer') return 'invalid_answer'; // 40.5 (4.0.5): a 2xx no host's check took
  const s = Number(f.http_status || f.status) || 0;
  if (f.why === 'timeout' || f.why === 'stall') return 'timeout';
  if (s === 429 || f.why === 'rate_limited') return 'rate_limited';
  if (s >= 300 && s < 400) return 'redirect';
  if (s >= 500 || (s >= 400 && s < 500)) return 'http';
  if (f.why === 'invalid' || f.code === 'server_rejected') return 'invalid_answer';
  if (f.code === 'model_invalid' || f.code === 'engine_failed') return 'invalid';
  return 'network';
}

// The seconds a 5xx or 429 of the lease route asks the SDK to wait: its Retry-After (seconds, or an HTTP date), between
// 1 s and 6 hours; for 503 lease_unavailable without a readable header (an API that does not expose it to the frame),
// 30 s, what the server sends; else null (the refresh steps of 18.4.7).
export function retryAfterS(header, error = null, nowMs = Date.now()) {
  let s = null;
  if (typeof header === 'string' && header.trim()) {
    const t = header.trim();
    if (/^\d+$/.test(t)) s = Number(t);
    else { const d = Date.parse(t); if (Number.isFinite(d)) s = Math.ceil((d - nowMs) / 1000); }
  }
  if (s === null && error === 'lease_unavailable') s = 30;
  return s === null || !Number.isFinite(s) ? null : Math.min(Math.max(s, 1), 21600);
}

// SPEC 16 as the native SDKs have it (Android Downloader.kt RetryPlan): no byte for 30 s ends a request; five resumes
// per file and call, after 1, 2, 4, 8 and 16 s. Blocks of 4 MiB are kept for the next call.
const STALL_MS = 30_000;
export const PAUSES_MS = Object.freeze([1000, 2000, 4000, 8000, 16000]);
/** A build's files fetched at the same time on the chosen models host (_lanes). */
export const FILE_LANES = 2;
/** errors_40.json core_open (ERRORS_40.md 24.3): a Core status the model open fails with, to the report's reason and
 * error_code where the SDK answers engine_failed. */
export const CORE_OPEN = Object.freeze({ [QLC.E_ARG]: ['engine', 'arg'], [QLC.E_NOMEM]: ['memory', 'nomem'], [QLC.E_ENGINE]: ['engine', 'engine'], [QLC.E_BUSY]: ['engine', 'busy'] });
const BLOCK_BYTES = 4 * 1024 * 1024;

// 34.4: how the first status of a model request decides (28.3 item 3): taken (a 200 or a 206: 16.1's checks follow),
// a refusal (a 4xx with a JSON error), a slow down (a 429), else unreachable (no answer, a 5xx, a redirect, a 4xx that
// is not the CDN's)
async function modelClass(one) {
  if (!one || one.error || !one.res) return 'unreachable';
  const s = one.res.status;
  if (s === 429) return 'slow_down';
  if (s === 200 || s === 206) return 'taken';
  if (s >= 400 && s < 500) {
    try { const b = JSON.parse(await one.res.clone().text()); if (b && typeof b === 'object' && typeof b.error === 'string' && b.error) return 'refused'; } catch (_) { /* not the CDN's */ }
  }
  return 'unreachable';
}

const drop416 = (res) => { try { if (res && res.body && typeof res.body.cancel === 'function') res.body.cancel().catch(() => {}); } catch (_) { /* gone */ } };

// 28.12 item 8: the first host's reason and status for a failover report, from its request's end ({ one, noStatus })
function firstReason(x) {
  if (!x || !x.one || x.noStatus) return { reason: 'connect_timeout', status: null };
  if (x.one.error || !x.one.res) return { reason: 'network', status: null };
  const st = x.one.res.status;
  return { reason: st >= 300 && st < 400 ? 'redirect' : st >= 200 && st < 300 ? 'invalid_answer' : 'http', status: st };
}

// 34.9.1: the class of one request's answer that was unreachable ({ res } or { error })
function classOfOne(one) {
  if (!one || one.error || !one.res) return one && one.error && one.error.stall ? 'timeout' : errorClass(one && one.error);
  return statusClass(one.res.status) || 'bad_body';
}

// the chunks as one array of `n` bytes
function join(chunks, n) {
  if (chunks.length === 1 && chunks[0].length === n) return chunks[0];
  const out = new Uint8Array(n);
  let at = 0;
  for (const c of chunks) { out.set(c.subarray(0, Math.min(c.length, n - at)), at); at += c.length; if (at >= n) break; }
  return out;
}

const now = () => (globalThis.performance ? performance.now() : Date.now());
export { hex };

/** 18.4.9: Turnstile's cdata, base64url(SHA-256(UTF-8 of install hash hex, LF, challenge)), 43 characters (web_lease.json). */
export async function turnstileCdata(installHex, challenge) { return b64u(await sha256(utf8(`${installHex}\n${challenge}`))); }
