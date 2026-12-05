// SPLIT_40.md section 35 (SDK 4.0.5): the transport side of two hosts for one model file. SplitDecide
// (sdk4/shared/split.js) decides; a SplitRun carries out what it decides on the SDK's real requests for one split file
// (the largest file of a download whose request runs, 35.1):
//
//   - the file's request and its 16.2 resumes stay the controller's (_get): it tells the run when one is taken
//     (`main`, `req`), each write (`bytes`) and its end, and asks the run how far it may write (a `cut`);
//   - the ranges the decide starts (`start`) run here: GET with `Range: bytes=lo-(end-1)` and the request's usual
//     headers, never `If-Range`, to the host the decide named; only a 206 that names exactly the range and the
//     manifest's size is taken (35.7 item 1); its bytes go to the file at their place (FileBuf);
//   - `tick` every TICK_MS while the file downloads; the other files of the download add their bytes (`lane`);
//   - the controller's loop waits on next(): a 16.2 resume the decide asks for (`resume`), the file whole with nothing
//     running (`done`), a refusal (the call's answer) or a restart from byte 0.
//
// Every event goes through one queue, so the decide sees them in the order they happened and the actions of one
// event are done before the next event is fed. A cut that a request already reached cancels it at once; that end is
// `done` (35.6: a cancel of the decide is not a failure, never unreachable, never a failover).
import { SPLIT } from '../shared/split.js';

export class SplitRun {
  /**
   * @param {object} o
   * @param {import('../shared/split.js').SplitDecide} o.decide
   * @param {import('./filebuf.js').FileBuf} o.buf
   * @param {() => number} o.now  ms of the process's monotonic clock (integers)
   * @param {{setTimeout: Function, clearTimeout: Function}} o.timers
   * @param {object} o.range  the controller's side of a range: send(host, lo, end, signal) -> { res } | { error };
   *   answer(one, host, lo, end) -> { kind: taken|ignored|slow_down|refusal|unreachable, err?, cls? }; stallMs (16.2's
   *   silence that ends a request); meter(host, m) (34.6/34.9 counts of the request when it ends)
   * @param {(field: string, host: string, n: number) => void} [o.onCount]  the decide's counts (35.9)
   * @param {(host: string) => void} [o.onP]  P becomes host (28.3 item 5, 35.8)
   * @param {(lo: number, end: number, host: string) => void} [o.onWrite]  bytes written (kept blocks, progress)
   * @param {(host: string, bytes: number) => void} [o.onWasted]  bytes discarded past a cut (35.9 `wasted`)
   */
  constructor(o) {
    this.o = o;
    this.decide = o.decide;
    this.buf = o.buf;
    this.now = o.now;
    this.timers = o.timers;
    this.tickMs = (o.decide && o.decide.C && o.decide.C.TICK_MS) || SPLIT.TICK_MS;
    this.q = [];
    this.draining = false;
    this.ranges = new Map(); // the decide's ranges: id -> { id, host, lo, end, stop, pos, ac, running }
    this.main = null; // the file's request in flight (the controller's): { id, host, lo, stop, pos, running, abort }
    this.outcomes = [];
    this.waiter = null;
    this.refusal = null;
    this.closed = false;
    this.lastHost = null; // the host whose bytes made the file whole
    this.hosts = new Map(); // host -> bytes it wrote (35.7 item 3, `bad_body` on one host)
    this.timer = null;
    this._schedule();
  }

  // ---------- the file's request (the controller's loop) ----------
  /** The file's request (first) or a 16.2 resume the decide asked for was taken on `host`, writing [lo, end). */
  taken(id, host, lo, end, first) {
    this.main = { id, host, lo, stop: end, pos: lo, running: true, abort: null };
    this._feed(first ? ['main', this.now(), id, host, lo] : ['req', this.now(), id, host, lo, end]);
  }
  /** How to cancel the file's request in flight (a cut it already reached). */
  attach(id, abort) { if (this.main && this.main.id === id) this.main.abort = abort; }
  /** Where request `id` must stop writing (its cut, or its end). */
  stopOf(id) { return this.main && this.main.id === id ? this.main.stop : this.buf.size; }
  /** `n` bytes of the file's request were written at its position. */
  bytes(id, n, lo) {
    if (!this.main || this.main.id !== id || n <= 0) return;
    this.main.pos += n;
    this._wrote(lo, lo + n, this.main.host);
    this._feed(['bytes', this.now(), id, n]);
  }
  /** The file's request ended: done (its end or its cut), broken (unreachable after its status), cancelled. */
  end(id, how) {
    if (!this.main || this.main.id !== id || !this.main.running) return;
    this.main.running = false;
    this._feed(['end', this.now(), id, how]);
  }
  wasted(host, n) { if (n > 0 && this.o.onWasted) this.o.onWasted(host, n); }

