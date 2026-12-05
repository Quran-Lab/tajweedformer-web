// Two hosts for one model file: the decide of 35.6, a pure
// function of the events the SDK feeds it, with no I/O and no clock of its own, and the switch of 35.2.
//
// SplitDecide is a line-for-line port of the reference (tools/split40.py `Split`): where 35.5's prose and the reference
// differ, the reference and its vectors decide (vectors/split_40.json, replayed by test/v4/split_decide.test.mjs). Every
// number is an integer: `t` in ms of one monotonic clock of the process, sizes in bytes, rates in bytes a second, ratios
// times 100; a division rounds down (the reference's `//` on numbers that are never negative).
//
// The transport side (what each action does on the SDK's real requests) is the controller's (sdk4/frame/split-file.js).
import { hostAllowed, asciiLower, CONN_TYPES, connTypeOf } from './endpoints.js';

/** 35.6: the connection types a P and the process's memory are kept per (never a network's name), and a browser's. */
export { CONN_TYPES, connTypeOf };

/** 35.4. A test build may set each (SplitDecide's `constants`); a released build may not. */
export const SPLIT = Object.freeze({
  TICK_MS: 500, // the SDK calls tick at least this often while the split file downloads
  WARMUP_MS: 2000, // after a request's status, its first bytes are not judged (slow start)
  WINDOW_MS: 3000, // a rate is the bytes of the last 3 s
  ETA_MIN_MS: 12000, // a file that still needs this long at the rate measured is slow
  LEFT_MIN: 4 << 20, // and has at least 4 MiB left
  STALL_MS: 2000, // no byte for this long, after the warm-up, is a stall
  FLOOR_BPS: 64000, // 34.5's floor: under it the transfer is cut and moved, not split
  GAIN_MIN_X100: 130, // both hosts together at 1.3 times the first alone or more: the server was the limit
  STEAL_MIN: 2 << 20, // a remainder under 2 MiB is left to finish
  STEAL_ETA_MIN_MS: 4000, // and one that finishes within 4 s at its own rate
  MAX_STEALS: 2, // per file
  MAX_HOSTS: 2, // at once per file
  MAX_HOST_CHANGES: 3, // per file: each new B and each cut to another host
  ALIGN: 65536, // split and steal points are multiples of 64 KiB
  PHONE_BOUND_MS: 1800000, // a phone-bound verdict holds probes off on that connection type for 30 min
});
/** 35.9 `gain`: 6 counts of the verdicts by ratio (x100): under each bound, and the last and over. */
export const GAIN_BUCKETS_X100 = Object.freeze([110, 130, 150, 200, 400]);

export function gainBucket(ratioX100) {
  for (let i = 0; i < GAIN_BUCKETS_X100.length; i++) if (ratioX100 < GAIN_BUCKETS_X100[i]) return i;
  return GAIN_BUCKETS_X100.length;
}

// a * b / c rounded down, exact past 2^53 (a range's rate can be large over a short time)
function muldiv(a, b, c) {
  const p = a * b;
  if (Number.isSafeInteger(p)) return Math.floor(p / c);
  return Number((BigInt(a) * BigInt(b)) / BigInt(c));
}

class Req {
  constructor(id, host, lo, stop, kind, t, statusT = null) {
    this.id = id; this.host = host; this.lo = lo; this.stop = stop; this.pos = lo; this.kind = kind;
    this.statusT = statusT;
    this.lastT = statusT === null ? t : statusT;
    this.state = 'running';
    this.samples = [];
    this.endT = null;
  }
}

/**
 * 35.6, one model file of `size` bytes. `order`: the models order in force for it (28.3: P first, then the list).
 * `shareOn`: this download is in the switch's share (35.2); otherwise everything is counted and nothing is started.
 * `memory`: the process's { winner: { conn: host }, phone_bound_until: { conn: ms }, bad: [hosts] }, read and changed
 * in place. `conn`: the connection type.
 */
