// The last good start and the fallback report: the loader's
// frame choice (sdk4/loader/link.js) with a window and a document standing in for the browser's, the kept state and
// the reports (sdk4/loader/client.js), the codes and families (sdk4/shared/updates48.js) against the contract's
// vectors, the engine order (sdk4/frame/engine-loader.js) and the issue the frame sends (web/platform/client.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openFrame, GOOD_AFTER_MS, SLOW_UNTIL_MS } from '../../sdk4/loader/link.js';
import { readApps, isBad, markGood, markBad, noteFell, sendFell, frameFailure, BAD_MS } from '../../sdk4/loader/client.js';
import { parseCode, appCode, engineCode, browserFamily, osFamily, reportDetail } from '../../sdk4/shared/updates48.js';
import { HELLO, FAIL, API } from '../../sdk4/shared/protocol.js';
import { appOf } from '../../sdk4/frame/frame.js';

const V = JSON.parse(readFileSync(new URL('../vectors48/frame_updates_48.json', import.meta.url), 'utf8'));
const W = 'https://web.test';
const G = 'a1b2c3d4e5f6', X = 'b0b0b0b0b002';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function browser() {
  const listeners = new Set(), frames = [];
  const doc = {
    createElement: () => {
      const f = { style: {}, setAttribute() {}, removed: false, posted: [], remove() { f.removed = true; } };
      f.contentWindow = { postMessage: (msg, origin, ports) => f.posted.push({ msg, origin, ports }) };
      return f;
    },
    body: { appendChild: (f) => frames.push(f) },
  };
  const win = { location: { origin: 'https://site.example' }, document: doc, MessageChannel,
    addEventListener: (t, fn) => listeners.add(fn), removeEventListener: (t, fn) => listeners.delete(fn) };
  const say = (frame, data) => { for (const fn of [...listeners]) fn({ source: frame.contentWindow, origin: W, data }); };
  const hello = (frame, app, nonce = 'n1') => say(frame, { ql: HELLO, api: API, nonce, ...(app ? { app } : {}) });
  return { win, doc, frames, say, hello, listening: () => listeners.size };
}
const closePorts = (b) => { for (const f of b.frames) for (const x of f.posted) for (const pt of x.ports || []) pt.close(); };
const open = (b, extra = {}) => openFrame({ key: 'qlk_v1_k', frameBases: [W], apiUrl: 'https://api.test', win: b.win, doc: b.doc, timeoutMs: 3000, goodAfterMs: 40, slowUntilMs: 120, ...extra });