  // ---------- the download around it ----------
  hostOut(host, why) { this._feed(['host_out', this.now(), host, why]); }
  lane(host, n) { if (n > 0) this._feed(['lane', this.now(), host, n]); }
  /** The whole file's SHA-256 was checked (35.7). */
  hash(ok) { this._feed(['hash', this.now(), !!ok]); }

  /** What the controller's loop does next: { resume: [lo, end] } | { done: true } | { refused: err } | { restart: true }. */
  next() {
    if (this.outcomes.length) return Promise.resolve(this.outcomes.shift());
    const idle = this._idle();
    if (idle) return Promise.resolve(idle);
    return new Promise((resolve) => { this.waiter = resolve; });
  }

  /** Every range is cancelled and the ticks end (the call cancelled, failed or done). */
  close() {
    if (this.closed) return;
    this.closed = true;
    if (this.timer !== null) { this.timers.clearTimeout(this.timer); this.timer = null; }
    for (const r of this.ranges.values()) if (r.running) { r.running = false; try { r.ac.abort(); } catch (_) { /* gone */ } }
  }

  /** Whether anything of the decide's runs (a range) or the file's request is in flight. */
  running() { return (this.main && this.main.running) || [...this.ranges.values()].some((r) => r.running); }

  // ---------- inside ----------
  _schedule() {
    if (this.closed) return;
    this.timer = this.timers.setTimeout(() => {
      this.timer = null;
      if (this.closed) return;
      this._feed(['tick', this.now()]);
      this._schedule();
    }, this.tickMs);
  }

  _wrote(lo, end, host) {
    this.hosts.set(host, (this.hosts.get(host) || 0) + (end - lo));
    if (this.buf.complete() && this.lastHost === null) this.lastHost = host;
    if (this.o.onWrite) { try { this.o.onWrite(lo, end, host); } catch (_) { /* never in the way */ } }
  }

