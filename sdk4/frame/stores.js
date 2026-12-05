// Storage of the engine Worker, on Quran Lab's origin (partitioned by the browser per top-level site):
//
//   Files     the model's ciphertext by form and decoded path (the CDN form while installing, then the device form
//             the Core writes; contract 18.2.1) and the plain calibration. The Core reads and writes them
//             synchronously, so in a browser they are in the origin private file system through
//             FileSystemSyncAccessHandle (dedicated Workers only), opened before each Core call that uses them.
//             MemoryFiles is the fallback where the browser blocks storage (a private window): the model is then
//             downloaded at every visit, as in 3.x. No plaintext model file is ever stored.
//   KV        the SDK's small state (telemetry days and sealed reports, the take journal, the config, the stop)
//             and the Core's own journal file (QLC_FORM_CORE, "r1"), in IndexedDB. Every change of one step is
//             written in ONE transaction (flush), so a kill leaves either the step or nothing.
//
// The lease across page loads (lease-store.js) is one KV record: the install keys as non-extractable CryptoKeys, the
// certificate, and the Core's saved state sealed under a non-extractable AES-GCM key. Never stored: a private key's
// bytes, the build key, the app token (per page load).
//
// When the browser's storage fails (since 4.0.2; iOS answered UnknownError, macOS
// Safari NotSupportedError "Backend does not support this operation", Chrome NoModificationAllowedError and
// InvalidStateError, and each escaped the frame's call as a raw DOMException: engine_failed, reported session/other):
//   - every failure of a store is tagged (storeFailure): stage storage, reason quota (a full store), read or write,
//     error_code the call that failed, the DOMException's name kept as error_name; the app gets storage_full or
//     storage_failed (ERRORS_40.md 24.4 rule 5);
//   - the OPFS store is probed when it opens, on a file of its own; a browser that refuses any part of it gets the
//     memory store for the page load (openFiles names the probe that failed, for a silent report);
//   - put() and get() ask again for a file another page of the site holds, as open() does;
//   - the SDK's own records (the state, the file index) never fail a call: a write that failed is said through the
//     store's onFailure (set by the controller: a silent report) and written again later.
//
// 4.1.0: every file of a build is stored under its build, `<build>/<decoded path>` (the 40 hex of its signed
// manifest's SHA-256), so two builds never share a name. Up to 4.0.5 a file was stored by its decoded path alone, and a
// new build of an installed version (the same paths, another key) found the other build's device forms in its place:
// qlc_model_open answered E_FILE (detail tag) on every web app. The stores below keep names as they are given; the
// controller names each file in its build (BuildView, WithCoreFiles.at). A name with no build in front is one a 4.0.x
// SDK stored (the controller's _layout reads them once).
import { QLC } from './core.js';

const keyOf = (form, path) => `${form}\n${path}`;

/** A build id: the first 40 hex of its signed manifest's SHA-256. */
export const BUILD_HEX = /^[0-9a-f]{40}$/;
/** The name of a build's file in a store. */
export const inBuild = (build, path) => `${build}/${path}`;
/** The build a stored name is in, or null for a name a 4.0.x SDK stored (no build in front). */
export function buildOf(name) {
  const s = String(name);
  return s.length > 41 && s[40] === '/' && BUILD_HEX.test(s.slice(0, 40)) ? s.slice(0, 40) : null;
}

/**
 * One build's files in a store (the controller's asynchronous side): the same calls, each name in the build. `legacy`:
 * the build whose files a 4.0.x SDK stored by decoded path alone, read where they are once they opened (the
 * controller's _layout). `store` is a function: the frame's store can change during a page load (4.0.2: memory).
 */
export class BuildView {
  constructor(store, build, legacy = false) { this.store = store; this.build = build; this.legacy = !!legacy; }
  name(path) { return this.legacy ? path : inBuild(this.build, path); }
  has(form, path) { return this.store().has(form, this.name(path)); }
  get(form, path) { return this.store().get(form, this.name(path)); }
  put(form, path, bytes) { return this.store().put(form, this.name(path), bytes); }
  drop(form, path) { return this.store().drop(form, this.name(path)); }
  remove(form, path) { return this.store().remove(form, this.name(path)); }
}

