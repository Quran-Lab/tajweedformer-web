// A stand-in for several models hosts on loopback (the contract's tools/throttle_server.py, in Node for the tests):
// per host a rate (bytes a second, shared by its answers; Infinity: unlimited), the first byte's delay, corrupted
// bytes, and answers that are not the file (`ignoreRange`: a 200 to a Range, a status of its own); a shared `link`
// (bytes a second for every host together: the phone's own link); and a log of every request (its Range, If-Range,
// status, bytes sent, times). Never against production hosts.
import { createServer } from 'node:http';

export async function throttleHosts(file, specs, { link = Infinity } = {}) {
  const log = [];
  const t0 = Date.now();
  // the phone's link: one budget for every host's answers
  const shared = { rate: link, next: Date.now() };
  const hosts = {};
  for (const [name, spec0] of Object.entries(specs)) {
    const spec = { rate: Infinity, delayMs: 0, corrupt: null, ignoreRange: false, status: null, ...spec0 };
    const budget = { next: Date.now() };
    const sockets = new Set();
    const srv = createServer((req, res) => {
      const range = req.headers.range || null;
      const entry = { host: name, at: Date.now() - t0, range, ifRange: req.headers['if-range'] || null, status: 0, sent: 0, aborted: false };
      log.push(entry);
      let lo = 0, end = file.length;
      let status = 200;
      const m = range ? /^bytes=(\d+)-(\d*)$/.exec(range) : null;
      if (m && !spec.ignoreRange) { lo = Number(m[1]); end = m[2] ? Number(m[2]) + 1 : file.length; status = 206; }
      const headers = { 'content-length': String(end - lo), etag: '"e-' + name + '"' };
      if (status === 206) headers['content-range'] = `bytes ${lo}-${end - 1}/${file.length}`;
      let closed = false;
      req.on('close', () => { closed = true; if (!res.writableEnded) entry.aborted = true; });
      setTimeout(() => {
        if (closed) return;
        if (spec.status) { entry.status = spec.status; res.writeHead(spec.status, { 'content-type': 'application/json' }); res.end(spec.body || '{}'); return; }
        entry.status = status;
        res.writeHead(status, headers);
        let at = lo;
        const CH = 16384;
        const step = () => {
          if (closed) return;
          if (at >= end) { res.end(); return; }
          const n = Math.min(CH, end - at);
          let chunk = Buffer.from(file.subarray(at, at + n));
          if (spec.corrupt) for (const p of spec.corrupt) if (p >= at && p < at + n) { chunk = Buffer.from(chunk); chunk[p - at] ^= 0xff; }
          const now = Date.now();
          // the host's rate and the link's: each chunk waits for both budgets
          const wHost = Number.isFinite(spec.rate) ? Math.max(0, budget.next - now) : 0;
          const wLink = Number.isFinite(shared.rate) ? Math.max(0, shared.next - now) : 0;
          const wait = Math.max(wHost, wLink);
          const go = () => {
            if (closed) return;
            const t = Date.now();
            if (Number.isFinite(spec.rate)) budget.next = Math.max(budget.next, t) + (n * 1000) / spec.rate;
            if (Number.isFinite(shared.rate)) shared.next = Math.max(shared.next, t) + (n * 1000) / shared.rate;
            entry.sent += n;
            at += n;
            if (res.write(chunk)) setImmediate(step); else res.once('drain', step);
          };
          if (wait > 0) setTimeout(go, wait); else go();
        };
        step();
      }, spec.delayMs);
    });
    srv.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    hosts[name] = { srv, spec, origin: `http://127.0.0.1:${srv.address().port}`, sockets };
  }
  return {
    log, hosts,
    origins: Object.fromEntries(Object.entries(hosts).map(([n, h]) => [n, h.origin])),
    set(name, patch) { Object.assign(hosts[name].spec, patch); },
    async close() {
      for (const h of Object.values(hosts)) { for (const s of h.sockets) s.destroy(); await new Promise((r) => h.srv.close(r)); }
    },
  };
}
