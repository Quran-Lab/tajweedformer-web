// Contract section 52 (MODEL_HEADS_52.md): heads from the model's manifest. The model's heads are the twelve, then the
// build's own, as the Core gives them (52.5); a Session selects by the open model's names, refuses any other with
// invalid_argument (52.6), and its Heads pass every selected head through by name. Here:
//   - test/vectors52/heads_52.json (the contract's vectors, a copy of 0888409 pinned by its SHA-256): the defaults, and
//     every `selection` case against the loader's selection and the frame's mask;
//   - TajweedHeads over a model of fourteen heads, and the 3.x path's words for the twelve;
//   - end to end in Node (the loader's classes in a stand-in page, the frame's Controller, the packaged engine with the
//     head calls of 52.5 added by helpers/heads-standin.mjs, the fake API and CDN of the contract's test keys): a build
//     with two heads of its own reaches the app by name, chunk by chunk and for the whole take; the packaged engine as
//     it is (no head calls, the web's engines up to now) gives exactly the twelve.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { selectHeads, TajweedHeads, DEFAULT_HEADS, HEAD_NAMES, unknownHead } from '../../web/api/heads.js';
import { invalid } from '../../web/api/errors.js';
import { MODEL_HEADS } from '../../web/tajweed/heads.js';
import { modelMask } from '../../sdk4/frame/core.js';
import { fakeServer, patient } from './helpers/fake-api.mjs';
import { loadEngine, testBuild } from './helpers/env.mjs';
import { installPage } from './helpers/page.mjs';
import { headsEngine, standinRow, SAID_HEADS } from './helpers/heads-standin.mjs';
import { Controller } from '../../sdk4/frame/controller.js';
import { MemoryFiles, MemoryKV } from '../../sdk4/frame/stores.js';
import { TajweedClient } from '../../sdk4/loader/client.js';

const RAW = readFileSync(new URL('../vectors52/heads_52.json', import.meta.url));
const V = JSON.parse(RAW.toString('utf8'));
// quranlab-contract 0888409 (1.36.1, branch analytics-teacher-check), sdk_4.0.0/vectors/heads_52.json
const CONTRACT_SHA256 = 'eeb39bda1565d5893d03709ec99528d31d7f42c7aa3fb26a5e8a00f1374bc1f2';

// a model's heads from the vectors' names: the twelve, and the said pair as 52.3's example declares them
const SAID_PAIR = { said_log_probs: { name: 'said_log_probs', kind: 'ctc', frameMs: 40, classes: 38, classNames: null },
  inter3_log_probs: { name: 'inter3_log_probs', kind: 'ctc', frameMs: 40, classes: 38, classNames: null } };
const modelOf = (names) => names.map((n, i) => (i < MODEL_HEADS.length ? MODEL_HEADS[i] : SAID_PAIR[n]));

test('heads_52.json is the contract\'s copy', () => {
  assert.equal(createHash('sha256').update(RAW).digest('hex'), CONTRACT_SHA256);
  assert.equal(V.section, 'MODEL_HEADS_52.md');
});

test('52.2: the twelve and the default selection are the contract\'s', () => {
  assert.deepEqual(MODEL_HEADS.map((h) => ({ name: h.name, kind: h.kind, frame_ms: h.frameMs, classes: h.classes, class_names: h.classNames ? [...h.classNames] : null })), V.defaults);
  assert.deepEqual([...DEFAULT_HEADS], V.default_selection);
  assert.deepEqual([...HEAD_NAMES], V.defaults.map((h) => h.name));
});

for (const c of V.selection.cases) {
  test(`52.6 selection: ${c.model} model, heads ${JSON.stringify(c.heads)}`, () => {
    const model = modelOf(V.selection.models[c.model]);
    if (c.expect.refused) {
      assert.throws(() => selectHeads(c.heads, model), (e) => e.code === c.expect.refused && e.message === invalid(c.expect.message).message);
      return;
    }
    const names = selectHeads(c.heads, model);
    assert.deepEqual(names, c.expect.names);
    assert.equal(modelMask(model, names), c.expect.mask);
  });
}