/**
 * A failure of one of the frame's stores, readable by the error reports and the app (error-reports.js classify, and
 * web/api/errors.js toTajweedError read `qlReport`): stage `storage`, reason `quota` for a full store
 * (QuotaExceededError), else `reason` (read or write), and error_code `call`, the call that failed (opfs_put,
 * idb_write, ...). The error keeps its name and message; one tagged already keeps its tag (the innermost call names it).
 * Returns the error to throw.
 */
export function storeFailure(e, call, reason = 'write') {
  if (e && typeof e === 'object' && e.qlReport) return e;
  const tag = { stage: 'storage', reason: e && e.name === 'QuotaExceededError' ? 'quota' : reason, error_code: call };
  if (e && typeof e === 'object') {
    try { e.qlReport = tag; } catch (_) { /* a frozen error: wrapped below */ }
    if (e.qlReport === tag) return e;
  }
  const w = new Error(e && e.message ? String(e.message) : String(e));
  w.name = e && typeof e.name === 'string' ? e.name : 'Error';
  w.cause = e;
  w.qlReport = tag;
  return w;
}

const told = (store, e) => { if (typeof store.onFailure === 'function') { try { store.onFailure(e); } catch (_) { /* never in the way */ } } };

class Growing {
  constructor() { this.a = new Uint8Array(1 << 16); this.n = 0; }
  write(off, b) {
    if (off + b.length > this.a.length) { const c = new Uint8Array(Math.max(2 * this.a.length, off + b.length)); c.set(this.a.subarray(0, this.n)); this.a = c; }
    this.a.set(b, off);
    this.n = Math.max(this.n, off + b.length);
  }
  bytes() { return this.a.slice(0, this.n); }
}

// A file the Core writes into the memory store, in blocks of CHUNK bytes, kept so once committed (the last block
// trimmed): a 66 MB device form costs 66 MB. (4.0.2's doubling buffer and the trimmed copy made at its commit held up
// to three times the file at once: on iOS, where the memory store is the fallback, too much beside the engine.)
const CHUNK = 1 << 20;
class Chunked {
  constructor() { this.chunks = []; this.length = 0; }
  write(off, b) {
    for (let i = 0; i < b.length;) {
      const at = off + i, c = Math.floor(at / CHUNK), o = at % CHUNK, n = Math.min(b.length - i, CHUNK - o);
      while (this.chunks.length <= c) this.chunks.push(null);
      if (!this.chunks[c]) this.chunks[c] = new Uint8Array(CHUNK);
      this.chunks[c].set(b.subarray(i, i + n), o);
      i += n;
    }
    this.length = Math.max(this.length, off + b.length);
  }
  /** Committed: no block past the length, and the last one cut to it. */
  done() {
    const n = Math.ceil(this.length / CHUNK);
    this.chunks.length = n;
    for (let c = 0; c < n; c++) if (!this.chunks[c]) this.chunks[c] = new Uint8Array(CHUNK);
    if (n && this.length % CHUNK) this.chunks[n - 1] = this.chunks[n - 1].slice(0, this.length % CHUNK);
    return this;
  }
  read(off, dst) {
    for (let i = 0; i < dst.length;) {
      const at = off + i, c = Math.floor(at / CHUNK), o = at % CHUNK, n = Math.min(dst.length - i, CHUNK - o);
      dst.set(this.chunks[c].subarray(o, o + n), i);
      i += n;
    }
  }
  bytes() { const out = new Uint8Array(this.length); this.chunks.forEach((b, c) => out.set(b, c * CHUNK)); return out; }
}