export class SplitDecide {
  constructor({ size, order, noHelper = [], shareOn = true, memory = null, conn = 'cellular', constants = null }) {
    this.C = constants ? { ...SPLIT, ...constants } : SPLIT;
    this.S = size;
    this.order = [...order];
    this.noHelper = new Set(noHelper);
    this.on = shareOn;
    this.mem = memory || {};
    if (!this.mem.winner) this.mem.winner = {};
    if (!this.mem.phone_bound_until) this.mem.phone_bound_until = {};
    if (!this.mem.bad) this.mem.bad = [];
    this.conn = conn;
    this.reqs = new Map();
    this.main = null; // the id of the range that is the file's only transfer, in phase single
    this.probe = null; // the id of the second host's first range, in phase split
    this.phase = 'single'; // single, split, verify, done, over
    this.hostCum = new Map();
    this.hostSamples = new Map();
    this.out = new Map(); // host -> why it may not help this file (unreachable, held, slow, ignored, bad)
    this.changes = 0;
    this.steals = 0;
    this.verdict = null; // null, server_bound, phone_bound
    this.aBefore = 0;
    this.would = false;
    this.pending = []; // [lo, end] pieces nobody is fetching
    this.pieces = []; // [lo, end, host] written
    this.verifyQ = [];
    this.verifyHost = null;
    this.verifyBad = new Set();
    this.waiting = null; // the id of a finished range whose host waits to steal (35.5 item 6)
    this.n = 0;
  }

  // ---------- helpers ----------
  _id() { this.n += 1; return `s${this.n}`; }
  _running() { return [...this.reqs.values()].filter((r) => r.state === 'running'); }
  _alignDown(x) { return x - (x % this.C.ALIGN); }
  _alignUp(x) { const r = x % this.C.ALIGN; return r === 0 ? x : x + this.C.ALIGN - r; }

  /** bytes a second on `host` over the last WINDOW_MS, from the newest sample at or before t - WINDOW_MS that is not
   * older than `since`; null without one */
  _rateHost(host, t, since) {
    let best = null;
    for (const s of this.hostSamples.get(host) || []) if (since <= s[0] && s[0] <= t - this.C.WINDOW_MS) best = s;
    if (best === null) return null;
    return Math.floor(((this.hostCum.get(host) || 0) - best[1]) * 1000 / Math.max(1, t - best[0]));
  }

  /** the same for one request; without a window yet, its average since its status */
  _rateReq(r, t) {
    let best = null;
    for (const s of r.samples) if (r.statusT + this.C.WARMUP_MS <= s[0] && s[0] <= t - this.C.WINDOW_MS) best = s;
    if (best !== null) return Math.floor((r.pos - best[1]) * 1000 / Math.max(1, t - best[0]));
    return Math.floor((r.pos - r.lo) * 1000 / Math.max(1, t - r.statusT));
  }

  _pick(t, avoid) {
    const cands = [];
    const w = this.mem.winner[this.conn];
    if (w && this.order.includes(w)) cands.push(w);
    for (const h of this.order) if (!cands.includes(h)) cands.push(h);
    const busy = new Set(this._running().map((r) => r.host));
    for (const h of cands) {
      if (avoid.has(h) || busy.has(h) || this.noHelper.has(h) || this.out.has(h) || this.mem.bad.includes(h)) continue;
      return h;
    }
    return null;
  }

  _start(acts, t, host, lo, end, kind) {
    const id = this._id();
    this.reqs.set(id, new Req(id, host, lo, end, kind, t));
    acts.push(['start', id, host, lo, end]);
    return id;
  }

  _cut(acts, r, at) { r.stop = at; acts.push(['cut', r.id, at]); }
  _count(acts, field, host, n = 1) { acts.push(['count', field, host, n]); }
  _setOut(host, why) { if (!this.out.has(host)) this.out.set(host, why); }

  // ---------- the events ----------
  /** One event of 35.6 (`[kind, t, ...]`): the actions the SDK does, in order. */
  event(ev) {
    const kind = ev[0], t = ev[1];
    const acts = [];
    if ((this.phase === 'done' || this.phase === 'over') && kind !== 'hash') return acts;
    const f = this[`_ev_${kind}`];
    if (typeof f !== 'function') throw new Error(`split: no event ${kind}`);
    f.call(this, acts, t, ...ev.slice(2));
    return acts;
  }

  /** the file's own request (no Range, or 16.2's `bytes=lo-`) was taken on `host` at t */
  _ev_main(acts, t, id, host, lo) {
    this.reqs.set(id, new Req(id, host, lo, this.S, 'main', t, t));
    this.main = id;
    this.phase = 'single';
  }

  /** a range the SDK sent for a `resume` action (16.2's pause and host) was taken at t */
  _ev_req(acts, t, id, host, lo, end) {
    this.reqs.set(id, new Req(id, host, lo, end, 'resume', t, t));
    if (!this._running().some((r) => r.id !== id)) { this.main = id; this.phase = 'single'; }
  }

  /** the SDK found `host` unreachable for this download, or held by 28.11 for this path */
  _ev_host_out(acts, t, host, why) { this._setOut(host, why); }

