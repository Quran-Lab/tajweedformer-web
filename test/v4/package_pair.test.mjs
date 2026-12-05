// PLATFORM_CLIENT 3 and 5 (the SDK 4.0.4 pair, web 4.0.5; plan Part C row 1): the web SDK's Node path names its package,
// `web`, on GET /v1/config (after every parameter of before) and on POST /v1/register; its version is `sdk`, so no
// package_version. A browser (the frame) names neither. The server picks the newest-SDK row by the pair (migration 0060):
// without it a desktop key used from Node on a Mac was compared with the Apple SDK and asked for App Attest.
// Replays the web cases of sdk_latest_40.json `query` and checks the Node register body against its `register` case.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { QuranLab4 } from '../../sdk4/frame/api4.js';
import { signedConfig, TRUSTED } from './helpers/vector-answers.mjs';

const V = JSON.parse(readFileSync(new URL('../vectors40/sdk_latest_40.json', import.meta.url), 'utf8'));
const KEY = 'qlk_v1_apps-one_aaaaaaaaaaaaaaaaaaaaaa';
const memState = () => { const m = new Map(); return { get: (k) => (m.has(k) ? m.get(k) : null), set: (k, v) => { if (v === null || v === undefined) m.delete(k); else m.set(k, v); }, flush: async () => {} }; };

// the frame's client (a browser page) or the Node path's (a desktop key), on a stand-in API that keeps each request
function client({ node, appVersion = '2.1', appBuild = '7' }) {
  const seen = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    seen.push({ path: u.pathname, query: u.search.slice(1), body: init.body ? JSON.parse(init.body) : null });
    if (u.pathname === '/v1/register') return new Response('{}', { status: 200 });
    if (u.pathname === '/v1/config') { const c = signedConfig(); return new Response(c.body, { status: 200, headers: c.headers }); }
    return new Response('{"error":"not_found"}', { status: 404 });
  };
  const o = { key: KEY, apiUrl: 'https://api.test', fetch, state: memState(), trustedKeys: TRUSTED, autoSend: false, issues: false, appVersion, appBuild,
    keys: { spki: new Uint8Array(1), signSpki: new Uint8Array(1), installHex: '00' } };
  const ql = new QuranLab4(node ? { ...o, desktop: { platform: 'macos', appId: 'org.example.tool' } } : { ...o, site: 'https://app.example' });
  ql._token = { token: 'tok', exp: Date.now() / 1000 + 86400 };
  ql.installCert = 'cert';
  return { ql, seen };
}

test('sdk_latest_40.json `query`: the web SDK in Node adds package=web after every parameter of before; in a browser nothing', async () => {
  const cases = V.query.filter((c) => c.wrapper === null && /web SDK/.test(c.name));
  assert.equal(cases.length, 2, 'the two web cases');
  for (const c of cases) {
    const { ql, seen } = client({ node: c.node });
    await ql.refreshConfig();
    await ql.refreshConfig(); // with If-None-Match: the same parameters
    const qs = seen.filter((r) => r.path === '/v1/config').map((r) => r.query);
    assert.equal(qs.length, 2);
    for (const q of qs) {
      const keys = [...new URLSearchParams(q).keys()];
      const before = ['bucket', 'sdk', 'app_version', 'app_build'];
      assert.deepEqual(keys.slice(0, before.length), before, `${c.name}: ${q}`);
      const adds = [...new URLSearchParams(q).entries()].slice(before.length);
      assert.deepEqual(adds, c.adds, `${c.name}: ${q}`);
    }
  }
});

test('PLATFORM_CLIENT 5: the Node path registers with package web and no package_version; a browser with neither', async () => {
  const want = V.register.find((c) => /^Node on Windows/.test(c.name));
  assert.ok(want, 'the vector names the Node body');
  for (const node of [true, false]) {
    const { ql, seen } = client({ node });
    await ql.register();
    const body = seen.find((r) => r.path === '/v1/register').body;
    if (node) {
      assert.equal(body.package, want.body.package);
      assert.equal('package_version' in body, false, 'its version is sdk_version');
      assert.equal(body.platform, 'macos');
      assert.equal(body.sdk_version, ql.sdkVersion);
    } else {
      assert.equal('package' in body, false);
      assert.equal('package_version' in body, false);
      assert.equal(body.platform, 'web');
    }
  }
});