/** Files in memory, for one page load (and the tests). onCommit(form, path, bytes) hears of every commit. */
export class MemoryFiles {
  constructor({ onCommit = null } = {}) { this.files = new Map(); this.parts = new Map(); this.onCommit = onCommit; this.kind = 'memory'; }
  size(form, path) { const f = this.files.get(keyOf(form, path)); return f ? f.length : -1; }
  read(form, path, off, dst) {
    const f = this.files.get(keyOf(form, path));
    if (!f || off + dst.length > f.length) return false;
    if (f instanceof Chunked) f.read(off, dst);
    else dst.set(f.subarray(off, off + dst.length));
    return true;
  }
  write(form, path, off, bytes) {
    const k = keyOf(form, path);
    if (!this.parts.has(k) || off === 0) this.parts.set(k, new Chunked());
    this.parts.get(k).write(off, bytes);
    return true;
  }
  commit(form, path) {
    const k = keyOf(form, path), p = this.parts.get(k);
    if (!p) return false;
    this.parts.delete(k);
    this.files.set(k, p.done());
    if (this.onCommit) this.onCommit(form, path, p.bytes());
    return true;
  }
  remove(form, path) {
    if (path === null) { // every device-form file and partial write (a verified stop, 15.3)
      for (const k of [...this.files.keys()]) if (k.startsWith(`${QLC.FORM_DEVICE}\n`)) this.files.delete(k);
      this.parts.clear();
      return true;
    }
    this.files.delete(keyOf(form, path));
    this.parts.delete(keyOf(form, path));
    return true;
  }
  // the async side the controller uses
  async put(form, path, bytes) { this.files.set(keyOf(form, path), bytes); }
  async get(form, path) { const f = this.files.get(keyOf(form, path)); return f instanceof Chunked ? f.bytes() : f || null; }
  async has(form, path) { return this.files.has(keyOf(form, path)); }
  async drop(form, path) { this.remove(form, path); }
  async list() { return [...this.files.keys()].map((k) => { const i = k.indexOf('\n'); return { form: Number(k.slice(0, i)), path: k.slice(i + 1), size: this.files.get(k).length }; }); }
  async clear(forms = [QLC.FORM_PLAIN, QLC.FORM_CDN, QLC.FORM_DEVICE]) { for (const k of [...this.files.keys()]) if (forms.includes(Number(k.split('\n')[0]))) this.files.delete(k); }
  async open() {}
  async close() {}
}

// Another page of the same site (its own frame and Worker, the same storage) holds every committed file's handle for
// the length of its Core call, and a sync access handle is exclusive: createSyncAccessHandle refuses the file meanwhile
// (NoModificationAllowedError; InvalidStateError in some engines). open() asks such a file again every BUSY_STEP_MS, up
// to BUSY_MS for the whole open, and names any it still could not take in `busy`.
const BUSY_MS = 5000, BUSY_STEP_MS = 50;
const lockedOut = (e) => !!e && (e.name === 'NoModificationAllowedError' || e.name === 'InvalidStateError');

/**
 * Files in the origin private file system (a dedicated Worker only: createSyncAccessHandle). A file counts once its
 * name is in the committed index (`index.json`, rewritten after each commit), so a write cut by a kill never counts.
 */
export class OpfsFiles {
  static async create(name = 'quranlab-sdk4') {
    let dir;
    try { dir = await (await globalThis.navigator.storage.getDirectory()).getDirectoryHandle(name, { create: true }); } catch (e) { throw storeFailure(e, 'opfs_probe_dir'); }
    const f = new OpfsFiles(dir);
    await f.probe();
    try {
      const h = await dir.getFileHandle('index.json');
      f.index = new Map(Object.entries(JSON.parse(await (await h.getFile()).text())));
    } catch (_) { f.index = new Map(); }
    return f;
  }
  constructor(dir) {
    this.dir = dir; this.index = new Map(); this.handles = new Map(); this.kind = 'opfs'; this._dirty = false; this.onFailure = null;
    // 4.1.0: what this page changed in the index since its last write (names set, names gone),
    // merged into the index on disk when it writes: another page of the site writes it too, and the last whole write
    // lost the other's files (or named files it had removed)
    this._set = new Map(); this._gone = new Set();
  }
  _indexSet(k, size) { this.index.set(k, size); this._set.set(k, size); this._gone.delete(k); this._dirty = true; }
  _indexGone(k) { this.index.delete(k); this._set.delete(k); this._gone.add(k); this._dirty = true; }
  _name(form, path) { return `${form}_${encodeURIComponent(path)}`; }

