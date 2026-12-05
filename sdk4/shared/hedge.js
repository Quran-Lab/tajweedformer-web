// 34.4: the first byte within 1.5 seconds. A model
// request (a manifest, a file's own request, every 16.2 resume; never a range of section 35, never the `api` role) that
// has had no status HEDGE_MS after it was sent is also sent, unchanged, to the next host of the order, while the first
// goes on. The first status that arrives decides, read by 28.3 item 3:
//   - taken: that transfer goes on; the others are cancelled at once and anything they brought is discarded;
//   - a refusal or a slow down: the request ends so; the others are cancelled;
//   - unreachable: that request is over; the others go on and decide in turn. When every one is unreachable the order
//     goes on with the next host after the last one asked (28.3 item 4, 16.2: the caller's resume).
// Replayed by test/v4/hedge.test.mjs against steering_40.json `hedge` (7 cases).
//
// 28.12 (SDK 4.0.5, the hedged connect; 34.4 item 2 as contract 4774a27 reads it): no request is cut for having no
// status (4.0.5 and earlier cut each at 10 s). After the second request, while no request of the file has a status,
// the next host is sent the request too each HEDGE_S of 28.12 (10 s where the connect cannot be seen) since the last
// start, and at once when a request ends unreachable; at most one request per host. The budget (30 s from the first
// request, or HEDGE_S after the last start when later) ends every request still without a status: unreachable, reason
// connect_timeout. Every request of the file shares that one budget, never one of its own.
// 28.12 item 13: the caller's `deadlineMs`, what is left of the file's no-progress budget, ends the
// requests without a status earlier when it is shorter.

/** 34.4 item 5: HEDGE_S, 1.5 s. A test build may set it (the controller's o.download.hedgeMs); a released build may not. */
export const HEDGE_MS = 1500;

/**
 * One model request with its possible further requests.
 * @param {object} a
 * @param {string} a.first  the host asked first
 * @param {string|null} a.second  the next host of the order (null: no second request; one host only)
 * @param {string[]} [a.more]  28.12: the hosts after `second`, in order, each sent the request in turn (staggerMs)
 * @param {(host: string, signal: AbortSignal|null) => Promise<{res?: Response, error?: any}>} a.send  one request to one
 *   host, with no bound of its own before its status (28.12: the budget is here); it resolves, never rejects
 * @param {(one: object) => Promise<string>|string} a.classify  28.3 item 3's reading of one answer: taken, refused,
 *   slow_down or unreachable
 * @param {{setTimeout: Function, clearTimeout: Function}} a.timers
 * @param {number} [a.hedgeMs]  34.4's HEDGE_S (0 or less: no second request at 1.5 s)
 * @param {number} [a.staggerMs]  28.12's HEDGE_S (10 s where the connect is unseen): after the second request, the next
 *   host each staggerMs since the last start while no request has a status, and at once when one ends unreachable;
 *   none: two requests at most, as 34.4 alone
 * @param {(second: string) => void} [a.onHedge]  the second request is sent now (34.6 `hedged` on the first host)
 * @param {number} [a.budgetMs]  28.12 item 6: from the first request (or staggerMs after the last start, when later),
 *   the time after which every request without a status is closed (unreachable); none: no budget
 * @param {number} [a.deadlineMs]  28.12 item 13: what is left of the file's no-progress budget; every request without a
 *   status is closed then too, when that comes first (none: the budget alone)
 * @returns {Promise<{host, one, cls, hedged: boolean, both: boolean, decidedBy: 'first'|'second'|'later'|null, results: Array}>}
 *   `results`: each request sent, in order, { host, one, cls, noStatus } (cls null for one cancelled before its
 *   answer was read; noStatus: it was closed with no status); `both`: more than one was sent and every one was
 *   unreachable, the answer is the first's.
 */
