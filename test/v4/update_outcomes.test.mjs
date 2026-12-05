// SDK 4.1.0, contract section 44 (UPDATE_41.md 44.10): every case of vectors/update_outcomes_44.json (a byte copy,
// test/vector_copies.test.mjs) replayed through the frame's classifier. Each case's error is made as the frame makes
// it (a CoreError or the SDK error _coreError makes of one, the lease route's and the download's SDK errors, the
// store's and the engine's failures, a free check's condition, a death found at a start), read back into the
// vectors' six keys (trialErrorOf), and decided by the function the trial uses (trialOutcome): the outcome, the hold,
// the report, its code and the signal must be the vectors'. The test fails when it read fewer cases than the file holds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { trialErrorOf, trialOutcome, TrialCondition, HOLD_S, DEATHS_TO_FAIL, RE_LEASE_S, LEASE_FLOOR_S } from '../../sdk4/frame/update41.js';
import { Controller, SdkError } from '../../sdk4/frame/controller.js';
import { CoreError } from '../../sdk4/frame/core.js';

const V = JSON.parse(readFileSync(new URL('../vectors40/update_outcomes_44.json', import.meta.url), 'utf8'));

// the frame's error for one case's error, as the frame makes it
function frameError(c, i) {
  const e = c.error;
  if (e.kind === 'core') {
    const ce = new CoreError(e.core_status, e.core_detail, c.stage === 'install' ? 'qlc_install' : c.stage === 'lease' ? 'qlc_lease_accept' : 'qlc_model_open');
    // a verified stop: the lease route's error after qlc_refusal_accept gave QLC_E_STOPPED (attempt 'stop')
    if (e.core_status === -9) return Object.assign(new SdkError('invalid_key', 'stopped', { status: e.http_status, error_code: e.error_code }), { attempt: 'stop', http_status: e.http_status });
    // every other case once raw, once through _coreError (the SDK error keeps the Core's status and detail)
    return i % 2 ? ce : Controller.prototype._coreError.call({}, ce, 'the trial');
  }
  if (e.kind === 'http') {
    const at = { stage: c.stage === 'fetch' ? 'download' : 'lease' };
    switch (e.error_code) {
      case 'network': return new SdkError('needs_connection', 'no answer', { ...at, why: 'network' });
      case 'timeout': return new SdkError('needs_connection', 'no answer in time', { ...at, why: 'timeout' });
      case 'lease_unavailable': return new SdkError('download_failed', '503', { ...at, why: 'lease_unavailable', http_status: e.http_status, error_code: 'lease_unavailable' });
      case 'http': return new SdkError('download_failed', String(e.http_status), { ...at, why: 'http', http_status: e.http_status });
      case 'rate_limited': return new SdkError('download_failed', '429', { ...at, why: 'rate_limited', http_status: 429 });
      case 'sdk_too_old': return new SdkError('sdk_too_old', 'refused', { ...at, why: 'refused', http_status: 403, error_code: 'sdk_too_old' });
      case 'build_unknown': return new SdkError('model_unavailable', 'not leased', { ...at, why: 'http', http_status: 404, error_code: 'build_unknown' });
      case 'lease_integrity_failed': return new SdkError('server_rejected', 'integrity', { ...at, why: 'integrity_failed', http_status: 403, error_code: 'lease_integrity_failed' });
      case 'signature': return new SdkError('signature_invalid', 'the manifest does not verify', { stage: 'manifest', why: 'signature' });
      case 'hash': return new SdkError('checksum_mismatch', 'not the signed bytes', { stage: 'download', why: 'hash' });
      case 'redirect': return new SdkError('download_failed', 'a redirect', { ...at, why: 'redirect', http_status: e.http_status });
      // (the web never follows a redirect, redirect: 'error'; Apple's background transfer does, SPEC 15.4)
      case 'redirect_followed': return Object.assign(new SdkError('download_failed', 'a redirect followed', { ...at, why: 'redirect', http_status: e.http_status }), { followed: true });
      default: return new SdkError('server_rejected', `refused ${e.error_code}`, { ...at, why: 'refused', http_status: e.http_status, error_code: e.error_code });
    }
  }
  if (e.kind === 'platform') {
    switch (e.platform) {
      case 'quota': return Object.assign(new Error('The quota has been exceeded.'), { name: 'QuotaExceededError' });
      case 'io': return Object.assign(new Error('write failed'), { name: 'UnknownError', qlReport: { stage: 'storage', reason: 'write', error_code: 'opfs_write' } });
      case 'nomem': return new RangeError('WebAssembly.Memory.grow(): Maximum memory size exceeded');
      case 'cancelled': return new SdkError('download_failed', 'the update window ended', { why: 'cancelled' });
      // a death found at the next start (the sentinel), the model closed under the trial, and what a web page cannot
      // tell apart (a key store, storage locked before the first unlock): named by the frame where it finds them
      default: return { platform: e.platform };
    }
  }
  return e.error_code === null ? null : new TrialCondition(e.error_code);
}

test('update_outcomes_44.json: every case (71) through the frame\'s classifier: outcome, hold, report, code and signal', () => {
  assert.equal(V.format, 'quranlab.update-outcomes-44/1');
  assert.equal(V.constants.hold_s, HOLD_S);
  assert.equal(V.constants.deaths_to_fail, DEATHS_TO_FAIL);
  assert.equal(V.constants.re_lease_bound_s, RE_LEASE_S);
  assert.equal(V.constants.lease_floor_s, LEASE_FLOOR_S);
  let n = 0;
  const seen = { passed: 0, failed: 0, not_now: 0 };
  V.cases.forEach((c, i) => {
    const fe = frameError(c, i);
    const err = trialErrorOf(fe);
    assert.equal(err.kind, c.error.kind, `${c.name}: the frame's error reads as kind ${c.error.kind}`);
    if (c.error.kind === 'core') assert.deepEqual([err.core_status, err.core_detail], [c.error.core_status, c.error.core_detail], `${c.name}: the Core's status and detail`);
    if (c.error.kind === 'platform') assert.equal(err.platform, c.error.platform, `${c.name}: the platform's failure`);
    if (c.error.kind === 'http') assert.deepEqual([err.http_status, err.error_code], [c.error.http_status, c.error.error_code], `${c.name}: the answer`);
    if (c.error.kind === 'none') assert.equal(err.error_code, c.error.error_code, `${c.name}: the condition`);
    const d = trialOutcome(c.stage, err, { fresh: c.fresh_install, afterLease: c.after_lease, crashes: c.crashes_with_sentinel, reLeased: c.re_leased });
    assert.deepEqual(d, { expected: c.expected, hold_s: c.hold_s, report: c.report, report_code: c.report_code, signal: c.signal }, c.name);
    seen[d.expected]++;
    n++;
  });
  assert.equal(n, V.cases.length);
  assert.equal(n, V.counts.cases, 'every case the file holds was read');
  assert.deepEqual(seen, { passed: V.counts.passed, failed: V.counts.failed, not_now: V.counts.not_now });
});