  /**
   * 4.0.2: whether this browser's OPFS works here, on a file of this store's own (a name no other page uses, gone
   * after): a sync access handle (open, truncate, write, flush, size, read, close: the Core's files), a writable
   * (put() and the index) and getFile (get()). Throws the first failure, tagged with its step (opfs_probe_sync, ...).
   * WebKit on a backend without file handles answers NotSupportedError ("Backend does not support this operation"),
   * iOS UnknownError; Chrome before 108 has a sync access handle whose calls return promises.
   */
  async probe() {
    const n = `probe-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}.tmp`;
    const step = async (call, f) => { try { return await f(); } catch (e) { throw storeFailure(e, call); } };
    let h = null;
    try {
      const fh = await step('opfs_probe_file', () => this.dir.getFileHandle(n, { create: true }));
      h = await step('opfs_probe_sync', () => fh.createSyncAccessHandle());
      await step('opfs_probe_sync_io', () => {
        const b = new Uint8Array([113, 108]), r = new Uint8Array(2);
        h.truncate(0);
        const wrote = h.write(b, { at: 0 });
        h.flush();
        const size = h.getSize(), got = h.read(r, { at: 0 });
        if (wrote !== 2 || size !== 2 || got !== 2 || r[0] !== 113 || r[1] !== 108) throw new Error('the sync access handle did not read back what it wrote');
        const x = h;
        h = null;
        x.close();
      });
      await step('opfs_probe_writable', async () => { const w = await fh.createWritable(); await w.write(new Uint8Array([1])); await w.close(); });
      await step('opfs_probe_read', async () => { if ((await (await fh.getFile()).arrayBuffer()).byteLength !== 1) throw new Error('getFile did not read back what was written'); });
    } finally {
      if (h) { try { h.close(); } catch (_) { /* closed */ } }
      await Promise.resolve().then(() => this.dir.removeEntry(n)).catch(() => {});
    }
  }

  async _handle(form, path, write) {
    const n = this._name(form, path);
    if (this.handles.has(n)) return this.handles.get(n);
    try {
      const fh = await this.dir.getFileHandle(n, { create: write });
      const h = await fh.createSyncAccessHandle();
      this.handles.set(n, h);
      return h;
    } catch (e) { throw storeFailure(e, 'opfs_open', write ? 'write' : 'read'); }
  }

