// Up to 4.0.5 the frame stored each file by its decoded path only, so after a new build of an installed version (the same
// paths, another key) the device forms on the device are the other build's and fail their tag at qlc_model_open
// (E_FILE, detail tag): "The model folder is damaged" on every web app. The open now drops this build's device forms
// once, installs them again from its CDN forms and opens again; a second failure is the error as before.
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { fakeServer, as40x, derivedBuild } from './helpers/fake-api.mjs';
import { loadEngine, testBuild } from './helpers/env.mjs';
import { Controller } from '../../sdk4/frame/controller.js';
import { MemoryFiles, MemoryKV, buildOf } from '../../sdk4/frame/stores.js';
import { QLC, CoreError } from '../../sdk4/frame/core.js';
import { errorOf } from '../../sdk4/frame/serve.js';

const engine = await loadEngine();
const dir = testBuild();
const skip = !engine ? 'no packaged engine' : !dir ? 'no protected test build (QL_TEST_BUILD)' : false;

async function session(srv, { files, kv, o = {} }) {
  const c = new Controller({ key: srv.apiKey, site: srv.site, apiUrl: 'https://api.test', modelsUrl: 'https://cdn.test/models', fetch: srv.fetch,
    files, kv, engine, trustedKeys: [srv.trustedKey], turnstile: srv.turnstile, autoSend: false, ...o });
  await c.init();
  return c;
}
// every stored device form with one byte changed in its middle: as another build's forms, its tag fails
function spoil(files) {
  let n = 0;
  for (const [k, v] of files.files) {
    if (!k.startsWith(`${QLC.FORM_DEVICE}\n`) || !v || v.length < 64) continue;
    const at = v.length >> 1;
    if (v instanceof Uint8Array) v[at] ^= 0xff;
    else { const size = v.chunks[0].length; v.chunks[Math.floor(at / size)][at % size] ^= 0xff; }
    n++;
  }
  return n;
}

test('device forms that fail their tag at the open are installed again once, and the model opens', { skip }, async () => {
  const srv = await fakeServer({ cdnDir: dir });
  const files = new MemoryFiles(), kv = new MemoryKV();
  const a = await session(srv, { files, kv });
  const first = await a.openModel();
  assert.ok(first.bytesDownloaded > 0);
  await a.close();
  assert.ok(spoil(files) > 0, 'device forms stored');
  const b = await session(srv, { files, kv });
  let r;
  try { r = await b.openModel(); } catch (e) { assert.fail(`the open failed: ${errorOf(e).code} ${e.message}`); }
  assert.ok(r.bytesDownloaded === 0 || r.bytesDownloaded > 0);
  // the files were installed again: a third page opens with nothing to download and no repair
  await b.close();
  const c = await session(srv, { files, kv });
  const r3 = await c.openModel();
  assert.equal(r3.bytesDownloaded, 0);
  await c.close();
});

test('a device form that still fails after the repair is model_invalid as before, with no loop', { skip }, async () => {
  const srv = await fakeServer({ cdnDir: dir });
  const files = new MemoryFiles(), kv = new MemoryKV();
  const a = await session(srv, { files, kv });
  await a.openModel();
  await a.close();
  const read = files.read.bind(files);
  // every read of a device form gives changed bytes: the reinstalled forms fail too
  files.read = (form, path, off, dst) => {
    const ok = read(form, path, off, dst);
    if (ok && form === QLC.FORM_DEVICE && dst && dst.length > 0) dst[dst.length >> 1] ^= 0xff;
    return ok;
  };
  const b = await session(srv, { files, kv });
  let code = null;
  try { await b.openModel(); } catch (e) { code = errorOf(e).code; }
  assert.equal(code, 'model_invalid');
  await b.close();
});

// 4.1.0: each build's files under its build (stores.js inBuild); what a 4.0.x SDK stored by decoded path alone is read
// as the build the kept lease is for while its tags pass (no download, offline too), and dropped whole, the build
// installed again under its own names, when they fail (Controller._layout, _open)
test('4.0.x files whose tags pass are read as the kept lease\'s build: the model opens with no download and nothing moves', { skip }, async () => {
  const srv = await fakeServer({ cdnDir: dir });
  const files = new MemoryFiles(), kv = new MemoryKV();
  const a = await session(srv, { files, kv });
  await a.openModel();
  await a.close();
  as40x(files, kv);
  assert.ok((await files.list()).every((x) => buildOf(x.path) === null), 'a 4.0.x device');
  const b = await session(srv, { files, kv });
  assert.equal(b.state.get('files.legacy').build, srv.build);
  const r = await b.openModel();
  assert.equal(r.bytesDownloaded, 0, 'nothing downloaded');
  assert.ok((await files.list()).every((x) => buildOf(x.path) === null), 'read where they lie');
  await b.close();
});

