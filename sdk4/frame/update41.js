// SDK 4.1.0, contract section 44 (UPDATE_41.md): which failures of a new build's trial are the build's fault (failed),
// which pass (not now), and what each costs: the hold, the report and the signal. The rules are the contract's
// tools/update_outcomes.py, replayed case by case from vectors/update_outcomes_44.json (test/v4/update_outcomes.test.mjs).
//
// The frame's errors are read into the vectors' six keys (trialErrorOf), so the trial (controller.js) and the replay
// decide through the same function (trialOutcome).
import { QLC, CoreError } from './core.js';

/** 44.6 item 2: the hold after a not-now that came after the new build's lease, seconds. */
export const HOLD_S = 21_600;
/** 44.4: the deaths of a build with the sentinel set that fail it. */
export const DEATHS_TO_FAIL = 2;
/** 44.6 item 4: a lease asked of the server for another build's lease at an open, at most once per build in this, s. */
export const RE_LEASE_S = 1_800;
/** 44.6 item 5: no lease is requested for a build within this of a good one for it, s. */
export const LEASE_FLOOR_S = 1_800;

export const TRIAL_STAGES = Object.freeze(['fetch', 'wait', 'lease', 'install', 'open', 'warm']);
const FILE_STAGES = new Set(['install', 'open', 'warm']);
const SENTINEL_STAGES = new Set(['open', 'warm']);
const DEATHS = new Set(['crash', 'oom_kill']);
const SIGNALS = Object.freeze({ redirect_followed: 'model_redirected', hash: 'checksum_mismatch', signature: 'signature_invalid' });
const CONDITIONS = new Set(['offline', 'no_network_permitted', 'files_incomplete', 'no_space', 'take_running', 'take_started', 'no_runtime']);
// the Core's status names (qlcore.h) for a report's code: QLC_E_FILE is `file`
const STATUS_NAME = Object.freeze({ [QLC.E_ARG]: 'arg', [QLC.E_NOMEM]: 'nomem', [QLC.E_STORAGE]: 'storage', [QLC.E_MANIFEST]: 'manifest',
  [QLC.E_NEEDS_CONNECTION]: 'needs_connection', [QLC.E_LEASE]: 'lease', [QLC.E_FILE]: 'file', [QLC.E_ENGINE]: 'engine', [QLC.E_STOPPED]: 'stopped',
  [QLC.E_KEYSTORE]: 'keystore', [QLC.E_BUSY]: 'busy' });

/** A condition the SDK found that ends a trial with no error of its own (a free check, a take): kind none. */
export class TrialCondition extends Error {
  constructor(condition, detail = '') { super(detail || condition); this.name = 'TrialCondition'; this.condition = condition; }
}

/**
 * The frame's error that ended a trial, as the vectors' error: { kind, core_status, core_detail, http_status,
 * error_code, platform }. `null`: nothing ended it (passed).
 *   - core: a CoreError, or an SDK error made of one (_coreError: coreStatus, coreDetailN); a verified stop (attempt
 *     'stop') is QLC_E_STOPPED;
 *   - http: a lease or download failure with an answer or none (needs_connection, download_failed, server_rejected,
 *     checksum_mismatch, signature_invalid): error_code the API's error, else the report's reason;
 *   - platform: memory (RangeError, WebAssembly out of memory), the store's quota and other failures, a cancel, the
 *     model closed under the trial, a death (`platform` set by the caller);
 *   - none: a TrialCondition.
 */
