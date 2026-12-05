// Section 40 on this SDK's code: vectors/attest_40.json (a byte copy in
// test/vectors40) replayed as 40.9 asks of web (core_accept, lease_answers, renew, chains), with the challenge and token
// answers this SDK checks too; the check of every QLC_D_LEASE_* of the Core header the engine is built from.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CHECKS, coreAcceptCheck, leaseAnswerCheck, challengeCheck, tokenCheck, renewDue, chain, chainOf, chainCamel, hostOf, LEASE_DETAIL_CHECKS } from '../../sdk4/shared/checks.js';

const V = JSON.parse(readFileSync(new URL('../vectors40/attest_40.json', import.meta.url), 'utf8'));
const CONTRACT_CHECKS = new Set(V.checks.map((c) => c.check));

test('attest_40.json core_accept: every status and detail of a refused qlc_lease_accept to its check', () => {
  assert.ok(V.core_accept.length >= 40, `${V.core_accept.length} rows`);
  for (const r of V.core_accept) assert.equal(coreAcceptCheck(r.status, r.detail), r.check, `${r.status_name} ${r.detail}`);
  // a 4.0.2 report ("lease, expired, -5"): QLC_E_NEEDS_CONNECTION with QLC_D_LEASE_EXPIRED
  assert.equal(coreAcceptCheck(-5, 8), 'expired_on_arrival');
});

test('attest_40.json lease_answers: a 200 of POST /v1/model-key to the first check it fails before the Core', () => {
  assert.ok(V.lease_answers.length >= 20);
  for (const r of V.lease_answers) assert.equal(leaseAnswerCheck(r.body), r.check, r.name);
  // a test build's own model host (an http stand-in) is taken as the endpoint set's seams say; nothing else is
  const own = (b) => b.startsWith('http://127.0.0.1:8080/');
  const body = (base) => JSON.stringify({ v: 1, lease: 'QUJD'.repeat(8), iat: 1, exp: 2, refresh_after: 2, base });
  assert.equal(leaseAnswerCheck(body('http://127.0.0.1:8080/models/x/'), { ownBase: own }), null);
  assert.equal(leaseAnswerCheck(body('http://127.0.0.1:9090/models/x/'), { ownBase: own }), 'schema:base');
});

test('attest_40.json challenges and tokens: the token routes\' answers to their checks', () => {
  for (const r of V.challenges) assert.equal(challengeCheck(r.body), r.check, r.name);
  for (const r of V.tokens) assert.equal(tokenCheck(r.body, r.install_keys), r.check, r.name);
  // the certificate's checks this SDK applies (its form, its install hash; it pins no certificate key)
  const cert = { format: (c) => c !== 'bad', install: (c) => c !== 'other' };
  const t = (c) => JSON.stringify({ token: 'qlt_x', install_cert: c });
  assert.equal(tokenCheck(t('ok'), true, cert), null);
  assert.equal(tokenCheck(t('bad'), true, cert), 'cert_format');
  assert.equal(tokenCheck(t('other'), true, cert), 'cert_install');
  const certs = new Map(V.certificates.map((c) => [c.check, c]));
  assert.ok(certs.has('cert_format') && certs.has('cert_install'), 'the contract names both');
});

test('attest_40.json renew: the time a lease is renewed by itself, min(refresh_after, half-life)', () => {
  for (const r of V.renew) assert.equal(renewDue(r.iat, r.exp, r.refresh_after), r.due, r.name);
});

test('attest_40.json chains: the hops of an operation to the report\'s chain, never a host\'s name', () => {
  for (const r of V.chains) {
    assert.deepEqual(chain(r.hops), r.chain, r.name);
    if (r.chain) assert.deepEqual(chainOf(r.chain), r.chain, `${r.name}: a chain read back is itself`);
  }
  assert.equal(hostOf('api.quranlab.ai'), 'first');
  assert.equal(hostOf('api-b.tajweedformer.com'), 'standby');
  assert.equal(chainOf([{ stage: 'lease', reason: 'http', host: 'api-b.tajweedformer.com' }]), null, 'a name is never sent');
  assert.deepEqual(chainCamel([{ stage: 'lease', host_role: 'api', host: 'first', http_status: 200, reason: 'invalid_answer', error_code: 'not_json' }]),
    [{ stage: 'lease', hostRole: 'api', host: 'first', httpStatus: 200, reason: 'invalid_answer', errorCode: 'not_json' }]);
});

test('every check this SDK names is one of the contract\'s closed set (40.5); none of not_checks', () => {
  for (const c of CHECKS) assert.ok(CONTRACT_CHECKS.has(c), c);
  for (const c of Object.keys(V.not_checks)) assert.ok(!CHECKS.includes(c), c);
});

// The engine's Core header (test/core/qlcore.h, quranlab-core c8377a2, 4.1.0-c4, the release the packaged engine is built from):
// every QLC_D_LEASE_* the Core may give at qlc_lease_accept has a check of its own. A new detail in a later header makes
// this fail until it has one here. QLC_D_LEASE_NO_ACCEL is the one exception: the Core gives it from qlc_accel_prepare
// (a lease in force without accelerator programs), never at qlc_lease_accept; were it given there, it would be
// lease_detail:33 (attest_40.json core_accept names it so).
test('every QLC_D_LEASE_* of the pinned qlcore.h has a check', () => {
  const h = readFileSync(new URL('../core/qlcore.h', import.meta.url), 'utf8');
  const found = [...h.matchAll(/\b(QLC_D_LEASE_[A-Z0-9_]+)\s*=\s*(\d+)/g)].map((m) => [m[1], Number(m[2])]);
  assert.ok(found.length >= 13, `${found.length} details`);
  for (const [name, d] of found) {
    if (name === 'QLC_D_LEASE_NO_ACCEL') { assert.equal(coreAcceptCheck(-6, d), `lease_detail:${d}`); continue; }
    assert.ok(LEASE_DETAIL_CHECKS[d], `${name} (${d}) has a check`);
    for (const st of [-6, -5]) {
      const want = V.core_accept.find((r) => r.status === st && r.detail === d);
      assert.ok(want, `${name}: attest_40.json names it`);
      assert.equal(coreAcceptCheck(st, d), want.check, `${name} under ${st}`);
    }
  }
});
