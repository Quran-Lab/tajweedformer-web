// STEERING_40.md 34.4 (SDK 4.0.5): the second request after 1.5 s without a status. sdk4/shared/hedge.js replays every
// case of steering_40.json `hedge` on a virtual clock: when the second request is sent, which answer decides, when, and
// how the request ends. The test fails when it reads fewer cases than the file holds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { hedged, HEDGE_MS } from '../../sdk4/shared/hedge.js';

const V = JSON.parse(readFileSync(new URL('../vectors40/steering_40.json', import.meta.url), 'utf8')).hedge;

/** A virtual clock: timers and answers due at a time, run in order, every promise settled between two. */
function virtual() {
  let now = 0, seq = 0;
  const q = [];
  const flush = () => new Promise((r) => setImmediate(r));
  const at = (t, f) => { const e = { t, f, seq: seq++, on: true }; q.push(e); return e; };
  return {
    now: () => now,
    timers: { setTimeout: (f, ms) => at(now + ms, f), clearTimeout: (e) => { if (e) e.on = false; } },
    at,
    async run() {
      for (;;) {
        await flush(); await flush();
        const live = q.filter((e) => e.on).sort((a, b) => a.t - b.t || a.seq - b.seq);
        if (!live.length) return;
        const e = live[0];
        e.on = false;
        now = e.t;
        e.f();
      }
    },
  };
}

test('34.4: HEDGE_S is the contract\'s', () => assert.equal(HEDGE_MS, V.hedge_s * 1000));

test('34.4: every case of steering_40.json hedge, on a virtual clock', async () => {
  assert.ok(V.cases.length >= 7, `${V.cases.length} cases`);
  let read = 0;
  for (const c of V.cases) {
    const clock = virtual();
    const sent = {};
    const cancelled = new Set();
    // each host answers `after` seconds after its request was sent, with the case's reading of that answer
    const plan = { a: c.first, b: c.second };
    const send = (host, signal) => {
      sent[host] = clock.now();
      const [after, cls] = plan[host];
      return new Promise((resolve) => {
        const e = clock.at(clock.now() + Math.round(after * 1000), () => resolve(cls === 'unreachable' ? { error: new Error('none') } : { res: { status: 200 }, cls }));
        if (signal) signal.addEventListener('abort', () => { cancelled.add(host); e.on = false; resolve({ error: new Error('cancelled') }); }, { once: true });
      });
    };
    const classify = (one) => (one.error ? 'unreachable' : one.cls);
    let result = null, doneAt = null;
    hedged({ first: 'a', second: c.second ? 'b' : null, send, classify, timers: clock.timers }).then((r) => { result = r; doneAt = clock.now(); });
    // a case whose second host has no answer at all is given one that never comes before the first decides
    if (!c.second) plan.b = [1e6, 'unreachable'];
    await clock.run();
    assert.ok(result, `${c.name}: decided`);
    assert.equal(sent.b === undefined ? null : sent.b / 1000, c.second_sent_at, `${c.name}: second sent at`);
    assert.equal(result.decidedBy, c.decided_by, `${c.name}: decided by`);
    assert.equal(doneAt / 1000, c.at, `${c.name}: at`);
    assert.equal(result.cls === 'refused' ? 'refused' : result.cls, c.outcome, `${c.name}: outcome`);
    // the loser of a decided request is cancelled at once
    if (c.decided_by === 'first' && sent.b !== undefined) assert.ok(cancelled.has('b'), `${c.name}: the second cancelled`);
    if (c.decided_by === 'second') assert.ok(cancelled.has('a') || c.first[1] === 'unreachable' && c.first[0] * 1000 <= doneAt, `${c.name}: the first cancelled`);
    read++;
  }
  assert.equal(read, V.cases.length);
});