  // 4.0.2: `op` asked again while another page of the site holds the file (BUSY_MS, as open()); its failure tagged
  async _busy(call, reason, op) {
    const until = Date.now() + BUSY_MS;
    for (;;) {
      try { return await op(); } catch (e) {
        if (!lockedOut(e) || Date.now() >= until) throw storeFailure(e, call, reason);
        await new Promise((r) => setTimeout(r, BUSY_STEP_MS));
      }
    }
  }
  /** Open sync handles for every committed file, and for `writes` ([form, path]) to be written. Before a Core call.
   * A file another page of the site holds is waited for (BUSY_MS); one still held after that is named in `busy`.
   * `only` (4.1.0): the committed files the call may read, by name (one build's), so a call takes no handle of another
   * build's files (each costs time, and locks the file against another page of the site). */
  async open(writes = [], only = null) {
    this.busy = [];
    const until = Date.now() + BUSY_MS;
    const take = async (form, path, write) => {
      for (;;) {
        try { return await this._handle(form, path, write); } catch (e) {
          if (!lockedOut(e) || Date.now() >= until) { if (lockedOut(e)) this.busy.push(this._name(form, path)); throw e; }
          await new Promise((r) => setTimeout(r, BUSY_STEP_MS));
        }
      }
    };
    for (const k of this.index.keys()) {
      const i = k.indexOf('\n'), path = k.slice(i + 1);
      if (typeof only === 'function' && !only(path)) continue;
      await take(Number(k.slice(0, i)), path, false).catch(() => {});
    }
    for (const [form, path] of writes) await take(form, path, true);
  }
  /** Close every handle and write the index. After a Core call. */
  async close() {
    for (const h of this.handles.values()) { try { h.flush(); h.close(); } catch (_) { /* closed */ } }
    this.handles.clear();
    // the index is this store's record for the next page load: one that cannot be written fails no call (this page
    // load counts its files from memory); it is said, and written at the next close (4.0.2's raw failure here,
    // from the `finally` after an install, replaced the call's own outcome)
    if (this._dirty) {
      try { await this._writeIndex(); } catch (e) { told(this, storeFailure(e, 'opfs_index')); }
    }
    for (const n of this._doomed || []) await this.dir.removeEntry(n).catch(() => {});
    this._doomed = [];
  }
  // the index written merged: the one on disk with this page's changes since its last write on top, under an exclusive
  // Web Lock where there is one (so two pages of the site never interleave); this page then counts the merged index
  async _writeIndex() {
    const write = async () => {
      let disk = null;
      try { disk = new Map(Object.entries(JSON.parse(await (await (await this.dir.getFileHandle('index.json')).getFile()).text()))); } catch (_) { disk = null; }
      const merged = disk || new Map(this.index);
      if (disk) { for (const k of this._gone) merged.delete(k); for (const [k, v] of this._set) merged.set(k, v); }
      const h = await (await this.dir.getFileHandle('index.json', { create: true })).createWritable();
      await h.write(JSON.stringify(Object.fromEntries(merged)));
      await h.close();
      this.index = merged;
      this._set.clear(); this._gone.clear();
      this._dirty = false;
    };
    const L = globalThis.navigator && globalThis.navigator.locks;
    if (L && typeof L.request === 'function') await L.request(`quranlab-sdk4-index:${this.dir.name || ''}`, write);
    else await write();
  }
  size(form, path) { const s = this.index.get(keyOf(form, path)); return s === undefined ? -1 : s; }
  // the Core's calls: a failure is thrown tagged, and the Core's guard keeps it as the cause of its status (core.js)
  read(form, path, off, dst) {
    const h = this.handles.get(this._name(form, path));
    if (!h) return false;
    try { return h.read(dst, { at: off }) === dst.length; } catch (e) { throw storeFailure(e, 'opfs_read', 'read'); }
  }
  write(form, path, off, bytes) {
    const h = this.handles.get(this._name(form, path));
    if (!h) return false;
    try {
      if (off === 0) { h.truncate(0); this._indexGone(keyOf(form, path)); }
      return h.write(bytes, { at: off }) === bytes.length;
    } catch (e) { throw storeFailure(e, 'opfs_write'); }
  }
  commit(form, path) {
    const h = this.handles.get(this._name(form, path));
    if (!h) return false;
    try {
      h.flush();
      this._indexSet(keyOf(form, path), h.getSize());
    } catch (e) { throw storeFailure(e, 'opfs_commit'); }
    return true;
  }
  remove(form, path) {
    const doomed = path === null ? [...this.index.keys()].filter((k) => k.startsWith(`${QLC.FORM_DEVICE}\n`)) : [keyOf(form, path)];
    this._doomed = this._doomed || [];
    for (const k of doomed) {
      const i = k.indexOf('\n'), n = this._name(Number(k.slice(0, i)), k.slice(i + 1));
      this._indexGone(k);
      this._doomed.push(n);
    }
    this._dirty = true;
    return true;
  }
  async put(form, path, bytes) {
    const n = this._name(form, path);
    await this._busy('opfs_put', 'write', async () => {
      const w = await (await this.dir.getFileHandle(n, { create: true })).createWritable();
      try { await w.write(bytes); await w.close(); } catch (e) { await Promise.resolve().then(() => w.abort()).catch(() => {}); throw e; }
    });
    this._indexSet(keyOf(form, path), bytes.length);
    await this.close();
  }
  async get(form, path) {
    if (!this.index.has(keyOf(form, path))) return null;
    return this._busy('opfs_get', 'read', async () => new Uint8Array(await (await (await this.dir.getFileHandle(this._name(form, path))).getFile()).arrayBuffer()));
  }
  async has(form, path) { return this.index.has(keyOf(form, path)); }
  async drop(form, path) { this.remove(form, path); await this.close(); }
  async list() { return [...this.index.entries()].map(([k, size]) => { const i = k.indexOf('\n'); return { form: Number(k.slice(0, i)), path: k.slice(i + 1), size }; }); }
  async clear(forms = [QLC.FORM_PLAIN, QLC.FORM_CDN, QLC.FORM_DEVICE]) {
    for (const { form, path } of await this.list()) if (forms.includes(form)) this.remove(form, path);
    await this.close();
  }
}

/**
 * The best file store this runtime allows: OPFS in a browser Worker where its probe passes, else memory (the model is
 * then downloaded at every page load; the lease is still kept in IndexedDB). A memory store that stands in for OPFS
 * says why in `unavailable`: { error_code (opfs_absent: no OPFS in this runtime; else the probe that failed),
 * error_name } for the controller's silent report (storage/unavailable).
 */