  _ev_lane(acts, t, host, n) { this.hostCum.set(host, (this.hostCum.get(host) || 0) + n); }

  _ev_bytes(acts, t, id, n) {
    const r = this.reqs.get(id);
    if (!r) return;
    r.pos += n;
    r.lastT = t;
    this.hostCum.set(r.host, (this.hostCum.get(r.host) || 0) + n);
  }

  _ev_status(acts, t, id, kind) {
    const r = this.reqs.get(id);
    if (kind === 'taken') { r.statusT = t; r.lastT = t; return; }
    r.state = 'failed';
    if (kind === 'refusal') { acts.push(['refused']); this.phase = 'over'; return; }
    this._setOut(r.host, kind === 'ignored' ? 'ignored' : kind === 'slow_down' ? 'held' : 'unreachable');
    this._lost(acts, t, r, r.lo);
  }

  /** 35.5 item 6: a range cut at its byte for slowness (a stall, or under the floor); what is left goes back */
  _drop(acts, t, r) {
    this._setOut(r.host, 'slow');
    this._count(acts, 'slow_switches', r.host);
    r.state = 'dropped';
    const end = r.stop;
    this._cut(acts, r, r.pos);
    this._lost(acts, t, r, r.pos, end);
  }

  /** a range of ours ended before its stop: what is left, from `frm` to `end` (its stop), goes back */
  _lost(acts, t, r, frm, end = null) {
    if (r.pos > r.lo) this.pieces.push([r.lo, r.pos, r.host]);
    const lo = Math.max(frm, r.pos);
    end = end === null ? r.stop : end;
    if (lo >= end) return;
    if (this.phase === 'split' && r.id === this.probe) {
      const m = this.reqs.get(this.main);
      if (m && m.state === 'running' && lo === m.stop) {
        // nothing of the tail was written by the second host: the first goes on to its end
        this._cut(acts, m, end);
        this.phase = 'single';
        this.probe = null;
        this.verdict = null;
        return;
      }
      if (m && m.state === 'running' && this.changes < this.C.MAX_HOST_CHANGES) {
        const h = this._pick(t, new Set([r.host]));
        if (h !== null) {
          this.changes += 1;
          this.probe = this._start(acts, t, h, lo, end, 'probe');
          this._count(acts, 'probes', h);
          return;
        }
      }
    }
    this.pending.push([lo, end]);
    this._reassign(acts, t);
  }

  _reassign(acts, t) {
    if (!this.pending.length) return;
    const w = this.waiting ? this.reqs.get(this.waiting) : null;
    if (w && !this._running().some((r) => r.host === w.host)) {
      // a host that finished its range and waits to steal takes what went back
      this.waiting = null;
      const [lo, end] = this.pending.shift();
      this._start(acts, t, w.host, lo, end, 'move');
      return;
    }
    if (this._running().length) return; // the host that finishes next takes it (35.5 item 9)
    const [lo, end] = this.pending.shift();
    acts.push(['resume', lo, end]);
  }

  _ev_end(acts, t, id, how) {
    const r = this.reqs.get(id);
    if (!r || r.state !== 'running') return;
    if (how === 'cancelled') { r.state = 'cancelled'; this.phase = 'over'; return; }
    if (how === 'broken' || (r.pos < r.stop && this.phase !== 'verify')) {
      // (a range that ended short without saying broken is broken)
      r.state = 'failed';
      this._setOut(r.host, 'unreachable');
      this._lost(acts, t, r, r.pos);
      return;
    }
    r.state = 'done';
    r.endT = t;
    if (r.pos > r.lo) this.pieces.push([r.lo, r.pos, r.host]);
    if (this.phase === 'verify') { this._verifyNext(acts, t); return; }
    if (this.phase === 'split' && id === this.probe && this.verdict === null) this._verdict(acts, t, true);
    if (r.kind === 'move' && !this._running().length && !this.pending.length) acts.push(['p', r.host]);
    if (this.pending.length) {
      const [lo, end] = this.pending.shift();
      this._start(acts, t, r.host, lo, end, 'move');
      return;
    }
    this._steal(acts, t, r);
  }

