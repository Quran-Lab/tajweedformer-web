// A request to Quran Lab's API that gets no answer ends at the hedged connect's budget (ENDPOINTS_40.md 28.12, 4.0.5:
// 30 s, or 10 s after the last host's start; three times the test's bound here) and is read as no connection
// (ERRORS_40.md 24.3 connect_timeout: where the connect cannot be seen, no status is no connection; network until
// 4.0.5); a request with its own signal (a model file under SPEC 16's stall rule) is left to it. Before 4.0.1 a hanging config
// route made create() wait over a minute.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { QuranLab4, boundedFetch, API_TIMEOUT_MS } from '../../sdk4/frame/api4.js';
import { InstallKeys } from '../../sdk4/frame/keys.js';
import { StateStore, MemoryKV } from '../../sdk4/frame/stores.js';

// a server that never answers: the promise ends only when the request is aborted
const hanging = () => {
  const seen = [];
  const fetch = (url, init = {}) => {
    seen.push({ url, signal: !!init.signal });
    return new Promise((_, reject) => {
      if (init.signal) init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    });
  };
  return { fetch, seen };
};

test('the bound is 30 s, as the C SDK\'s API requests', () => {
  assert.equal(API_TIMEOUT_MS, 30_000);
});

test('an API request with no answer ends at the budget and is a connect_timeout of its stage (28.12)', async () => {
  const s = hanging();
  const ql = new QuranLab4({ key: 'qlk_v1_apps-one_aaaaaaaaaaaaaaaaaaaaaa', site: 'https://app.example', apiUrl: 'https://api.test', fetch: s.fetch,
    state: await StateStore.open(new MemoryKV()), keys: await InstallKeys.create(), autoSend: false, apiTimeoutMs: 150 });
  const t0 = Date.now();
  await assert.rejects(ql._call('GET', '/v1/config', { auth: 'key' }), (e) => e.qlReport && e.qlReport.stage === 'config' && e.qlReport.reason === 'connect_timeout');
  const took = Date.now() - t0;
  // the config request, then the origin check that a request with no answer asks once: each ends at its budget (450 ms)
  assert.ok(took < 2000, `took ${took} ms`);
  assert.ok(s.seen.length >= 1 && s.seen.every((r) => r.signal));
});

test('a request that brings its own signal is left to it (a model file and its stall rule)', async () => {
  let got = null;
  const f = boundedFetch((url, init) => { got = init.signal; return Promise.resolve({ status: 200 }); }, 100);
  const own = new AbortController();
  await f('https://cdn.test/models/x', { signal: own.signal });
  assert.equal(got, own.signal);
  await f('https://api.test/v1/config', {});
  assert.ok(got && got !== own.signal);
});