export async function openFiles(name) {
  const g = globalThis;
  if (!(g.navigator && g.navigator.storage && typeof g.navigator.storage.getDirectory === 'function' &&
        typeof g.FileSystemFileHandle === 'function' && 'createSyncAccessHandle' in g.FileSystemFileHandle.prototype)) {
    return Object.assign(new MemoryFiles(), { unavailable: { error_code: 'opfs_absent' } });
  }
  try { return await OpfsFiles.create(name); } catch (e) {
    // storage blocked or refused (a private window, a browser whose OPFS fails): memory for this page load
    const t = (e && e.qlReport) || {};
    const named = e && typeof e.name === 'string' && e.name !== 'Error' ? { error_name: e.name } : {};
    return Object.assign(new MemoryFiles(), { unavailable: { ...named, error_code: t.error_code || 'opfs_open' } });
  }
}

// ---------------------------------------------------------------- KV: the state and the Core's journal

/** A synchronous key-value view (the 3.x platform client's `state`: get/set of JSON values) over a backend that
 * writes the dirty keys in one transaction on flush(). */
const kindOf = (backend) => (backend && typeof backend.kind === 'string' ? backend.kind : 'kv');

export class StateStore {
  constructor(backend, initial = new Map()) {
    this.backend = backend; this.m = initial; this.dirty = new Set(); this._q = Promise.resolve(); this.onFailure = null; this.loadFailed = null;
    this.writeBoundMs = null;
    this._writes = new Map(); // key -> { started, done } of the last write that carries it (done: true written, false failed)
    this._open = new Set(); // the writes started and not settled
    this._ifs = new Map(); // key -> the conditional writes of it still pending (a flush leaves the key for after them)
    this._next = null; // the write queued and not started: a flush adds its keys to it
    this._ver = new Map(); // key -> how many times set() changed it (a conditional write keeps its value only if none since)
  }
  // how long the queue waits for one write before the next starts (writeBoundMs when set): a transaction that never
  // ends (IndexedDB on iOS) no longer holds every write behind it. The write itself goes on: it fails, and its keys are
  // written again, only when it rejects
  _bound(p) {
    const ms = this.writeBoundMs;
    if (!Number.isFinite(ms) || ms <= 0) return p;
    let t = null;
    const late = new Promise((r) => { t = setTimeout(r, ms); if (t && typeof t.unref === 'function') t.unref(); });
    return Promise.race([Promise.resolve(p), late]).finally(() => clearTimeout(t));
  }
  // a write's own outcome, kept until it settles (idle() waits for these)
  _track(w) { this._open.add(w); w.then(() => this._open.delete(w), () => this._open.delete(w)); return w; }
  /** The last write that carries `k`: { started, done } (null when none). started: its turn in the queue came. */
  writeOf(k) { return this._writes.get(k) || null; }
  /** Every write started so far settled (written or failed), however long it took. */
  async idle() { while (this._open.size) await Promise.all([...this._open].map((w) => w.catch(() => {}))); }
  /** 4.0.2: a backend that cannot be read opens as nothing kept (a first visit), said in `loadFailed`. */
  static async open(backend) {
    try { return new StateStore(backend, await backend.load()); } catch (e) {
      const s = new StateStore(backend, new Map());
      s.loadFailed = storeFailure(e, `${kindOf(backend)}_load`, 'read');
      return s;
    }
  }
  get(k) { return this.m.has(k) ? structuredClone(this.m.get(k)) : null; }
  set(k, v) { if (v === null || v === undefined) this.m.delete(k); else this.m.set(k, structuredClone(v)); this._ver.set(k, (this._ver.get(k) || 0) + 1); this.dirty.add(k); this._soon(); }
  _soon() { if (!this._timer) this._timer = setTimeout(() => { this._timer = null; this.flush().catch(() => {}); }, 0); }
  /**
   * Write every change since the last flush in one transaction. Never rejects (4.0.2): the state is this page's, in
   * `m`; a write that failed is said (onFailure) and its keys are written again with the next flush. (4.0.2: one
   * failed write failed every later flush, and a call that awaited one, a take's start, answered engine_failed.)
   */
  flush() {
    // (a key with a conditional write still pending stays dirty for after it: a plain write never overtakes it)
    const keys = [...this.dirty].filter((k) => !this._ifs.has(k));
    for (const k of keys) this.dirty.delete(k);
    if (!keys.length) return this._q;
    // (a write queued and not started yet takes these keys too: the queue never grows behind a store that does not
    // answer, and a write waits for at most the one running ahead of it)
    const next = this._next;
    if (next) { for (const k of keys) { next.keys.add(k); this._writes.set(k, next.rec); } return next.q; }
    let begin = null, settle = null;
    const started = new Promise((r) => { begin = r; });
    const done = new Promise((r) => { settle = r; });
    const step = { keys: new Set(keys), rec: { started, done }, q: null };
    for (const k of keys) this._writes.set(k, step.rec);
    this._next = step;
    step.q = this._q = this._q.then(() => {
      if (this._next === step) this._next = null;
      begin();
      const put = [...step.keys].map((k) => [k, this.m.has(k) ? this.m.get(k) : null]);
      const w = this._track(Promise.resolve().then(() => this.backend.write(put)));
      w.then(() => settle(true), (e) => {
        for (const k of step.keys) this.dirty.add(k);
        told(this, storeFailure(e, `${kindOf(this.backend)}_write`));
        settle(false);
      });
      return this._bound(done);
    });
    return step.q;
  }
  async clear(prefix) { for (const k of [...this.m.keys()]) if (k.startsWith(prefix)) this.set(k, null); await this.flush(); }