  _feed(ev) {
    this.q.push(ev);
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.q.length) {
        const e = this.q.shift();
        let acts = [];
        try { acts = this.decide.event(e); } catch (_) { acts = []; }
        for (const a of acts) this._act(a);
      }
    } finally { this.draining = false; }
    this._wake();
  }

  _act(a) {
    switch (a[0]) {
      case 'start': {
        const [, id, host, lo, end] = a;
        // 34.9.7: 34.5's cut (the file's transfer moved whole from a host left for slowness) is a move; a range of
        // section 35 beside another is not
        const rq = this.decide.reqs && this.decide.reqs.get(id);
        if (rq && rq.kind === 'move' && this.decide.main === id && this._slow && this.o.onMove) { try { this.o.onMove(this._slow, host); } catch (_) { /* never in the way */ } }
        this._slow = null;
        const r = { id, host, lo, end, stop: end, pos: lo, ac: typeof AbortController === 'function' ? new AbortController() : null, running: true };
        this.ranges.set(id, r);
        if (this.closed) { r.running = false; return; }
        this._run(r).catch(() => {});
        return;
      }
      case 'cut': {
        const [, id, at] = a;
        const r = this.ranges.get(id);
        if (r) {
          r.stop = at;
          if (r.running && r.pos >= at) this._finish(r, 'done', true);
          return;
        }
        if (this.main && this.main.id === id) {
          this.main.stop = at;
          if (this.main.running && this.main.pos >= at && typeof this.main.abort === 'function') { try { this.main.abort(); } catch (_) { /* gone */ } }
        }
        return;
      }
      case 'resume': this.outcomes.push({ resume: [a[1], a[2]] }); return;
      case 'p': if (this.o.onP) { try { this.o.onP(a[1]); } catch (_) { /* never in the way */ } } return;
      case 'count':
        if (a[1] === 'slow_switches') this._slow = a[2];
        if (this.o.onCount) { try { this.o.onCount(a[1], a[2], a[3]); } catch (_) { /* never in the way */ } }
        return;
      case 'refused': this.outcomes.push({ refused: this.refusal }); return;
      case 'restart': this.outcomes.push({ restart: true }); return;
      default: // 'verdict': counted by the decide already, for diagnosis
    }
  }

  // nothing in flight: the file whole (done), or, when the decide asked nothing more of a file not whole (its phase
  // over), the first gap resumed by 16.2 as before section 35
  _idle() {
    if (this.outcomes.length || this.running()) return null;
    if (this.buf.complete()) return { done: true };
    const g = this.buf.firstGap();
    return g ? { resume: g } : { done: true };
  }

  _wake() {
    if (!this.waiter) return;
    const out = this.outcomes.length ? this.outcomes.shift() : this._idle();
    if (!out) return;
    const w = this.waiter;
    this.waiter = null;
    w(out);
  }

  _finish(r, how, abort = false) {
    if (!r.running) return;
    r.running = false;
    if (abort && r.ac) { try { r.ac.abort(); } catch (_) { /* gone */ } }
    this._feed(['end', this.now(), r.id, how]);
  }

  // one range of the decide: its request, its status, its body to the file at its place
  async _run(r) {
    const R = this.o.range;
    const m = { sent: true, t0: this.now(), ttfb: null, bodyAt: 0, bytes: 0, cls: null, again: false, cancelled: false };
    let one;
    try { one = await R.send(r.host, r.lo, r.end, r.ac ? r.ac.signal : null); } catch (e) { one = { error: e }; }
    if (!r.running) { m.cancelled = true; drop(one && one.res); R.meter(r.host, m); return; }
    let ans;
    try { ans = await R.answer(one, r.host, r.lo, r.end); } catch (e) { ans = { kind: 'unreachable', cls: 'no_answer' }; }
    if (one.res) { m.ttfb = this.now() - m.t0; m.bodyAt = this.now(); }
    if (!r.running) { m.cancelled = true; drop(one.res); R.meter(r.host, m); return; }
    if (ans.kind !== 'taken') {
      drop(one.res);
      r.running = false;
      m.cls = ans.cls || null;
      m.again = ans.kind === 'unreachable' || ans.kind === 'ignored';
      if (ans.kind === 'refusal') this.refusal = ans.err || null;
      R.meter(r.host, m);
      this._feed(['status', this.now(), r.id, ans.kind]);
      return;
    }
    this._feed(['status', this.now(), r.id, 'taken']);
    const res = one.res;
    let how = 'done';
    try {
      if (!res.body || typeof res.body.getReader !== 'function') {
        const b = new Uint8Array(await res.arrayBuffer());
        this._write(r, b, m);
      } else {
        const rd = res.body.getReader();
        // a cut or the call's close ends the read itself (Node's fetch can lose a request's signal, and its body goes on)
        if (r.ac) { if (r.ac.signal.aborted) rd.cancel().catch(() => {}); else r.ac.signal.addEventListener('abort', () => rd.cancel().catch(() => {}), { once: true }); }
        for (;;) {
          if (!r.running) { rd.cancel().catch(() => {}); break; }
          const x = await stalls(rd.read(), R.stallMs, this.timers, () => { if (r.ac) r.ac.abort(); rd.cancel().catch(() => {}); });
          if (x.done) break;
          this._write(r, x.value, m);
          if (!r.running) { rd.cancel().catch(() => {}); break; }
        }
      }
      if (r.running && r.pos < r.stop) { how = 'broken'; m.cls = 'cut'; m.again = true; }
    } catch (e) {
      if (r.running) { how = 'broken'; m.cls = 'cut'; m.again = true; }
    }
    m.done = !r.running || r.pos >= r.stop;
    R.meter(r.host, m);
    if (r.running) this._finish(r, how);
  }

  _write(r, chunk, m) {
    const allowed = Math.max(0, Math.min(chunk.length, r.stop - r.pos));
    if (allowed < chunk.length) this.wasted(r.host, chunk.length - allowed);
    if (allowed > 0) {
      const lo = r.pos;
      this.buf.put(lo, allowed === chunk.length ? chunk : chunk.subarray(0, allowed));
      r.pos += allowed;
      m.bytes += allowed;
      this._wrote(lo, r.pos, r.host);
      this._feed(['bytes', this.now(), r.id, allowed]);
    }
    if (r.running && r.pos >= r.stop) this._finish(r, 'done', true);
  }
}

const drop = (res) => { try { if (res && res.body && typeof res.body.cancel === 'function') res.body.cancel().catch(() => {}); } catch (_) { /* gone */ } };

// a promise that fails { stall: true } when it has not settled in `ms` (onStall runs then)
function stalls(p, ms, timers, onStall) {
  return new Promise((resolve, reject) => {
    const t = timers.setTimeout(() => { try { onStall(); } catch (_) { /* gone */ } reject(Object.assign(new Error('stall'), { stall: true })); }, ms);
    p.then((v) => { timers.clearTimeout(t); resolve(v); }, (e) => { timers.clearTimeout(t); reject(e); });
  });
}