  _steal(acts, t, fin) {
    this.waiting = null;
    const others = this._running().filter((o) => o.host !== fin.host);
    if (!others.length || this.verdict === 'phone_bound' || this.steals >= this.C.MAX_STEALS) return;
    const o = others[0];
    const left = o.stop - o.pos;
    if (left < this.C.STEAL_MIN) return;
    if (o.statusT === null || t < o.statusT + this.C.WARMUP_MS) {
      // 35.5 item 6: a range without its status, or still in its warm-up, has no rate that says anything; the finished
      // host waits, and the steal is decided at the first tick after the warm-up
      this.waiting = fin.id;
      return;
    }
    const rs = this._rateReq(o, t);
    if (rs > 0 && left * 1000 < this.C.STEAL_ETA_MIN_MS * rs) return;
    const rf = this._rateReq(fin, fin.endT !== null ? fin.endT : t);
    let y;
    if (rs < this.C.FLOOR_BPS) y = o.pos;
    else {
      const x = muldiv(left, rf, rf + rs);
      y = this._alignUp(o.stop - x);
      if (y <= o.pos) y = o.pos;
      if (o.stop - y < this.C.ALIGN) return;
    }
    const end = o.stop;
    this._cut(acts, o, y);
    if (y === o.pos) this._count(acts, 'slow_switches', o.host);
    this.steals += 1;
    this._start(acts, t, fin.host, y, end, 'steal');
  }

  _verdict(acts, t, endOfProbe = false) {
    const p = this.reqs.get(this.probe);
    const a = this.reqs.get(this.main);
    let ra, rb;
    if (endOfProbe) {
      rb = Math.floor((p.pos - p.lo) * 1000 / Math.max(1, t - p.statusT));
      ra = this._rateHost(a.host, t, a.statusT + this.C.WARMUP_MS);
      if (ra === null) ra = Math.floor((a.pos - a.lo) * 1000 / Math.max(1, t - a.statusT));
    } else {
      const since = p.statusT + this.C.WARMUP_MS;
      ra = this._rateHost(a.host, t, since) || 0;
      rb = this._rateHost(p.host, t, since) || 0;
    }
    const ratio = Math.min(9999, Math.floor((ra + rb) * 100 / Math.max(1, this.aBefore)));
    this._count(acts, 'gain', a.host, gainBucket(ratio));
    if (ratio >= this.C.GAIN_MIN_X100) {
      this.verdict = 'server_bound';
      const faster = rb > ra ? p.host : a.host;
      this.mem.winner[this.conn] = faster;
      acts.push(['verdict', 'server_bound', ratio]);
      acts.push(['p', faster]);
    } else {
      this.verdict = 'phone_bound';
      this.mem.phone_bound_until[this.conn] = t + this.C.PHONE_BOUND_MS;
      acts.push(['verdict', 'phone_bound', ratio]);
    }
  }

  _ev_tick(acts, t) {
    const keep = (s) => { while (s.length > 2 && s[1][0] <= t - this.C.WINDOW_MS - this.C.TICK_MS) s.shift(); };
    for (const [h, cum] of this.hostCum) {
      if (!this.hostSamples.has(h)) this.hostSamples.set(h, []);
      const s = this.hostSamples.get(h);
      s.push([t, cum]);
      keep(s); // what a window can still need
    }
    for (const r of this._running()) {
      if (r.statusT !== null) { r.samples.push([t, r.pos]); keep(r.samples); }
    }
    if (this.phase === 'single') this._trigger(acts, t);
    else if (this.phase === 'split') {
      const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
      for (const r of this._running().sort(byId)) {
        if (r.statusT !== null && t >= r.statusT + this.C.WARMUP_MS && t - r.lastT >= this.C.STALL_MS
            && r.pos < r.stop && this._running().some((o) => o.id !== r.id)) this._drop(acts, t, r);
      }
      const p = this.probe ? this.reqs.get(this.probe) : null;
      if (this.phase === 'split' && p && p.state === 'running' && p.statusT !== null && this.verdict === null
          && t >= p.statusT + this.C.WARMUP_MS + this.C.WINDOW_MS) this._verdict(acts, t);
      this._reassign(acts, t);
      const w = this.waiting ? this.reqs.get(this.waiting) : null;
      if (this.phase === 'split' && w && !this._running().some((r) => r.host === w.host)) this._steal(acts, t, w);
    }
  }