  /**
   * 4.0.2: one record written only when `write(stored)` says so, `stored` read from the backend in the same atomic step
   * (IndexedDB: one readwrite transaction, so the frames of one origin, in other tabs, cannot interleave). After the
   * writes queued before it. Resolves true when it was written (this view then holds it too).
   */
  writeIf(k, v, write) {
    const val = structuredClone(v);
    const v0 = this._ver.get(k) || 0;
    this._ifs.set(k, (this._ifs.get(k) || 0) + 1);
    let res = null, rej = null;
    const p = new Promise((a, b) => { res = a; rej = b; });
    // (the caller waits for its outcome however long it takes; the queue, at most the bound. The plain write queued
    // before it takes no more keys; a key already in it is written with the value it holds when that write starts)
    this._next = null;
    this._q = this._q.then(() => {
      const w = this._track((async () => {
        let ok;
        try {
          if (typeof this.backend.writeIf === 'function') ok = await this.backend.writeIf(k, val, write);
          else { const all = await this.backend.load(); ok = !!write(all.has(k) ? all.get(k) : null); if (ok) await this.backend.write([[k, val]]); }
        } catch (e) { throw storeFailure(e, `${kindOf(this.backend)}_write_if`); }
        // (a value set() gave the key since this write was asked stays this view's, and is written after it)
        if (ok && (this._ver.get(k) || 0) === v0) { this.m.set(k, structuredClone(val)); this.dirty.delete(k); }
        return ok;
      })());
      w.then(res, rej);
      return this._bound(w).catch(() => {});
    });
    const after = () => {
      const n = (this._ifs.get(k) || 1) - 1;
      if (n > 0) this._ifs.set(k, n); else this._ifs.delete(k);
      if (this.dirty.has(k)) this._soon();
    };
    p.then(after, after);
    return p;
  }
}

export class MemoryKV {
  constructor(m = new Map()) { this.m = m; this.writes = 0; }
  async load() { return new Map([...this.m].map(([k, v]) => [k, structuredClone(v)])); }
  async write(entries) { this.writes++; for (const [k, v] of entries) { if (v === null) this.m.delete(k); else this.m.set(k, structuredClone(v)); } }
  async writeIf(k, v, write) {
    if (!write(this.m.has(k) ? structuredClone(this.m.get(k)) : null)) return false;
    this.writes++;
    this.m.set(k, structuredClone(v));
    return true;
  }
}