export function trialErrorOf(e) {
  const out = { kind: 'none', core_status: null, core_detail: null, http_status: null, error_code: null, platform: null };
  if (e === null || e === undefined) return out;
  // (a condition outside the vectors' list, the build in use's lease not kept say, is still one: never passed)
  if (e instanceof TrialCondition) return { ...out, error_code: CONDITIONS.has(e.condition) ? e.condition : String(e.condition || 'other') };
  if (typeof e.platform === 'string') return { ...out, kind: 'platform', platform: e.platform };
  const status = e instanceof CoreError ? e.status : Number.isInteger(e.coreStatus) ? e.coreStatus : e.attempt === 'stop' ? QLC.E_STOPPED : null;
  if (status !== null) {
    const d = e instanceof CoreError ? e.detail : Number.isInteger(e.coreDetailN) ? e.coreDetailN : 0;
    return { ...out, kind: 'core', core_status: status, core_detail: Number.isInteger(d) && d > 0 ? d : 0,
      http_status: Number.isInteger(e.http_status) ? e.http_status : null, error_code: typeof e.error_code === 'string' && e.attempt === 'stop' ? e.error_code : null };
  }
  const name = e && typeof e.name === 'string' ? e.name : '';
  if (name === 'QuotaExceededError' || e.code === 'storage_full' || (e.qlReport && e.qlReport.reason === 'quota')) return { ...out, kind: 'platform', platform: 'quota' };
  if (e.code === 'storage_failed' || (e.qlReport && e.qlReport.stage === 'storage')) return { ...out, kind: 'platform', platform: 'io' };
  if (name === 'RangeError' || /out of memory/i.test(String(e.message || ''))) return { ...out, kind: 'platform', platform: 'nomem' };
  if (e.why === 'cancelled' || name === 'AbortError') return { ...out, kind: 'platform', platform: 'cancelled' };
  if (e.code === 'checksum_mismatch' || e.why === 'hash') return { ...out, kind: 'http', http_status: Number.isInteger(e.http_status) ? e.http_status : 200, error_code: 'hash' };
  if (e.code === 'signature_invalid' || e.why === 'signature') return { ...out, kind: 'http', http_status: Number.isInteger(e.http_status) ? e.http_status : 200, error_code: 'signature' };
  const http = Number.isInteger(e.http_status) ? e.http_status : Number.isInteger(e.status) && e.status > 0 ? e.status : null;
  const code = e.followed === true && e.why === 'redirect' ? 'redirect_followed' : typeof e.error_code === 'string' && e.error_code ? e.error_code : typeof e.why === 'string' && e.why ? e.why : 'network';
  return { ...out, kind: 'http', http_status: http, error_code: code };
}

/** 44.4: the outcome of a trial: 'passed', 'failed' or 'not_now'. */
export function outcomeOf(stage, err, { fresh = false, crashes = 0 } = {}) {
  if (err.kind === 'platform' && DEATHS.has(err.platform)) return SENTINEL_STAGES.has(stage) && crashes >= DEATHS_TO_FAIL ? 'failed' : 'not_now';
  if (err.kind === 'core' && (err.core_status === QLC.E_FILE || err.core_status === QLC.E_MANIFEST) && FILE_STAGES.has(stage) && fresh) return 'failed';
  if (err.kind === 'none' && err.error_code === null) return 'passed';
  return 'not_now';
}

/** 44.7: a trial that ended waiting for a take, at an install the Core refused as busy, or at one a take interrupted. */
export function metATake(stage, err) {
  if (stage === 'wait') return true;
  if (stage !== 'install') return false;
  return (err.kind === 'core' && err.core_status === QLC.E_BUSY) || (err.kind === 'none' && (err.error_code === 'take_running' || err.error_code === 'take_started'));
}

/** 44.4: trial:<stage>:<code>; the Core status's name with its detail when not 0, or the death. */
export function reportCode(stage, err) {
  let code;
  if (err.kind === 'platform') code = err.platform;
  else {
    code = STATUS_NAME[err.core_status] || 'other';
    if (err.core_detail) code += `:${err.core_detail}`;
  }
  return `trial:${stage}:${code}`.slice(0, 64);
}

/**
 * Everything one trial's end decides (the vectors' expectation): { expected, hold_s, report, report_code, signal }.
 * `stage` where it ended; `err` the vectors' error (trialErrorOf); `fresh` its device forms made by this trial's own
 * install; `afterLease` the Core accepted the new build's lease in this trial; `crashes` this build's deaths with the
 * sentinel set, this one included. (`reLeased`, the open's one re-lease, decides nothing here: an open refused for
 * another build's lease before it is no outcome, the SDK leases again.)
 */
export function trialOutcome(stage, err, { fresh = false, afterLease = false, crashes = 0 } = {}) {
  const expected = outcomeOf(stage, err, { fresh, crashes });
  const report = expected === 'failed';
  return {
    expected,
    hold_s: expected === 'not_now' && afterLease && !metATake(stage, err) ? HOLD_S : 0,
    report,
    report_code: report ? reportCode(stage, err) : null,
    signal: stage === 'fetch' && err.kind === 'http' ? SIGNALS[err.error_code] || null : null,
  };
}