test('the 3.x path (no model list): the twelve, and the words it always had', () => {
  assert.deepEqual(selectHeads('all'), [...HEAD_NAMES]);
  assert.throws(() => selectHeads(['said_log_probs']), (e) => e.message === invalid(`unknown head "said_log_probs"; the heads are ${HEAD_NAMES.join(', ')}`).message);
  const h = new TajweedHeads({ log_probs: new Float32Array(2 * 38), said_log_probs: new Float32Array(2 * 38) }, 2, null);
  assert.deepEqual(h.names, ['log_probs'], 'a head the twelve do not have is not one of these Heads');
  assert.throws(() => h.get('said_log_probs'), /the heads are log_probs, inter1_log_probs/);
});

test('TajweedHeads over a model of fourteen heads: names in the model\'s order, get and greedy by name', () => {
  const model = modelOf(V.selection.models.said);
  const n40 = 6;
  const said = new Float32Array(n40 * 38);
  for (let r = 0; r < n40; r++) said.set(standinRow(SAID_PAIR.said_log_probs, r), r * 38);
  const h = new TajweedHeads({ said_log_probs: said, log_probs: new Float32Array(n40 * 38), gem: new Float32Array(2 * n40 * 2) }, n40, null, { heads: model });
  assert.deepEqual(h.names, ['log_probs', 'gem', 'said_log_probs']);
  assert.deepEqual(h.get('said_log_probs'), { name: 'said_log_probs', kind: 'ctc', frameMs: 40, frames: n40, classes: 38, values: said });
  assert.equal(h.get('inter3_log_probs'), null, 'a head of the model this take did not compute');
  assert.deepEqual(h.greedy('said_log_probs').map((t) => [t.id, t.firstMs, t.lastMs]), [[1, 0, 80], [2, 120, 200]]);
  assert.throws(() => h.get('no_such_head'), (e) => e.code === 'invalid_argument' && e.message === invalid(unknownHead('no_such_head', model.map((x) => x.name))).message);
  assert.throws(() => h.greedy('gem'), /gem is not a CTC head/);
});

// ---------- end to end ----------

const engine = await loadEngine();
const dir = testBuild();
const skip = !engine ? 'no packaged engine (python scripts/build_web4.py engine)' : !dir ? 'no protected test build (QL_TEST_BUILD)' : false;

function noise(seconds, seed = 1) {
  const out = new Float32Array(16000 * seconds);
  let x = seed;
  for (let i = 0; i < out.length; i++) { x = (x * 1103515245 + 12345) >>> 0; out[i] = ((x / 2 ** 32) - 0.5) * 0.05; }
  return out;
}

// one page load with the frame's Controller on `eng`: the loader's Client, fn(client, reports), the page gone
async function page(eng, fn) {
  const srv = await fakeServer({ cdnDir: dir });
  const reports = [];
  const p = installPage({ controller: () => {
    const ctl = patient(new Controller({ key: srv.apiKey, site: srv.site, apiUrl: 'https://api.test', modelsUrl: 'https://cdn.test/models', fetch: srv.fetch,
      files: new MemoryFiles(), kv: new MemoryKV(), engine: eng, trustedKeys: [srv.trustedKey], turnstile: srv.turnstile, autoSend: false }));
    const takeReport = ctl.takeReport.bind(ctl);
    ctl.takeReport = (a) => { reports.push(a.data); return takeReport(a); };
    return ctl;
  } });
  let client = null;
  try {
    client = await TajweedClient.create({ key: srv.apiKey });
    return await fn(client, reports);
  } finally {
    if (client) await client.close().catch(() => {});
    p.close();
  }
}

const until = async (f, ms = 5000) => { const t = Date.now(); while (!f() && Date.now() - t < ms) await new Promise((r) => setTimeout(r, 10)); return f(); };

