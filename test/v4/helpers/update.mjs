// The helpers of the update tests (4.1.0, contract section 44): pages of one install against the fake API and CDN
// serving the test build (a) and another build of it (b), and the waits for what an update does in the background.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fakeServer, patient, derivedBuild } from './fake-api.mjs';
import { loadEngine, testBuild, testBuildB } from './env.mjs';
import { Controller } from '../../../sdk4/frame/controller.js';
import { MemoryFiles, MemoryKV } from '../../../sdk4/frame/stores.js';

export const engine = await loadEngine();
export const dir = testBuild();
export const skip = !engine ? 'no packaged engine' : !dir ? 'no protected test build (QL_TEST_BUILD)' : false;
export const H = 3_600_000;
/** A second test build under another key (web4-tb beside web4-tb-synth), or null: a new build as production makes one. */
export const dirB = testBuildB();
export const skipKey = skip || (!dirB ? 'no second test build under another key (QL_TEST_BUILD_B, or web4-tb beside web4-tb-synth)' : false);
export const sha40 = (b) => createHash('sha256').update(b).digest('hex').slice(0, 40);

export async function session(srv, { files, kv, o = {} }) {
  const c = patient(new Controller({ key: srv.apiKey, site: srv.site, apiUrl: 'https://api.test', modelsUrl: 'https://cdn.test/models', fetch: srv.fetch,
    files, kv, engine, trustedKeys: [srv.trustedKey], turnstile: srv.turnstile, autoSend: false, ...o }));
  await c.init();
  return c;
}
export function noise(n) { const out = new Float32Array(n); let x = 1; for (let i = 0; i < n; i++) { x = (x * 1103515245 + 12345) >>> 0; out[i] = ((x / 2 ** 32) - 0.5) * 0.05; } return out; }
export async function take(c) {
  await c.start({ context: 'c16_l64', sampleRate: 16000, heads: ['log_probs'] });
  let n = 0;
  const pcm = noise(16000);
  for (let i = 0; i < pcm.length; i += 1600) n += (await c.push(pcm.slice(i, i + 1600))).chunks.length;
  return n + (await c.finish()).chunks.length;
}
// the Core's open of one build fails with what `err` gives (a build the engine of this device cannot open, say)
export function failOpen(c, build, err) {
  const real = c.core.openModel.bind(c.core);
  c.core.openModel = (man, o) => { if (sha40(man) === build) throw err(); return real(man, o); };
}
export const leasesOf = (srv, build) => srv.state.requests.filter((r) => r.path === 'POST /v1/model-key' && r.body && r.body.build === build).length;
export const filesAsked = (srv, build) => srv.state.requests.filter((r) => r.path.includes(`/${build}/`) && !r.path.endsWith('/manifest.json')).length;
export const srcOf = (b) => ({ build: b.build, version: b.manifest.version, modelId: b.manifest.model_id, keyId: b.manifest.encryption.key_id, pin: null });
/** The issues update_failed one install made: those sent to the stand-in and those still queued. */
export const updateIssues = (srv, c) => [...srv.state.issues.filter((x) => x && x.kind === 'update_failed'),
  ...(c.state.get('issues.queue') || []).filter((x) => x.kind === 'update_failed')];

/** What an update does in the background ends: the download beside, then the window between takes (44.3, 44.5). */
export async function quiet(c) {
  for (let i = 0; i < 2000; i++) {
    if (c._ahead && !c._ahead.done) { await c._ahead.p; continue; }
    if (c._winTimer || c._winP || c._win) { await new Promise((r) => setTimeout(r, 5)); continue; }
    return;
  }
  throw new Error('the update never went quiet');
}

/**
 * a installed and opened on a first page; the config then names b, and a second page opens a, downloads b beside it
 * and, its download done, runs b's window between takes (its lease and install, then a's lease back). `o`: the
 * Controller's options of every page (a clock); `files`: the store of each page (a new one per page for OPFS);
 * `fetchFor`: the fetch of the pages after the first; `beforeTwo(srv)`: what changes before the second page;
 * `downloadB` false: no second page; `key`: b under another key. Returns what the next pages need.
 */
export async function prepared({ o = {}, files = null, srvOpts = {}, fetchFor = null, downloadB = true, beforeTwo = null, key = false } = {}) {
  const shared = new MemoryFiles();
  if (!files) files = () => shared;
  // (b: the test build's files under a manifest signed again, the same key: the Core takes it for the build open
  // beside it, so its install waits for no model open, qlc_install's QLC_E_BUSY; `key`: the build under another key,
  // which installs beside the open model, as a new build of production does)
  const srv = await fakeServer({ cdnDir: dir, builds: [key ? { dir: dirB } : derivedBuild(dir, 'p3a-next')], ...srvOpts });
  const [a, b] = srv.builds;
  const kv = new MemoryKV();
  const page = (extra = {}) => session(srv, { files: files(), kv, o: { ...o, ...(fetchFor ? { fetch: fetchFor(srv) } : {}), ...extra } });
  const one = await session(srv, { files: files(), kv, o });
  assert.equal((await one.openModel()).build, a.build);
  await one.close();
  srv.serve(b.build);
  if (beforeTwo) await beforeTwo(srv);
  let two = null;
  if (downloadB) {
    two = await page();
    assert.equal((await two.openModel()).build, a.build);
    await quiet(two);
    await two.close();
  }
  return { srv, kv, a, b, page, shared, two };
}