export class IndexedDbKV {
  static async open(name = 'quranlab-sdk4') {
    const db = await new Promise((res, rej) => {
      const r = globalThis.indexedDB.open(name, 1);
      r.onupgradeneeded = () => r.result.createObjectStore('kv');
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    return new IndexedDbKV(db);
  }
  constructor(db) { this.db = db; this.kind = 'idb'; }
  load() {
    return new Promise((res, rej) => {
      const out = new Map();
      const t = this.db.transaction('kv', 'readonly');
      const c = t.objectStore('kv').openCursor();
      c.onsuccess = () => { const x = c.result; if (x) { out.set(x.key, x.value); x.continue(); } else res(out); };
      c.onerror = () => rej(c.error);
    });
  }
  write(entries) {
    return new Promise((res, rej) => {
      const t = this.db.transaction('kv', 'readwrite');
      const s = t.objectStore('kv');
      for (const [k, v] of entries) { if (v === null) s.delete(k); else s.put(v, k); }
      t.oncomplete = () => res();
      t.onerror = () => rej(t.error);
      t.onabort = () => rej(t.error);
    });
  }
  /** 4.0.2: read, decide (`write(stored)`) and put in ONE readwrite transaction: atomic across the frames of one origin. */
  writeIf(k, v, write) {
    return new Promise((res, rej) => {
      const t = this.db.transaction('kv', 'readwrite');
      const s = t.objectStore('kv');
      let ok = false;
      const g = s.get(k);
      g.onsuccess = () => {
        try { ok = !!write(g.result === undefined ? null : g.result); } catch (_) { ok = false; }
        if (ok) s.put(v, k);
      };
      t.oncomplete = () => res(ok);
      t.onerror = () => rej(t.error);
      t.onabort = () => rej(t.error);
    });
  }
}

/** IndexedDB where the browser allows it, else memory (the page load only; `unavailable` says why, as openFiles). */
export async function openKV(name) {
  if (!globalThis.indexedDB) return Object.assign(new MemoryKV(), { unavailable: { error_code: 'idb_absent' } });
  try { return await IndexedDbKV.open(name); } catch (e) {
    const named = e && typeof e.name === 'string' && e.name !== 'Error' ? { error_name: e.name } : {};
    return Object.assign(new MemoryKV(), { unavailable: { ...named, error_code: 'idb_open' } });
  }
}

/**
 * The Core's own files (QLC_FORM_CORE: the recited journal) live in the KV as `core:<name>`: the Core writes one
 * whole and commits it, and the commit is one KV transaction. Wraps a file store so the Core sees one table.
 * 4.1.0: the model's files the Core reads and writes (plain, CDN and device forms) are the build's the controller names
 * before each Core call (at): the Core asks by decoded path, the store holds `<build>/<decoded path>`. The journal is
 * the Core's, of no build. A removal of every device form (a verified stop: path null) is every build's.
 */
export class WithCoreFiles {
  constructor(files, state) { this.f = files; this.state = state; this.parts = new Map(); this.build = null; this.legacy = false; }
  /** The build whose files the next Core call reads and writes; `legacy`: one a 4.0.x SDK stored by decoded path. */
  at(build, legacy = false) { this.build = build || null; this.legacy = !!legacy; return this; }
  _n(path) { return this.build && !this.legacy && path !== null ? inBuild(this.build, path) : path; }
  _core(form) { return form === QLC.FORM_CORE; }
  size(form, path) {
    if (!this._core(form)) return this.f.size(form, this._n(path));
    const v = this.state.get(`core:${path}`);
    return v ? v.length : -1;
  }
  read(form, path, off, dst) {
    if (!this._core(form)) return this.f.read(form, this._n(path), off, dst);
    const v = this.state.m.get(`core:${path}`);
    if (!v || off + dst.length > v.length) return false;
    dst.set(v.subarray(off, off + dst.length));
    return true;
  }
  write(form, path, off, b) {
    if (!this._core(form)) return this.f.write(form, this._n(path), off, b);
    if (!this.parts.has(path) || off === 0) this.parts.set(path, new Growing());
    this.parts.get(path).write(off, b);
    return true;
  }
  commit(form, path) {
    if (!this._core(form)) return this.f.commit(form, this._n(path));
    const p = this.parts.get(path);
    if (!p) return false;
    this.parts.delete(path);
    this.state.set(`core:${path}`, p.bytes());
    return true;
  }
  remove(form, path) {
    if (!this._core(form)) return this.f.remove(form, this._n(path));
    this.state.set(`core:${path}`, null);
    return true;
  }
}