export function hedged({ first, second = null, more = [], send, classify, timers, hedgeMs = HEDGE_MS, staggerMs = null, onHedge = null, budgetMs = null, deadlineMs = null }) {
  return new Promise((resolve) => {
    const reqs = [];
    const queue = [];
    for (const h of [second, ...(Array.isArray(more) ? more : [])]) if (h && h !== first && !queue.includes(h)) queue.push(h);
    const stagger = Number.isFinite(staggerMs) && staggerMs > 0 ? staggerMs : null;
    let decided = false, timer = null, budget = null, last = null, np = null;
    const flags = { start: false, last: !stagger };
    const stopTimer = () => { if (timer !== null) { timers.clearTimeout(timer); timer = null; } };
    const stopAll = () => {
      stopTimer();
      if (budget !== null) { timers.clearTimeout(budget); budget = null; }
      if (last !== null) { timers.clearTimeout(last); last = null; }
      if (np !== null) { timers.clearTimeout(np); np = null; }
    };
    const cancelOthers = (win) => {
      for (const r of reqs) {
        if (r === win) continue;
        if (!r.one) r.noStatus = true;
        try { if (r.ac) r.ac.abort(); } catch (_) { /* gone */ }
        drop(r.one && r.one.res);
      }
    };
    const results = () => reqs.map((r) => ({ host: r.host, one: r.one, cls: r.cls, noStatus: !!r.noStatus }));
    const by = (i) => (i === 0 ? 'first' : i === 1 ? 'second' : 'later');
    // every request sent is over and unreachable: the FIRST host's answer describes the request (28.3 item 4)
    const allUnreachable = () => {
      decided = true;
      stopAll();
      const f = reqs[0];
      resolve({ host: f.host, one: f.one, cls: 'unreachable', hedged: reqs.length > 1, both: reqs.length > 1, decidedBy: reqs.length > 1 ? null : 'first', results: results() });
    };
    const statusPending = () => reqs.some((r) => r.one && !r.done);
    const waiting = () => reqs.some((r) => !r.one);
    // 28.12: the next host's start, staggerMs after this one (the 34.4 second at hedgeMs is armed below); with no host
    // left, the budget may run to staggerMs after this start (item 6)
    const armNext = () => {
      stopTimer();
      if (queue.length && stagger) timer = timers.setTimeout(tick, stagger);
      if (!queue.length && stagger && last === null && !flags.last) last = timers.setTimeout(() => { last = null; flags.last = true; checkBudget(); }, stagger);
    };
    const tick = () => {
      timer = null;
      if (decided || !queue.length) return;
      // while no request of the file has a status (one being read decides first; if it is unreachable, the next host
      // starts then)
      if (statusPending() || !waiting()) return;
      if (reqs.length === 1) { try { if (onHedge) onHedge(queue[0]); } catch (_) { /* never in the way */ } }
      start(queue.shift());
    };
    const checkBudget = () => {
      if (decided || !flags.start || !flags.last) return;
      stopTimer();
      queue.length = 0; // no request starts after the budget
      for (const r of reqs) {
        if (r.one) continue;
        r.noStatus = true;
        r.one = { error: Object.assign(new Error(`no status within ${budgetMs} ms`), { name: 'TimeoutError', stall: true, budget: true }) };
        r.cls = 'unreachable';
        r.done = true;
        try { if (r.ac) r.ac.abort(); } catch (_) { /* gone */ }
      }
      // a status being read decides when it is read
      if (reqs.every((x) => x.done)) allUnreachable();
    };
    const start = (host) => {
      const i = reqs.length;
      const r = { host, i, ac: typeof AbortController === 'function' ? new AbortController() : null, one: null, cls: null, done: false, noStatus: false };
      reqs.push(r);
      if (i > 0 || hedgeMs <= 0 || !queue.length) armNext();
      Promise.resolve()
        .then(() => send(host, r.ac ? r.ac.signal : null))
        .then((one) => one || { error: new Error('no answer') }, (error) => ({ error }))
        .then(async (one) => {
          if (r.noStatus) { drop(one.res); return; } // closed by the budget or the winner: its answer is never read
          r.one = one;
          if (decided) { drop(one.res); return; } // the loser, cancelled: its answer is never read
          let cls;
          try { cls = await classify(one); } catch (_) { cls = 'unreachable'; }
          r.cls = cls;
          r.done = true;
          if (decided) { drop(one.res); return; }
          if (cls !== 'unreachable') {
            decided = true;
            stopAll();
            cancelOthers(r);
            resolve({ host, one, cls, hedged: reqs.length > 1, both: false, decidedBy: by(i), results: results() });
            return;
          }
          // the only request ended unreachable (before the second was sent, or with one host): no further request
          // here, the order goes on as 28.3 item 4 and 16.2 say
          if (reqs.length === 1) {
            decided = true;
            stopAll();
            resolve({ host, one, cls, hedged: false, both: false, decidedBy: 'first', results: results() });
            return;
          }
          // 28.12: after the second request, the next host is sent the request at once when one ends unreachable
          if (stagger && queue.length && !statusPending()) { start(queue.shift()); return; }
          if (reqs.every((x) => x.done) && (!stagger || !queue.length)) allUnreachable();
          // else the others go on and decide in turn
        });
    };
    start(first);
    // 28.12 item 6: BUDGET_S from the first request (and staggerMs after the last start, armNext)
    if (Number.isFinite(budgetMs) && budgetMs > 0) budget = timers.setTimeout(() => { budget = null; flags.start = true; checkBudget(); }, budgetMs);
    // 28.12 item 13: the file's no-progress budget, when what is left of it ends first
    if (Number.isFinite(deadlineMs) && deadlineMs > 0) np = timers.setTimeout(() => { np = null; flags.start = true; flags.last = true; checkBudget(); }, deadlineMs);
    // 34.4: the second request at hedgeMs while the first has no status
    if (queue.length && hedgeMs > 0) {
      timer = timers.setTimeout(() => {
        timer = null;
        if (decided || reqs[0].done) return;
        try { if (onHedge) onHedge(queue[0]); } catch (_) { /* never in the way */ }
        start(queue.shift());
      }, hedgeMs);
    }
  });
}

const drop = (res) => { try { if (res && res.body && typeof res.body.cancel === 'function') res.body.cancel().catch(() => {}); } catch (_) { /* gone */ } };