  _trigger(acts, t) {
    const m = this.reqs.get(this.main);
    if (!m || m.state !== 'running' || m.statusT === null) return;
    const left = this.S - m.pos;
    if (left < this.C.LEFT_MIN || t < m.statusT + this.C.WARMUP_MS) return;
    let why = null, r = null;
    if (t - m.lastT >= this.C.STALL_MS) why = 'stall';
    else if (t >= m.statusT + this.C.WARMUP_MS + this.C.WINDOW_MS) {
      r = this._rateHost(m.host, t, m.statusT + this.C.WARMUP_MS);
      if (r === null) return;
      if (r < this.C.FLOOR_BPS) why = 'floor';
      else if (left * 1000 >= this.C.ETA_MIN_MS * r) why = 'eta';
    }
    if (why === null) return;
    if (!this.would) { this.would = true; this._count(acts, 'would_probe', m.host); }
    if (!this.on) return;
    if ((this.mem.phone_bound_until[this.conn] || 0) > t) return;
    if (this.changes >= this.C.MAX_HOST_CHANGES) return;
    const b = this._pick(t, new Set([m.host]));
    if (b === null) return;
    this.changes += 1;
    if (why === 'eta') {
      const mid = this._alignDown(m.pos + Math.floor(left / 2));
      this.aBefore = r;
      this._cut(acts, m, mid);
      this.probe = this._start(acts, t, b, mid, this.S, 'probe');
      this._count(acts, 'probes', b);
      this.phase = 'split';
    } else {
      // 34.5's cut: this host is left for slowness, the file goes on from its byte on the next
      this._setOut(m.host, 'slow');
      this._count(acts, 'slow_switches', m.host);
      const at = m.pos;
      this._cut(acts, m, at);
      this.main = this._start(acts, t, b, at, this.S, 'move');
      this.reqs.get(this.main).kind = 'move';
    }
  }

  _ev_hash(acts, t, ok) {
    if (ok) {
      if (this.phase === 'verify') {
        for (const h of [...this.verifyBad].sort()) {
          this._count(acts, 'bad_body', h);
          if (!this.mem.bad.includes(h)) this.mem.bad.push(h);
        }
      }
      this.phase = 'done';
      return;
    }
    const hosts = new Map();
    for (const [lo, end, h] of this.pieces) hosts.set(h, (hosts.get(h) || 0) + (end - lo));
    if (this.phase === 'verify' || hosts.size < 2) {
      const bad = this.phase === 'verify' ? this.verifyHost : hosts.size ? hosts.keys().next().value : null;
      if (bad) {
        this._count(acts, 'bad_body', bad);
        if (!this.mem.bad.includes(bad)) this.mem.bad.push(bad);
      }
      acts.push(['restart']);
      this.phase = 'over';
      return;
    }
    // 35.7 item 3: ask the host that brought the most bytes for the others' ranges (a tie: the first piece's host,
    // then the first in insertion order, as max() reads it)
    const first = this.pieces[0][2];
    let maj = null, best = null;
    for (const [h, n] of hosts) {
      const k = [n, h === first ? 1 : 0];
      if (best === null || k[0] > best[0] || (k[0] === best[0] && k[1] > best[1])) { best = k; maj = h; }
    }
    this.verifyHost = maj;
    this.verifyBad = new Set([...hosts.keys()].filter((h) => h !== maj));
    this.verifyQ = this.pieces.filter((p) => p[2] !== maj).map((p) => [p[0], p[1]]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    this.phase = 'verify';
    this._verifyNext(acts, t);
  }

  _verifyNext(acts, t) {
    if (this.verifyQ.length) {
      const [lo, end] = this.verifyQ.shift();
      this._start(acts, t, this.verifyHost, lo, end, 'refetch');
    }
  }
}

/**
 * 35.2: the signed config's `flags.download_split` as { share (0 to 100), noHelper (allow-listed hosts) }. An absent or
 * malformed field is share 0; an entry of no_helper off the allow-list is dropped.
 */
export function splitSwitch(flags) {
  const f = flags && typeof flags === 'object' ? flags.download_split : null;
  if (!f || typeof f !== 'object' || Array.isArray(f) || !Number.isInteger(f.share) || f.share < 0 || f.share > 100) return { share: 0, noHelper: [] };
  const noHelper = [];
  if (Array.isArray(f.no_helper)) {
    for (const h of f.no_helper) if (typeof h === 'string' && hostAllowed(h) && !noHelper.includes(asciiLower(h))) noHelper.push(asciiLower(h));
  }
  return { share: f.share, noHelper };
}

/** 35.2: whether a download of `day` (YYYY-MM-DD, UTC) is in the share: the first byte of SHA-256(seed || day) under
 * share * 256 / 100. `seed`: the device's 16 random bytes, never sent. */
export async function inShare(share, seed, day) {
  if (!(share > 0)) return false;
  const msg = new Uint8Array(seed.length + day.length);
  msg.set(seed, 0);
  msg.set(new TextEncoder().encode(day), seed.length);
  const d = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', msg));
  return d[0] < Math.floor((share * 256) / 100);
}