// a localStorage for the loader's state
function storage() {
  const m = new Map();
  globalThis.localStorage = { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
  return m;
}

test('the defaults: the good app\'s frame 2.5 s after a host\'s own frame gave no hello; the slow check ends 8 s after it opened', () => {
  assert.equal(GOOD_AFTER_MS, 2500);
  assert.equal(SLOW_UNTIL_MS, 8000);
  assert.equal(BAD_MS, 24 * 3600 * 1000);
});

test('the frame\'s app id comes from its module\'s URL; none elsewhere', () => {
  assert.equal(appOf(`${W}/4/app/${G}/frame-main.js`), G);
  assert.equal(appOf('http://127.0.0.1:8792/frame-main.js'), null);
});

test('no good app: a hello is accepted as before, whatever app it names, and no good frame is opened', async () => {
  const b = browser();
  const p = open(b, { declines: () => true });
  b.hello(b.frames[0], X);
  const link = await p;
  assert.equal(link.app, X);
  assert.equal(link.viaGood, false);
  await wait(80);
  assert.equal(b.frames.length, 1);
  closePorts(b);
});

test('48.3 item 3: a hello naming a bad app is not answered; the good app\'s frame (?app=<good>) opens at once on the host and wins', async () => {
  const b = browser();
  const p = open(b, { good: G, declines: (a) => a === X });
  b.hello(b.frames[0], X);
  assert.equal(b.frames[0].removed, true, 'the bad app\'s frame removed');
  assert.equal(b.frames[0].posted.length, 0, 'never answered');
  assert.equal(b.frames.length, 2);
  assert.equal(b.frames[1].src, `${W}/4/frame/qlk_v1_k?app=${G}`);
  b.hello(b.frames[1], G, 'n2');
  const link = await p;
  assert.equal(link.app, G);
  assert.equal(link.viaGood, true);
  assert.equal(link.declined, X);
  closePorts(b);
});

test('48.3 item 4: no hello from the host\'s own frame in time: the good app\'s frame beside it; it wins; the own frame kept unanswered, then reported as not started', async () => {
  const b = browser();
  const fell = [];
  const p = open(b, { good: G, onFell: (x) => fell.push(x) });
  await wait(60);
  assert.equal(b.frames.length, 2, 'the good app\'s frame opened beside');
  assert.equal(b.frames[1].src, `${W}/4/frame/qlk_v1_k?app=${G}`);
  b.hello(b.frames[1], G, 'n2');
  const link = await p;
  assert.equal(link.viaGood, true);
  assert.equal(b.frames[0].removed, false, 'kept for the slow check');
  await wait(140);
  assert.equal(b.frames[0].removed, true);
  assert.deepEqual(fell, [{ failed: null, cause: 'hello' }]);
  assert.equal(b.listening(), 1, 'only the link\'s own fail listener is left');
  closePorts(b);
});

test('48.3 item 4: the host\'s own frame was only slow (its hello before the slow check ends): no report, no mark', async () => {
  const b = browser();
  const fell = [];
  const p = open(b, { good: G, onFell: (x) => fell.push(x) });
  await wait(60);
  b.hello(b.frames[1], G, 'n2');
  await p;
  b.hello(b.frames[0], X, 'n1');
  await wait(140);
  assert.deepEqual(fell, []);
  assert.equal(b.frames[0].removed, true);
  assert.equal(b.frames[0].posted.length, 0, 'never answered');
  closePorts(b);
});

test('the host\'s own frame answers first: no good frame is opened', async () => {
  const b = browser();
  const p = open(b, { good: G, declines: () => false });
  b.hello(b.frames[0], G);
  const link = await p;
  assert.equal(link.viaGood, false);
  await wait(80);
  assert.equal(b.frames.length, 1);
  closePorts(b);
});

test('48.3 item 5: a forced app opens only that app\'s frame; the frame\'s fail message fails the calls in flight as the frame\'s', async () => {
  const b = browser();
  const p = open(b, { app: G });
  assert.equal(b.frames[0].src, `${W}/4/frame/qlk_v1_k?app=${G}`);
  b.hello(b.frames[0], G, 'nz');
  const link = await p;
  const call = link.rpc.call('init', {});
  b.say(b.frames[0], { ql: FAIL, api: API, nonce: 'other', why: 'worker' });
  b.say(b.frames[0], { ql: FAIL, api: API, nonce: 'nz', why: 'worker' });
  await assert.rejects(call, (e) => e.code === 'engine_failed' && e.qlFrameFail === true && frameFailure(e));
  link.close();
  closePorts(b);
});

test('which failures are the frame\'s own: its Worker did not start, or a script error of its code; never the model, memory, the engine\'s support or an answer of Quran Lab', () => {
  assert.equal(frameFailure({ code: 'engine_failed', qlFrameFail: true }), true);
  for (const n of ['TypeError', 'ReferenceError', 'SyntaxError']) assert.equal(frameFailure({ code: 'engine_failed', qlCause: { stage: 'session', reason: 'other', errorName: n } }), true, n);
  assert.equal(frameFailure({ code: 'engine_failed', qlCause: { stage: 'model_open', reason: 'engine' } }), false, 'the Core\'s open (the model)');
  assert.equal(frameFailure({ code: 'engine_failed', qlCause: { stage: 'model_open', reason: 'memory' } }), false);
  assert.equal(frameFailure({ code: 'engine_failed', qlCause: { stage: 'session', reason: 'other', errorName: 'RangeError' } }), false, 'a RangeError is memory as often as code');
  assert.equal(frameFailure({ code: 'runtime_unsupported', qlCause: { stage: 'runtime', reason: 'wasm_compile' } }), false, 'the browser\'s engine support');
  for (const code of ['needs_connection', 'download_failed', 'invalid_key', 'server_rejected', 'sdk_too_old', 'model_unavailable']) assert.equal(frameFailure({ code, qlCause: { errorName: 'TypeError' } }), false, code);
});

test('the kept state: good, bad for 24 hours, at most 4 bad, nothing else; the contract\'s loader_state cases', () => {
  const m = storage();
  const t = 1_797_000_000_000;
  markGood(G, t - 1000);
  markBad(X, 'init', t - 500);
  let s = readApps(t);
  assert.deepEqual(s.good, { app: G, at: t - 1000 });
  assert.equal(isBad(s, X, t), true);
  assert.equal(isBad(s, X, t + BAD_MS), false, 'a day later');
  assert.equal(isBad(s, G, t), false);
  markGood(X, t);
  s = readApps(t);
  assert.equal(s.good.app, X);
  assert.equal(s.bad[X], undefined, 'a good start clears its bad mark');
  for (let i = 0; i < 6; i++) markBad(`c0ffee0000${i}${i}`, 'open', t + i);
  assert.equal(Object.keys(readApps(t + 10).bad).length, 4);
  markBad('not-an-app', 'init', t);
  assert.ok(!JSON.parse(m.get('quranlab.sdk4.apps')).bad['not-an-app']);
  for (const c of V.loader_state) {
    const st = { v: 1, good: c.state.good, bad: c.state.bad };
    const ans = c.hello_app && /^[0-9a-f]{12}$/.test(c.hello_app) && isBad(st, c.hello_app, c.now) ? 'decline' : 'accept';
    assert.equal(ans, c.answer, c.name);
  }
});

test('the reports: kept until a frame takes them (one per code and day, at most 8); an older frame that has no fell call leaves them', async () => {
  const m = storage();
  noteFell(appCode(X, 'init', G), Date.UTC(2026, 11, 10));
  noteFell(appCode(X, 'init', G), Date.UTC(2026, 11, 10));
  noteFell(appCode(null, 'hello', G), Date.UTC(2026, 11, 10));
  assert.equal(JSON.parse(m.get('quranlab.sdk4.fell')).length, 2);
  // (the stored days are the test's, which readFell keeps only within 7 days of now: write them as today's)
  const today = new Date().toISOString().slice(0, 10);
  m.set('quranlab.sdk4.fell', JSON.stringify(JSON.parse(m.get('quranlab.sdk4.fell')).map((r) => ({ ...r, day: today }))));
  const old = { call: async () => { throw Object.assign(new Error('unknown call fell'), { code: 'invalid_argument' }); } };
  await sendFell(old);
  assert.equal(JSON.parse(m.get('quranlab.sdk4.fell')).length, 2, 'kept for the next frame');
  const seen = [];
  await sendFell({ call: async (op, a) => { seen.push(op, a.fell.map((r) => r.code)); return { took: a.fell.length }; } });
  assert.deepEqual(seen, ['fell', [`app:${X}:init:${G}`, `app:unknown:hello:${G}`]]);
  assert.equal(m.has('quranlab.sdk4.fell'), false, 'taken: dropped');
});

test('the codes of 48.5 against the contract\'s vectors; the loader and the frame make only valid ones', () => {
  for (const c of V.codes) assert.deepEqual(parseCode(c.code), c.parsed, c.code);
  assert.equal(appCode(X, 'init', G), `app:${X}:init:${G}`);
  assert.equal(appCode(null, 'cache', G), `app:unknown:cache:${G}`);
  assert.equal(appCode(G, 'init', G), null, 'never to itself');
  assert.equal(engineCode('20261210.0123456789ab', 'fetch', '20261118.4b211eb5e29a'), 'engine:20261210.0123456789ab:fetch:20261118.4b211eb5e29a');
  assert.equal(engineCode('20261210.0123456789ab', 'memory', '20261118.4b211eb5e29a'), null);
});

test('the families: user agents and client hints of the browsers 48.5 names', () => {
  const ua = (s, extra = {}) => ({ userAgent: s, ...extra });
  const cases = [
    [ua('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'), 'chrome', 'windows'],
    [ua('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0'), 'edge', 'windows'],
    [ua('Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:133.0) Gecko/20100101 Firefox/133.0'), 'firefox', 'macos'],
    [ua('Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1'), 'safari', 'ios'],
    [ua('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15', { maxTouchPoints: 5 }), 'safari', 'ios'],
    [ua('Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/26.0 Chrome/122.0.0.0 Mobile Safari/537.36'), 'samsung', 'android'],
    [ua('Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'), 'chrome', 'chromeos'],
    [ua('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 OPR/115.0.0.0'), 'opera', 'linux'],
    [{ userAgent: 'x', userAgentData: { brands: [{ brand: 'Not A Brand' }, { brand: 'Google Chrome' }], platform: 'Android' } }, 'chrome', 'android'],
    [{ userAgent: '' }, 'other', 'other'],
  ];
  for (const [nav, b, o] of cases) {
    assert.equal(browserFamily(nav), b, nav.userAgent);
    assert.equal(osFamily(nav), o, nav.userAgent);
  }
  assert.deepEqual(reportDetail('4.1.1', cases[0][0]), { browser: 'chrome', os: 'windows', loader: '4.1.1' });
  assert.equal(reportDetail(null, cases[0][0]).loader, '0.0.0');
});

// ---- the frame's side ----
import { loadEngine } from '../../sdk4/frame/engine-loader.js';
import { QuranLab } from '../../web/platform/client.js';
import { Controller } from '../../sdk4/frame/controller.js';

test('48.4: the engine order is the config\'s build, its previous, this site\'s last good build, then the built-in one, each once', async () => {
  const asked = [];
  const fetch = async (url) => { asked.push(url); return new Response('{}', { status: 404 }); };
  const config = { web: { engine: { current: '20261210.0000000000c1', previous: '20261201.0000000000a1' } } };
  let err = null;
  try { await loadEngine({ base: 'https://web.test/4/engine/', config, pinned: [], fetch, builtIn: '20261118.0000000000b1', good: '20261205.0000000000d1' }); } catch (e) { err = e; }
  assert.deepEqual(err.failures.map((f) => f.id), ['20261210.0000000000c1', '20261201.0000000000a1', '20261205.0000000000d1', '20261118.0000000000b1']);
  asked.length = 0;
  try { await loadEngine({ base: 'https://web.test/4/engine/', config, pinned: [], fetch, builtIn: '20261118.0000000000b1', good: '20261201.0000000000a1' }); } catch (e) { err = e; }
  assert.equal(err.failures.length, 3, 'the good build is the previous one: tried once');
  try { await loadEngine({ base: 'https://web.test/4/engine/', config, pinned: [], fetch, builtIn: null, good: '../x' }); } catch (e) { err = e; }
  assert.deepEqual(err.failures.map((f) => f.id), ['20261210.0000000000c1', '20261201.0000000000a1'], 'a good id that is no engine id is not used');
});

function client() {
  const kv = new Map();
  return Object.assign(Object.create(QuranLab.prototype), {
    issuesOn: true, config: { flags: {} }, platform: 'web', appVersion: '2.4.0', clock: () => Date.UTC(2026, 11, 10, 12),
    telemetry: { device: { os_major: 10, class: 'browser' } },
    state: { get: (k) => (kv.has(k) ? JSON.parse(JSON.stringify(kv.get(k))) : null), set: (k, v) => kv.set(k, v) }, kv,
  });
}

test('48.5: the frame\'s update_failed issue: the code, the closed detail, no revision; once per code and day; flags.issues false sends none', () => {
  const c = client();
  const d = { browser: 'chrome', os: 'windows', loader: '4.1.1' };
  assert.equal(c.reportFellBack(`app:${X}:init:${G}`, d), true);
  assert.equal(c.reportFellBack(`app:${X}:init:${G}`, d), false, 'the same code the same day');
  assert.equal(c.reportFellBack(`app:${X}:init:${G}`, d, '2026-12-08'), true, 'the loader\'s report of another day');
  assert.equal(c.reportFellBack(`app:${X}:init:${G}`, d, '2026-11-01'), false, 'older than 7 days: today\'s, already sent');
  assert.equal(c.reportFellBack('trial:open:crash', d), false, 'not a 48.5 code');
  const q = c.kv.get('issues.queue');
  assert.equal(q.length, 2);
  assert.deepEqual(q[0], { day: '2026-12-10', platform: 'web', sdk_version: q[0].sdk_version, app_version: '2.4.0', os_version: '10', device_class: 'browser', backend: 'exact',
    kind: 'update_failed', code: `app:${X}:init:${G}`, detail: d });
  assert.equal(q[1].day, '2026-12-08');
  const off = client();
  off.config = { flags: { issues: false } };
  assert.equal(off.reportFellBack(`app:${X}:init:${G}`, d), false);
});

test('48.4, 48.5: the controller reports each engine build it fell back from, and takes the loader\'s reports (fell)', () => {
  const sent = [];
  const ctl = Object.assign(Object.create(Controller.prototype), { o: { loaderVersion: '4.1.1' }, ql: { reportFellBack: (code, detail, day) => sent.push({ code, detail, day }), flush: async () => 0 } });
  ctl._engineFellBack([{ id: '20261210.0123456789ab', cause: 'fetch' }, { id: '20261118.4b211eb5e29a', cause: 'sha256' }], '20261118.4b211eb5e29a');
  assert.deepEqual(sent.map((s) => s.code), ['engine:20261210.0123456789ab:fetch:20261118.4b211eb5e29a']);
  assert.equal(sent[0].detail.loader, '4.1.1');
  sent.length = 0;
  const r = ctl.fell({ fell: [{ code: `app:${X}:init:${G}`, day: '2026-12-09', loader: '4.1.1' }, { code: 'engine:20261210.0123456789ab:fetch:20261118.4b211eb5e29a' }, { code: 'nonsense' }, null] });
  assert.deepEqual(r, { took: 1 }, 'only the loader\'s app codes');
  assert.deepEqual(sent.map((s) => [s.code, s.day]), [[`app:${X}:init:${G}`, '2026-12-09']]);
});