test('4.0.x files whose tags fail are dropped whole and the build installed again under its own names, once', { skip }, async () => {
  const srv = await fakeServer({ cdnDir: dir });
  const files = new MemoryFiles(), kv = new MemoryKV();
  const a = await session(srv, { files, kv });
  await a.openModel();
  await a.close();
  as40x(files, kv);
  assert.ok(spoil(files) > 0);
  const b = await session(srv, { files, kv });
  const before = srv.state.downloads;
  await b.openModel();
  assert.ok(srv.state.downloads > before, 'downloaded again (the repair\'s bytes are not in bytesDownloaded, as before)');
  assert.deepEqual([...new Set((await files.list()).map((x) => buildOf(x.path)))], [srv.build], 'every file under its build, none of 4.0.x left');
  assert.equal(b.state.get('files.legacy'), null);
  await b.close();
  const c = await session(srv, { files, kv });
  assert.equal((await c.openModel()).bytesDownloaded, 0);
  await c.close();
});

// with no kept lease and several manifests stored (every device that took a new build of its version),
// the 4.0.x files are never dropped for the ambiguity: they are read as the first candidate (the config's build, then
// the others, newest first), the Core's tags at the open decide, a tag failure tries the next, and only when every
// candidate failed are they dropped and the build installed under its own name
const sha40 = (b) => createHash('sha256').update(b).digest('hex').slice(0, 40);
async function device40x(srv, n) {
  const files = new MemoryFiles(), kv = new MemoryKV();
  const a = await session(srv, { files, kv });
  await a.openModel();
  await a.close();
  as40x(files, kv);
  for (let i = 1; i < n; i++) { const d = derivedBuild(dir, `p3a-old${i}`); kv.m.set(`manifest:${sha40(d.manifestBytes)}`, new TextDecoder().decode(d.manifestBytes)); }
  return { files, kv };
}
for (const n of [2, 3]) {
  test(`4.0.x files, no kept lease, ${n} manifests stored: kept, and the build whose tags pass opens with no download`, { skip }, async () => {
    const srv = await fakeServer({ cdnDir: dir });
    const { files, kv } = await device40x(srv, n);
    const b = await session(srv, { files, kv, o: { leaseStore: false } });
    assert.ok(b.state.get('files.legacy'), 'kept, not dropped');
    const before = srv.state.downloads;
    const r = await b.openModel();
    assert.equal(r.build, srv.build);
    assert.equal(srv.state.downloads, before, 'nothing downloaded');
    assert.ok((await files.list()).some((x) => buildOf(x.path) === null && x.form === QLC.FORM_DEVICE), 'read where they lie');
    await b.close();
  });
}

test('a candidate whose tags fail passes to the next, which opens the same files with no download; they stay kept', { skip }, async () => {
  const olds = [1, 2].map((i) => derivedBuild(dir, `p3a-old${i}`));
  const srv = await fakeServer({ cdnDir: dir, builds: olds });
  const { files, kv } = await device40x(srv, 3);
  const b = await session(srv, { files, kv, o: { leaseStore: false } });
  assert.equal(b.state.get('files.legacy').build, srv.build, 'the config\'s build first');
  // its tags fail once, when the 4.0.x files are read as its own
  const real = b.core.openModel.bind(b.core);
  let failures = 1;
  b.core.openModel = (man, o) => { if (failures > 0 && sha40(man) === b._legacy) { failures--; throw new CoreError(QLC.E_FILE, 14, 'qlc_model_open'); } return real(man, o); };
  const r = await b.openModel();
  assert.equal(r.build, sha40(olds[0].manifestBytes), 'the next candidate opened them');
  assert.equal(r.bytesDownloaded, 0, 'the open waited for no download');
  assert.equal(b.state.get('files.legacy').build, r.build, 'still kept, as that build\'s');
  assert.ok((await files.list()).some((x) => buildOf(x.path) === null && x.form === QLC.FORM_DEVICE), 'read where they lie');
  await b.close();
});

test('when every candidate fails its tags the 4.0.x files go and the build opened is installed under its own name', { skip }, async () => {
  const olds = [1, 2].map((i) => derivedBuild(dir, `p3a-old${i}`));
  const srv = await fakeServer({ cdnDir: dir, builds: olds });
  const { files, kv } = await device40x(srv, 3);
  const c = await session(srv, { files, kv, o: { leaseStore: false } });
  const real = c.core.openModel.bind(c.core);
  c.core.openModel = (man, o) => { if (c._legacy && sha40(man) === c._legacy) throw new CoreError(QLC.E_FILE, 14, 'qlc_model_open'); return real(man, o); };
  const before = srv.state.downloads;
  const r = await c.openModel();
  assert.equal(c.state.get('files.legacy'), null, 'dropped once none was left');
  assert.ok(srv.state.downloads > before, 'downloaded');
  assert.ok(!(await files.list()).some((x) => buildOf(x.path) === null), 'no 4.0.x file left');
  assert.ok((await files.list()).some((x) => buildOf(x.path) === r.build && x.form === QLC.FORM_DEVICE), 'the build opened, under its own name');
  assert.ok(await take(c) > 0);
  await c.close();
});

// a take of a second of quiet audio through the open model: its chunks
async function take(c) {
  await c.start({ context: 'c16_l64', sampleRate: 16000, heads: ['log_probs'] });
  let n = 0;
  const pcm = new Float32Array(16000);
  for (let i = 0; i < pcm.length; i += 1600) n += (await c.push(pcm.slice(i, i + 1600))).chunks.length;
  return n + (await c.finish()).chunks.length;
}
