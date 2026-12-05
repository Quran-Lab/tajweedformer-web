// The platform's word on each request (STEERING_40.md 34.9.1 item 4; API_40.md 37.3 items 4 and 5; web 4.0.5): a
// browser's PerformanceResourceTiming of the request's URL gives its HTTP version (`nextHopProtocol`) and whether it
// opened a connection (connectStart, connectEnd, domainLookupStart, domainLookupEnd), across origins only when the host
// answers Timing-Allow-Origin. One collector per frame Worker: it drains every resource entry into a map by URL and then
// clears the timeline (a browser keeps 250 entries), so requests that overlap (two lanes of files, the API's calls) each
// find their own entry. Never in the app's page (its timeline is the app's), and not in Node (it gives neither: 37.3).
import { protoOf } from './classes.js';

const KEEP_MS = 120_000; // an entry nobody took is dropped after this

export class ResourceTimings {
  /** `perf`: the frame Worker's performance (null: none, every take answers null). */
  constructor(perf = defaultPerf()) {
    this.perf = perf && typeof perf.getEntriesByType === 'function' ? perf : null;
    this.byUrl = new Map();
  }

  _drain() {
    if (!this.perf) return;
    let list = [];
    try { list = this.perf.getEntriesByType('resource') || []; } catch (_) { list = []; }
    if (!list.length) return;
    for (const e of list) {
      const k = String(e.name);
      if (!this.byUrl.has(k)) this.byUrl.set(k, []);
      this.byUrl.get(k).push(e);
    }
    try { if (typeof this.perf.clearResourceTimings === 'function') this.perf.clearResourceTimings(); } catch (_) { /* kept */ }
    const now = typeof this.perf.now === 'function' ? this.perf.now() : 0;
    for (const [k, es] of this.byUrl) {
      const fresh = es.filter((e) => !(now - (e.startTime + e.duration) > KEEP_MS));
      if (fresh.length) this.byUrl.set(k, fresh); else this.byUrl.delete(k);
    }
  }

  /**
   * The entry of a request to `url` sent at or after `sentAt` (performance.now()), the latest, or null; taken once.
   * `{ proto, conn: 'new' | 'reused' | null, connectMs }` as 34.9.1 item 4 and 37.3 item 4 read it.
   */
  take(url, sentAt = -Infinity) {
    if (!this.perf) return null;
    this._drain();
    const es = this.byUrl.get(String(url));
    if (!es || !es.length) return null;
    let i = es.length - 1;
    while (i >= 0 && es[i].startTime + 1 < sentAt) i--;
    if (i < 0) return null;
    const e = es.splice(i, 1)[0];
    if (!es.length) this.byUrl.delete(String(url));
    return readEntry(e);
  }

  /** The take, once more after `ms` when the entry was not there yet (a browser adds it when the body ends). */
  takeSoon(url, sentAt, ms = 200) {
    const got = this.take(url, sentAt);
    if (got || !this.perf) return Promise.resolve(got);
    return new Promise((resolve) => {
      const t = setTimeout(() => resolve(this.take(url, sentAt)), ms);
      if (t && typeof t.unref === 'function') t.unref();
    });
  }

  /** performance.now(), the clock of the entries' times */
  now() { try { return this.perf ? this.perf.now() : 0; } catch (_) { return 0; } }
}

/** 37.3 item 4, the web's reading: a new connection when connectEnd > connectStart (its time from the name lookup to
 * the end of the handshake), reused when connectStart == connectEnd and no lookup; neither without Timing-Allow-Origin
 * (every field 0). */
export function readEntry(e) {
  const proto = protoOf(e.nextHopProtocol);
  let conn = null, connectMs = null;
  const cs = Number(e.connectStart) || 0, ce = Number(e.connectEnd) || 0, ds = Number(e.domainLookupStart) || 0, de = Number(e.domainLookupEnd) || 0;
  const hidden = !proto && cs === 0 && ce === 0 && ds === 0 && (Number(e.requestStart) || 0) === 0;
  if (!hidden) {
    if (ce > cs) { conn = 'new'; connectMs = Math.max(0, ce - (ds || cs)); } else if (cs === ce && ds === de) conn = 'reused';
  }
  return { proto, conn, connectMs };
}

function defaultPerf() {
  // the frame's engine Worker (and the frame's page) only: Node's timeline gives none of these (37.3), and a page of the
  // app is the app's own
  const g = globalThis;
  if (g.process && g.process.versions && g.process.versions.node) return null;
  if (typeof g.WorkerGlobalScope === 'undefined') return null;
  return g.performance || null;
}