test('34.4: no second request with one host, and none when the first fails before 1.5 s', async () => {
  for (const [second, after, want] of [[null, 0.2, 'unreachable'], ['b', 0.4, 'unreachable']]) {
    const clock = virtual();
    const sent = [];
    const send = (host) => { sent.push(host); return new Promise((r) => clock.at(clock.now() + after * 1000, () => r({ error: new Error('none') }))); };
    let result = null;
    hedged({ first: 'a', second, send, classify: (o) => (o.error ? 'unreachable' : 'taken'), timers: clock.timers }).then((r) => { result = r; });
    await clock.run();
    assert.equal(result.cls, want);
    assert.equal(result.hedged, false);
    assert.deepEqual(sent, ['a']);
  }
});

// 28.12 (SDK 4.0.5, the hedged connect; 34.4 item 2 as contract 4774a27 reads it): no request is cut for having no
// status; after the second request, the next host each 10 s while no request has a status, and at once when one ends
// unreachable (at most one per host); the budget (30 s, or 10 s after the last start) closes every request still
// without a status
async function stagger(plan, opts = {}) {
  const clock = virtual();
  const sent = {}, cancelled = new Set();
  // plan[host]: [seconds after its request, 'taken' | 'unreachable' (a 503) | 'none' (no answer)]; absent: never
  const send = (host, signal) => {
    sent[host] = clock.now();
    const p = plan[host];
    return new Promise((resolve) => {
      const e = p ? clock.at(clock.now() + p[0] * 1000, () => resolve(p[1] === 'none' ? { error: new Error('none') } : { res: { status: p[1] === 'taken' ? 200 : 503 }, cls: p[1] })) : null;
      if (signal) signal.addEventListener('abort', () => { cancelled.add(host); if (e) e.on = false; resolve({ error: new Error('cancelled') }); }, { once: true });
    });
  };
  let result = null, at = null;
  hedged({ first: 'a', second: 'b', more: ['c', 'd'], send, classify: (one) => (one.error ? 'unreachable' : one.cls), timers: clock.timers,
    staggerMs: 10_000, budgetMs: 30_000, ...opts }).then((r) => { result = r; at = clock.now(); });
  await clock.run();
  return { result, at, sent, cancelled };
}

test('28.12: a first status at 12 s is taken, nothing cut before it; the hosts started at 1.5 and 11.5 s are cancelled', async () => {
  const { result, at, sent, cancelled } = await stagger({ a: [12, 'taken'] });
  assert.deepEqual(sent, { a: 0, b: 1500, c: 11_500 });
  assert.deepEqual([result.decidedBy, result.cls, at], ['first', 'taken', 12_000]);
  assert.deepEqual(result.results.map((x) => [x.host, x.noStatus]), [['a', false], ['b', true], ['c', true]]);
  assert.ok(cancelled.has('b') && cancelled.has('c'));
});

test('28.12: every host silent: starts at 0, 1.5, 11.5 and 21.5 s, every one closed at the budget (31.5 s, 10 s after the last)', async () => {
  const { result, at, sent } = await stagger({});
  assert.deepEqual(sent, { a: 0, b: 1500, c: 11_500, d: 21_500 });
  assert.equal(at, 31_500);
  assert.deepEqual([result.cls, result.both, result.host, result.decidedBy], ['unreachable', true, 'a', null]);
  assert.ok(result.results.every((x) => x.noStatus && x.one.error.budget), 'each closed with no status by the budget');
});

test('28.12: a request that ends unreachable after the second sends the next host the request at once', async () => {
  const { result, at, sent } = await stagger({ b: [1.5, 'unreachable'], c: [0.2, 'taken'] });
  assert.deepEqual(sent, { a: 0, b: 1500, c: 3000 });
  assert.deepEqual([result.host, result.decidedBy, at], ['c', 'later', 3200]);
});

test('28.12: with no stagger (34.4 alone) two requests at most, both closed at the budget', async () => {
  const { result, at, sent } = await stagger({}, { staggerMs: null });
  assert.deepEqual(sent, { a: 0, b: 1500 });
  assert.deepEqual([at, result.both], [30_000, true]);
});