test('a build with heads of its own: model.heads lists them, a Session gets them by name, chunk by chunk and for the take', { skip }, async () => {
  const eng = headsEngine(engine);
  await page(eng, async (client, reports) => {
    const model = await client.model();
    assert.deepEqual(model.heads.map((h) => h.name), [...HEAD_NAMES, 'said_log_probs', 'said_class']);
    assert.deepEqual(model.heads[12], SAID_HEADS[0]);
    assert.deepEqual({ ...model.heads[13], classNames: [...model.heads[13].classNames] }, { ...SAID_HEADS[1], classNames: ['same', 'swapped', 'unsure'] });
    assert.ok(Object.isFrozen(model.heads) && Object.isFrozen(model.heads[12]));
    assert.deepEqual(model.heads.slice(0, 12), [...MODEL_HEADS]);

    const chunkSaid = [], chunkClass = [];
    const s = model.session({ heads: ['said_log_probs', 'said_class', 'gem'], onChunk: (c) => {
      const a = c.heads.get('said_log_probs'), b = c.heads.get('said_class');
      if (c.endMs > c.startMs) { assert.ok(a && b, `chunk ${c.index} holds both build heads`); chunkSaid.push(a.values); chunkClass.push(b.values); assert.equal(a.frames * 2, b.frames); }
    } });
    s.push(noise(2));
    const heads = await s.finish();
    // (timing_log_probs runs for speech and is handed over only when selected)
    assert.deepEqual(heads.names, ['log_probs', 'gem', 'said_log_probs', 'said_class']);
    const said = heads.get('said_log_probs'), cls = heads.get('said_class');
    assert.equal(said.kind, 'ctc');
    assert.equal(said.frameMs, 40);
    assert.equal(said.frames, heads.get('log_probs').frames);
    assert.ok(said.frames >= 40, `${said.frames} frames`);
    assert.deepEqual(said.values, eng.made.said_log_probs, 'the take\'s said head is the values the Core kept');
    assert.deepEqual(cls, { name: 'said_class', kind: 'attribute', frameMs: 20, frames: 2 * said.frames, classes: 3, values: eng.made.said_class });
    // the chunks' rows, joined, are the take's
    const join = (xs) => { const o = new Float32Array(xs.reduce((n, x) => n + x.length, 0)); let at = 0; for (const x of xs) { o.set(x, at); at += x.length; } return o; };
    assert.deepEqual(join(chunkSaid), said.values);
    assert.deepEqual(join(chunkClass), cls.values);
    // greedy over the said head: a token every 3 frames
    const g = heads.greedy('said_log_probs');
    assert.equal(g.length, Math.ceil(said.frames / 3));
    assert.deepEqual(g.slice(0, 3).map((t) => [t.id, t.firstMs, t.lastMs]), [[1, 0, 80], [2, 120, 200], [3, 240, 320]]);
    assert.throws(() => heads.greedy('said_class'), /said_class is not a CTC head/);

    // 'all': every head of the model; the telemetry counts the twelve's tokens only (52.6 item 5)
    const all = model.session({ heads: 'all' });
    all.push(noise(1, 7));
    const h2 = await all.finish();
    assert.deepEqual(h2.names, model.heads.map((h) => h.name));
    assert.ok(await until(() => reports.length >= 2), 'two take reports');
    const tokens = reports[reports.length - 1].tokens;
    assert.deepEqual(Object.keys(tokens).sort(), ['id_log_probs', 'inter1_log_probs', 'inter4_log_probs', 'log_probs', 'timing_log_probs']);

    // a name the model does not have: refused before anything runs, naming the model's heads
    const names = model.heads.map((h) => h.name);
    assert.throws(() => model.session({ heads: ['said_log_probs', 'no_such_head'] }),
      (e) => e.code === 'invalid_argument' && e.message === invalid(unknownHead('no_such_head', names)).message);
  });
});

test('an engine without the head calls: exactly the twelve, and a build head\'s name is refused', { skip }, async () => {
  const eng = headsEngine(engine, { calls: false });
  await page(eng, async (client) => {
    const model = await client.model();
    assert.deepEqual(model.heads, MODEL_HEADS);
    assert.throws(() => model.session({ heads: ['said_log_probs'] }),
      (e) => e.code === 'invalid_argument' && e.message === invalid(unknownHead('said_log_probs', [...HEAD_NAMES])).message);
    const s = model.session({ heads: 'all' });
    s.push(noise(1, 3));
    const heads = await s.finish();
    assert.deepEqual(heads.names, [...HEAD_NAMES]);
    for (const n of HEAD_NAMES) assert.ok(heads.get(n).values.length > 0, n);
  });
});
