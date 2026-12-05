// The day's anonymous totals of SDK 4.0 for the web: the 3.x delta (web/platform/telemetry.js) with contract draft
// 17.1, 17.8 and 17.9, the same fields and rules as the Apple SDK (Cloud/RecitedAnalytics.swift):
//
//   17.1  ayahs / surah_ayahs (measured, never in `reported`), app_ayahs / app_surah_ayahs (the app's, always in it)
//   17.8  juz_ayahs, hour_speech_s, take_s, session_s, learner, learner_gap, streak, repeat_ayahs, recited_takes, lease
//   17.9  judged, judged_surah_ayahs, correct_surah_ayahs, judged_tenure, trend (all the app's: in `reported`)
//
// The install's own days (learner.js) live in the same state as the counters they feed, under `learner`; the open
// analytics session under `analytics.session`. Every method changes the state synchronously, so the caller's next
// flush writes the counters and the days in ONE IndexedDB transaction. `flags.metrics` switches groups off (absent or
// true: on); a group that is off sends nothing and seals no facts.
import { Telemetry, utcDay } from '../../web/platform/telemetry.js';
import { LearnerJournal, DayMath, juzOf } from './learner.js';
import { hostAllowed, asciiLower } from '../shared/endpoints.js';
import { FAIL_KEYS, PROTO_KEYS } from '../shared/classes.js';
import { API_ROUTES, API_MAX, API_MOVES_MAX, TOTAL_MS_BOUNDS, READY_S_BOUNDS, bucketOf } from '../shared/apistats.js';
import { newReportId } from '../../web/platform/telemetry.js';

const CAP = 10_000_000;
const clip = (n) => Math.max(0, Math.min(CAP, Math.round(n)));
const add = (o, k, n) => { o[k] = clip((o[k] || 0) + n); };
const baseWire = Telemetry.wire, baseHas = Telemetry.hasContent;

export const TAKE_BUCKETS = [['le_5', 'le_15', 'le_30', 'le_60', 'le_120', 'le_300', 'le_600', 'gt_600'], [5, 15, 30, 60, 120, 300, 600]];
export const SESSION_BUCKETS = [['le_60', 'le_300', 'le_600', 'le_1200', 'le_1800', 'le_3600', 'gt_3600'], [60, 300, 600, 1200, 1800, 3600]];
export const LEASE_CAUSES = ['offline', 'refused', 'expired', 'clock', 'attestation', 'other'];
export const RECITED_KEYS = ['measured', 'context', 'none', 'app', 'recovered', 'dropped'];
export const JUDGED_KEYS = Object.freeze(['ayahs', 'correct', 'incorrect', 'mistakes', 'first', 'first_correct', 'repeat',
  'repeat_correct', 'measured', 'unpaired']);
export const TENURE_KEYS = ['w1', 'w2_4', 'm2_3', 'later'];
/** The groups flags.metrics switches, and their fields (17.8, 17.9). */
export const METRIC_GROUPS = Object.freeze({
  juz: ['juz_ayahs'], hours: ['hour_speech_s'], lengths: ['take_s', 'session_s'], learner: ['learner', 'learner_gap', 'streak'],
  repeats: ['repeat_ayahs'], health: ['recited_takes', 'lease'],
  judged: ['judged', 'judged_surah_ayahs', 'correct_surah_ayahs', 'judged_tenure', 'trend'],
});
/** Always in `reported` when present: the app's counts and its judgement. */
export const REPORTED_4 = Object.freeze(['app_ayahs', 'app_surah_ayahs', 'words', 'rule_checks', 'rule_flags', 'judged',
  'judged_surah_ayahs', 'correct_surah_ayahs', 'judged_tenure', 'trend']);
const bucket = (v, edges) => { const i = edges.findIndex((e) => v <= e); return i < 0 ? edges.length : i; };
const under = (v, edges) => { const i = edges.findIndex((e) => v < e); return i < 0 ? edges.length : i; };

/**
 * STEERING_40.md 34.6 (SDK 4.0.2): per models host per UTC day, the download counts the host order is made from. A
 * request's time from sent to status in 9 buckets (under 100, 250, 500, 1000, 1500, 3000, 6000, 10000 ms, and over);
 * each transfer of at least 256 KiB, its average rate over its body in 10 buckets of kB/s (1000 bytes: under 32, 64,
 * 128, 256, 512, 1024, 2048, 4096, 8192, and over); at most 8 hosts a day, hosts of the allow-list only (28.1).
 */
export const HOST_TTFB_MS = Object.freeze([100, 250, 500, 1000, 1500, 3000, 6000, 10000]);
export const HOST_KBPS = Object.freeze([32, 64, 128, 256, 512, 1024, 2048, 4096, 8192]);
export const HOSTS_MAX = 8;
export const HOST_TRANSFER_MIN = 256 * 1024;
/**
 * The switch of 34.6's sending: ON in 4.0.2. POST /v1/events is a closed object; the server takes `hosts` in it (34.6
 * "The server"), and a body with anything else in `hosts` is refused whole, so the body is built only
 * as hostsValid takes it. Off, the counts are still measured and kept in the day's record from the first page load (or
 * Node start) and leave with the day at its seal. Tests set it per instance (o.sendHosts).
 */
export const SEND_HOSTS = true;
/**
 * SPLIT_40.md 35.9 (SDK 4.0.5): whether each `hosts` entry carries probes, would_probe, gain, wasted and arms. OFF until
 * the server takes them: it takes 34.6's, 34.9's and 34.9.7's fields and refuses any other, and a refused body is
 * dropped whole. Off, the counts are still measured and kept with the day, and left out
 * of its delta; turning it on is this one line. Tests set it per instance (o.sendSplit).
 */
export const SEND_SPLIT = false;
/**
 * STEERING_40.md 34.9 and 34.9.7 (SDK 4.0.4, web 4.0.5): whether each `hosts` entry carries fail, proto and day_first,
 * and moves and outcome where they happened. ON: the server takes them. Tests set it per instance
 * (o.sendDetail).
 */
export const SEND_DETAIL = true;
/**
 * API_40.md 37.6 item 1 (SDK 4.0.5): whether the day's deltas carry `api` and `ready`. ON: the server takes them. Off, they are still counted and kept with the day, and
 * left out of its delta. Tests set it per instance (o.sendApi).
 */
export const SEND_API = true;
/**
 * CONTINUITY_40.md 38.8 and 38.9 (SDK 4.0.5): whether a `downloads` entry carries resumed_kb, resume_ms, continued,
 * handed and restarted. ON: the server takes them. Off, they are counted and kept with the day, and left out of its delta. Tests set it per instance (o.sendContinuity).
 */
export const SEND_CONTINUITY = true;
/**
 * ANALYTICS_40.md 22.7 (SDK 4.1.0): whether the day's deltas carry `ayah_counts` (how many
 * measured takes held each ayah, "<surah>:<ayah>" to a count) and `ayah_counts_dropped`. The server takes them; one
 * that did not would refuse the body whole.
 * Off, they are counted and kept with the day, and left out of its delta. Tests set it per instance (o.sendAyahCounts).
 */
export const SEND_AYAH_COUNTS = true;
/** 22.7.3: at most this many keys of ayah_counts in a body; an SDK 4 body at most BODY_MAX bytes (the server's limit). */
export const AYAH_KEYS_MAX = 2000;
export const BODY_MAX = 65_536;
/**
 * 22.7.3: the body's ayah_counts of a delta's counts ({ "<surah>:<ayah>": n }): in mushaf order, at most AYAH_KEYS_MAX
 * keys. Past them the largest counts are kept, equal counts the earlier ayah first; `dropped` is how many ayahs were left
 * out (keys, not their counts). `room` (bytes) drops more of the smallest by the same rule until the field fits it.
 */
export function ayahCountsBody(counts, { maxKeys = AYAH_KEYS_MAX, room = Infinity } = {}) {
  const items = [];
  for (const [k, n] of Object.entries(counts || {})) {
    const m = /^([1-9][0-9]{0,2}):([1-9][0-9]{0,2})$/.exec(k);
    if (m && Number.isInteger(n) && n > 0) items.push([Number(m[1]), Number(m[2]), Math.min(n, CAP)]);
  }
  if (!items.length) return null;
  const ranked = items.sort((a, b) => b[2] - a[2] || a[0] - b[0] || a[1] - b[1]);
  let kept = ranked.slice(0, maxKeys);
  // each key and its count as JSON writes them, `"2:255":4,`
  const size = (x) => `${x[0]}:${x[1]}`.length + 3 + String(x[2]).length + 1;
  let bytes = 2 + kept.reduce((n, x) => n + size(x), 0);
  while (kept.length && bytes > room) bytes -= size(kept.pop());
  if (!kept.length) return null;
  kept = kept.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const dropped = items.length - kept.length;
  return { ayah_counts: Object.fromEntries(kept.map(([s, a, n]) => [`${s}:${a}`, n])), ...(dropped > 0 ? { ayah_counts_dropped: Math.min(dropped, 6236) } : {}) };
}
const utf8Length = (t) => new TextEncoder().encode(t).length;
/** 38.8: resume_ms, 9 counts: under 250, 500, 1000, 2000, 5000, 10000, 30000, 60000 ms, and over. */
export const RESUME_MS_BOUNDS = Object.freeze([250, 500, 1000, 2000, 5000, 10000, 30000, 60000]);
export const CONTINUED_KEYS = Object.freeze(['start', 'call', 'system']);
export const RESTARTED_KEYS = Object.freeze(['validator', 'too_long', 'hash', 'map', 'other']);
/** 38.8, 38.9: the first field of a downloads entry's continuity fields the server refuses, or null (continuity_40.json
 * `telemetry`). */
export function continuityProblem(e) {
  const int = (n) => Number.isInteger(n) && n >= 0 && n <= 10_000_000;
  const keyed = (o, keys, f) => {
    if (!o || typeof o !== 'object' || Array.isArray(o)) return f;
    for (const [k, n] of Object.entries(o)) if (!keys.includes(k) || !int(n)) return `${f}.${k}`;
    return null;
  };
  if ('resumed_kb' in e && !int(e.resumed_kb)) return 'resumed_kb';
  if ('continued' in e) { const p = keyed(e.continued, CONTINUED_KEYS, 'continued'); if (p) return p; }
  if ('restarted' in e) { const p = keyed(e.restarted, RESTARTED_KEYS, 'restarted'); if (p) return p; }
  if ('handed' in e && !int(e.handed)) return 'handed';
  if ('resume_ms' in e) {
    const ms = e.resume_ms;
    if (!Array.isArray(ms) || ms.length !== RESUME_MS_BOUNDS.length + 1 || !ms.every(int)) return 'resume_ms';
    if (ms.reduce((a, b) => a + b, 0) > ((e.continued && e.continued.start) || 0)) return 'resume_ms';
  }
  const cont = e.continued && typeof e.continued === 'object' ? Object.values(e.continued).reduce((a, b) => a + b, 0) : 0;
  if (e.resumed_kb > 0 && !(cont > 0)) return 'resumed_kb';
  return null;
}
const B9 = TOTAL_MS_BOUNDS.length + 1;
/** 34.9.3 item 5: the sends after a download a UTC day (a test build may set it; a released build may not). */
export const DL_SENDS = 4;
/** 34.9.7 item 4: distinct (from, to, why) moves a UTC day, across all the day's sends. */
export const MOVES_MAX = 32;
/** 34.9.7: why a request left a host: a class of 34.9.1, a cut for slowness, or the second request answering first. */
export const MOVE_WHY = Object.freeze([...FAIL_KEYS, 'slow', 'hedge']);
export const OUTCOME_KEYS = Object.freeze(['moved', 'failed', 'cancelled', 'paused', 'ready', 'not_ready']);
const HOST_KEYS = ['role', 'host', 'files', 'bytes', 'requests', 'unreachable', 'hedged', 'slow_switches', 'ttfb_ms', 'kbps'];
/** 35.9's five fields of an entry (SDK 4.0.5) */
export const SPLIT_KEYS = Object.freeze(['probes', 'would_probe', 'gain', 'wasted', 'arms']);
const count = (n) => Number.isInteger(n) && n >= 0;

/** 34.9.1 and 34.9.7's fields of an entry (SDK 4.0.4; web 4.0.5) */
export const DETAIL_KEYS = Object.freeze(['fail', 'proto', 'day_first', 'moves', 'outcome']);
const keyedValid = (o, keys) => !!o && typeof o === 'object' && !Array.isArray(o) && Object.entries(o).every(([k, n]) => keys.includes(k) && count(n) && n <= 10_000_000);

/**
 * Whether `hosts` is a body the server takes (steering_40.json `telemetry`): at most 8 entries, each HOST_KEYS (34.6),
 * role models, a host of the allow-list once, counts that are integers of 0 or more, 9 and 10 buckets. `detail`: a server
 * that takes 34.9's and 34.9.7's optional fields (closed objects of the classes and versions,
 * day_first 0 or 1, moves of {to, why, n} to another allowed host, each (to, why) once, at most 32 in the body, an
 * outcome of its six keys). `split`: one that takes 35.9's five fields too.
 */
export function hostsValid(list, { split = false, detail = false } = {}) {
  if (!Array.isArray(list) || list.length > HOSTS_MAX) return false;
  const seen = new Set();
  let moves = 0;
  for (const e of list) {
    if (!e || typeof e !== 'object' || Array.isArray(e)) return false;
    const keys = Object.keys(e).filter((k) => !(split && SPLIT_KEYS.includes(k)) && !(detail && DETAIL_KEYS.includes(k)));
    if (keys.length !== HOST_KEYS.length || !HOST_KEYS.every((k) => keys.includes(k))) return false;
    if (split) {
      for (const k of ['probes', 'would_probe', 'wasted']) if (k in e && !count(e[k])) return false;
      if ('gain' in e && (!Array.isArray(e.gain) || e.gain.length !== 6 || !e.gain.every(count))) return false;
      if ('arms' in e) {
        const a = e.arms, pair = (x) => Array.isArray(x) && x.length === 2 && x.every(count);
        if (!a || typeof a !== 'object' || Array.isArray(a) || Object.keys(a).some((k) => k !== 'count' && k !== 'acted') || !pair(a.count) || !pair(a.acted)) return false;
      }
    }
    if (detail) {
      if ('fail' in e && !keyedValid(e.fail, FAIL_KEYS)) return false;
      if ('proto' in e && !keyedValid(e.proto, PROTO_KEYS)) return false;
      if ('day_first' in e && e.day_first !== 0 && e.day_first !== 1) return false;
      if ('moves' in e) {
        if (!Array.isArray(e.moves) || e.moves.length > MOVES_MAX) return false;
        const pairs = new Set();
        for (const m of e.moves) {
          if (!m || typeof m !== 'object' || Array.isArray(m) || Object.keys(m).length !== 3 || !['to', 'why', 'n'].every((k) => k in m)) return false;
          if (typeof m.to !== 'string' || !hostAllowed(m.to) || m.to === e.host || !MOVE_WHY.includes(m.why) || !Number.isInteger(m.n) || m.n < 1 || m.n > 10_000_000) return false;
          if (pairs.has(`${m.to} ${m.why}`)) return false;
          pairs.add(`${m.to} ${m.why}`);
        }
        moves += e.moves.length;
        if (moves > MOVES_MAX) return false;
      }
      if ('outcome' in e) {
        const o = e.outcome;
        if (!o || typeof o !== 'object' || Array.isArray(o)) return false;
        for (const [k, n] of Object.entries(o)) {
          if (!OUTCOME_KEYS.includes(k)) return false;
          if (k === 'failed' ? !keyedValid(n, FAIL_KEYS) : !(count(n) && n <= 10_000_000)) return false;
        }
      }
    }
    if (e.role !== 'models' || typeof e.host !== 'string' || !hostAllowed(e.host) || e.host !== e.host.toLowerCase() || seen.has(e.host)) return false;
    seen.add(e.host);
    if (!['files', 'bytes', 'requests', 'unreachable', 'hedged', 'slow_switches'].every((k) => count(e[k]))) return false;
    if (!Array.isArray(e.ttfb_ms) || e.ttfb_ms.length !== HOST_TTFB_MS.length + 1 || !e.ttfb_ms.every(count)) return false;
    if (!Array.isArray(e.kbps) || e.kbps.length !== HOST_KBPS.length + 1 || !e.kbps.every(count)) return false;
  }
  return true;
}
const hist = (names, counts) => Object.fromEntries(names.map((n, i) => [n, clip(counts[i] || 0)]));

export class Telemetry4 extends Telemetry {
  /**
   * @param {object} o  Telemetry's options, plus metricsOff: () => Set of group names the config switches off, and
   *   local: (ms) => { day, hour } (the device's local day and hour; tests set a zone)
   */
  constructor(o) {
    super(o);
    this.metricsOff = o.metricsOff || (() => new Set());
    this.local = o.local || DayMath.local;
    this._at = null;
    this.sendHosts = typeof o.sendHosts === 'boolean' ? o.sendHosts : SEND_HOSTS; // 34.6: on in 4.0.2 (SEND_HOSTS)
    this.sendSplit = typeof o.sendSplit === 'boolean' ? o.sendSplit : SEND_SPLIT; // 35.9: held in 4.0.5 (SEND_SPLIT)
    this.sendDetail = typeof o.sendDetail === 'boolean' ? o.sendDetail : SEND_DETAIL; // 34.9, 34.9.7: on (SEND_DETAIL)
    this.dlSends = Number.isInteger(o.dlSends) && o.dlSends >= 0 ? o.dlSends : DL_SENDS;
    this.sendApi = typeof o.sendApi === 'boolean' ? o.sendApi : SEND_API; // 37: on (SEND_API)
    this.sendContinuity = typeof o.sendContinuity === 'boolean' ? o.sendContinuity : SEND_CONTINUITY; // 38.8: held
    this.sendAyahCounts = typeof o.sendAyahCounts === 'boolean' ? o.sendAyahCounts : SEND_AYAH_COUNTS; // 22.7: on (SEND_AYAH_COUNTS)
  }

  /**
   * 38.8: a download's continuity counts, by its revision and build (the `downloads` entry they go in): resumeMs (from
   * the Client's creation to the first byte of the first resumed request, once per process), continued (start, call,
   * system: once per download), resumedKb (kept bytes used), restarted (a file that started over, by why).
   */
  recordContinuity(revision, build, { resumeMs = null, continued = null, resumedKb = 0, restarted = null } = {}) {
    this._edit((d) => {
      const v = (d.v4 = d.v4 || {});
      const all = (v.cont = v.cont || {});
      const k = `${revision}|${build || ''}`;
      const x = (all[k] = all[k] || { resumed_kb: 0, resume_ms: Array(RESUME_MS_BOUNDS.length + 1).fill(0), continued: {}, restarted: {} });
      // (resume_ms only with the continued.start of the same download, in the same delta: 38.8's sums)
      if (Number.isFinite(resumeMs) && resumeMs >= 0 && continued === 'start' && !this._resumeMsCounted) { this._resumeMsCounted = true; const i = bucketOf(resumeMs, RESUME_MS_BOUNDS); x.resume_ms[i] = clip(x.resume_ms[i] + 1); }
      if (CONTINUED_KEYS.includes(continued)) add(x.continued, continued, 1);
      if (resumedKb > 0 && CONTINUED_KEYS.includes(continued)) x.resumed_kb = clip(x.resumed_kb + resumedKb);
      if (RESTARTED_KEYS.includes(restarted)) add(x.restarted, restarted, 1);
    });
  }

  // 37.4: what the install keeps of a UTC day for `api` and `ready`, across its sends: the (host, route) pairs counted
  // (at most 12), each entry's (to, why) moves (at most 4), the routes and whether a `ready` were sealed (day_first)
  _apiDay(day) {
    const all = this.state.get('telemetry.apiday') || {};
    return all[day] || { pairs: [], moves: {}, routes: [], ready: false };
  }
  _putApiDay(day, rec) {
    const all = this.state.get('telemetry.apiday') || {};
    all[day] = rec;
    const keys = Object.keys(all).sort();
    while (keys.length > 8) delete all[keys.shift()];
    this.state.set('telemetry.apiday', all);
  }
  _apiEntry(d, host, route) {
    const v = (d.v4 = d.v4 || {});
    const all = (v.api = v.api || {});
    const k = `${host} ${route}`;
    if (!all[k]) {
      const rec = this._apiDay(d.day);
      if (!rec.pairs.includes(k)) {
        if (rec.pairs.length >= API_MAX) return null;
        rec.pairs.push(k);
        this._putApiDay(d.day, rec);
      }
      all[k] = { requests: 0, fail: {}, total: Array(B9).fill(0), new_conn: 0, reused: 0, connect: Array(B9).fill(0), proto: {}, moves: {} };
    }
    return all[k];
  }

  /**
   * API_40.md 37.3: one API request that ended, on its host and route: its class (or none), its time to the whole answer
   * (ms, or null: no status, cut, cancelled), whether it opened a connection (`conn` new or reused, null when the
   * platform cannot tell) and that connection's time, its HTTP version. A 13th (host, route) of the day is not counted.
   */
  recordApi({ host, route, cls = null, totalMs = null, conn = null, connectMs = null, proto = null } = {}) {
    const h = typeof host === 'string' ? asciiLower(host) : '';
    if (!hostAllowed(h) || !API_ROUTES.includes(route)) return;
    this._edit((d) => {
      const e = this._apiEntry(d, h, route);
      if (!e) return;
      add(e, 'requests', 1);
      if (cls && FAIL_KEYS.includes(cls)) add(e.fail, cls, 1);
      if (Number.isFinite(totalMs) && totalMs >= 0) { const i = bucketOf(totalMs, TOTAL_MS_BOUNDS); e.total[i] = clip(e.total[i] + 1); }
      if (conn === 'new') {
        add(e, 'new_conn', 1);
        if (Number.isFinite(connectMs) && connectMs >= 0) { const i = bucketOf(connectMs, TOTAL_MS_BOUNDS); e.connect[i] = clip(e.connect[i] + 1); }
      } else if (conn === 'reused') add(e, 'reused', 1);
      if (proto && PROTO_KEYS.includes(proto)) add(e.proto, proto, 1);
    });
  }

  /** 37.3 item 6: a request of `route` left `host` for `to` because of `why` (a class), counted on host's entry. */
  recordApiMove({ host, route, to, why } = {}) {
    const h = typeof host === 'string' ? asciiLower(host) : '', t = typeof to === 'string' ? asciiLower(to) : '';
    if (!hostAllowed(h) || !hostAllowed(t) || h === t || !API_ROUTES.includes(route) || !FAIL_KEYS.includes(why)) return;
    this._edit((d) => {
      const e = this._apiEntry(d, h, route);
      if (!e) return;
      const k = `${h} ${route}`, m = `${t} ${why}`;
      const rec = this._apiDay(d.day);
      const seen = rec.moves[k] || [];
      if (!seen.includes(m)) {
        if (seen.length >= API_MOVES_MAX) return;
        rec.moves[k] = [...seen, m];
        this._putApiDay(d.day, rec);
      }
      add(e.moves, m, 1);
    });
  }

  /** API_40.md 37.5: the time from the app's first ask to a model ready (`first` or `later`, in seconds), or
   * `not_ready` (the ask ended without a model). */
  recordReady(kind, seconds = null) {
    this._edit((d) => {
      const v = (d.v4 = d.v4 || {});
      const r = (v.ready = v.ready || { first: Array(READY_S_BOUNDS.length + 1).fill(0), later: Array(READY_S_BOUNDS.length + 1).fill(0), not_ready: 0 });
      if (kind === 'not_ready') add(r, 'not_ready', 1);
      else if ((kind === 'first' || kind === 'later') && Number.isFinite(seconds) && seconds >= 0) { const i = bucketOf(seconds, READY_S_BOUNDS); r[kind][i] = clip(r[kind][i] + 1); }
    });
  }

  /**
   * 38.8: the day's `downloads` with each entry's continuity fields (each left out when 0); counts of a revision and
   * build with no entry that day get one of their own (bytes, success, failed and resumed 0, profile web-cpu).
   */
  static downloadsWithContinuity(p) {
    const list = (p.downloads || []).map((d) => ({ ...d }));
    const cont = (p.v4 && p.v4.cont) || {};
    for (const [k, x] of Object.entries(cont)) {
      const [revision, build] = k.split('|');
      const f = Telemetry4.continuityFields(x);
      if (!Object.keys(f).length) continue;
      let d = list.find((y) => y.revision === revision && (y.build || '') === (build || '') && y.profile === 'web-cpu');
      if (!d) { d = { revision, ...(build ? { build } : {}), profile: 'web-cpu', bytes: 0, success: 0, failed: 0, resumed: 0 }; list.push(d); }
      Object.assign(d, f);
    }
    return list;
  }

  /** 38.8: one entry's continuity fields as the server takes them, each left out when 0. */
  static continuityFields(x) {
    const out = {};
    if (!x) return out;
    const n = (v) => (Number.isFinite(v) && v > 0 ? Math.min(10_000_000, Math.round(v)) : 0);
    const keyed = (o, keys) => Object.fromEntries(keys.filter((k) => o && n(o[k]) > 0).map((k) => [k, n(o[k])]));
    const continued = keyed(x.continued, CONTINUED_KEYS);
    const restarted = keyed(x.restarted, RESTARTED_KEYS);
    if (Object.keys(continued).length) {
      out.continued = continued;
      if (n(x.resumed_kb) > 0) out.resumed_kb = n(x.resumed_kb);
      const ms = Array.from({ length: RESUME_MS_BOUNDS.length + 1 }, (_, i) => n(Array.isArray(x.resume_ms) ? x.resume_ms[i] : 0));
      // (never above continued.start: 38.8)
      if (ms.some((v) => v > 0) && ms.reduce((a, b) => a + b, 0) <= (continued.start || 0)) out.resume_ms = ms;
    }
    if (Object.keys(restarted).length) out.restarted = restarted;
    return out;
  }

  /** 37.4: the day's `api` as the server takes it (every field in every entry; day_first per route). */
  static apiBody(v, { routesSealed = [] } = {}) {
    const out = [];
    const firstOf = new Set(routesSealed);
    const n = (x) => (Number.isFinite(x) && x > 0 ? Math.min(10_000_000, Math.round(x)) : 0);
    const list = (a) => Array.from({ length: B9 }, (_, i) => n(Array.isArray(a) ? a[i] : 0));
    const keyed = (o, keys) => Object.fromEntries(keys.filter((k) => o && n(o[k]) > 0).map((k) => [k, n(o[k])]));
    for (const [k, e] of Object.entries((v && v.api) || {})) {
      if (out.length >= API_MAX || !e) continue;
      const [host, route] = k.split(' ');
      if (!hostAllowed(host) || !API_ROUTES.includes(route)) continue;
      const moves = [];
      for (const [mk, c] of Object.entries(e.moves || {})) {
        const [to, why] = mk.split(' ');
        if (n(c) > 0 && moves.length < API_MOVES_MAX && hostAllowed(to) && to !== host && FAIL_KEYS.includes(why)) moves.push({ to, why, n: n(c) });
      }
      const dayFirst = firstOf.has(route) ? 0 : 1;
      firstOf.add(route);
      out.push({ host, route, requests: n(e.requests), fail: keyed(e.fail, FAIL_KEYS), total_ms: list(e.total), new_conn: n(e.new_conn), reused: n(e.reused),
        connect_ms: list(e.connect), proto: keyed(e.proto, PROTO_KEYS), moves, day_first: dayFirst });
    }
    return out;
  }

  // 34.9.3 items 2, 5, 6 and 34.9.4, 34.9.7 item 4: what the install keeps of a UTC day beside its counts, read back at
  // the next start: the hosts counted that day (at most 8 across all its sends), the hosts already sealed (day_first),
  // the sends after a download made, and the (from, to, why) moves counted
  _hostsDay(day) {
    const all = this.state.get('telemetry.hostsday') || {};
    return all[day] || { hosts: [], sealed: [], sends: 0, pairs: [] };
  }
  _putHostsDay(day, rec) {
    const all = this.state.get('telemetry.hostsday') || {};
    all[day] = rec;
    const keys = Object.keys(all).sort();
    while (keys.length > 8) delete all[keys.shift()];
    this.state.set('telemetry.hostsday', all);
  }

  // the record of `host` in day record `d` (a host of the allow-list; none for a ninth host of the day across all its
  // sends, 34.9.3 item 6), made when first counted
  _hostEntry(d, h) {
    const v = (d.v4 = d.v4 || {});
    const all = (v.hosts = v.hosts || {});
    if (!all[h]) {
      const rec = this._hostsDay(d.day);
      if (!rec.hosts.includes(h)) {
        const seen = new Set([...rec.hosts, ...Object.keys(all)]);
        if (seen.size >= HOSTS_MAX) return null;
        rec.hosts.push(h);
        this._putHostsDay(d.day, rec);
      }
    }
    return (all[h] = all[h] || { files: 0, bytes: 0, requests: 0, unreachable: 0, ttfb: Array(HOST_TTFB_MS.length + 1).fill(0), kbps: Array(HOST_KBPS.length + 1).fill(0) });
  }

  /**
   * 34.6: one model request's facts on a models host, into today's record: `requests` (1 when sent), `unreachable` (1
   * when it ended unreachable, 28.3 item 3), `ttfbMs` (from sent to status, when a status came), `bytes` (model bytes
   * it received), `transfer` ({ bytes, ms }: its body, rated when 256 KiB or more), `files` (1 when the file's last
   * byte came from it). A host off the allow-list, or a ninth host of the day, is not counted.
   */
  recordHost(host, { requests = 0, unreachable = 0, ttfbMs = null, bytes = 0, transfer = null, files = 0, hedged = 0, cls = null, proto = null } = {}) {
    const h = typeof host === 'string' ? asciiLower(host) : '';
    if (!hostAllowed(h)) return;
    this._edit((d) => {
      const e = this._hostEntry(d, h);
      if (!e) return;
      add(e, 'requests', requests);
      // 34.9.1 (4.0.5 on the web): why the request failed (one class, when it ended) and its HTTP version (with a status)
      if (cls && FAIL_KEYS.includes(cls)) { e.fail = e.fail || {}; add(e.fail, cls, 1); }
      if (proto && PROTO_KEYS.includes(proto)) { e.proto = e.proto || {}; add(e.proto, proto, 1); }
      // 34.4 (4.0.5): this host's request had no status when the second was sent
      if (hedged) add(e, 'hedged', hedged);
      add(e, 'unreachable', unreachable);
      add(e, 'files', files);
      e.bytes = Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.round(e.bytes + Math.max(0, bytes))));
      if (Number.isFinite(ttfbMs) && ttfbMs >= 0) { const i = under(ttfbMs, HOST_TTFB_MS); e.ttfb[i] = clip(e.ttfb[i] + 1); }
      if (transfer && transfer.bytes >= HOST_TRANSFER_MIN) {
        const i = under(transfer.bytes / Math.max(1, transfer.ms), HOST_KBPS); // bytes per ms is kB/s
        e.kbps[i] = clip(e.kbps[i] + 1);
      }
    });
  }

  /**
   * SPLIT_40.md 35.9 (4.0.5): one count of section 35 on `host`: the decide's probes, would_probe, slow_switches (a cut
   * for slowness), gain (`n` the bucket of the verdict's ratio), bad_body (35.7, a 34.9.1 class); the SDK's wasted
   * (bytes discarded after a cut) and arms (`arms_count` or `arms_acted`, `n` 0 for a download that ended, 1 for one
   * that failed).
   */
  recordSplit(host, field, n = 1) {
    const h = typeof host === 'string' ? asciiLower(host) : '';
    if (!hostAllowed(h) || !Number.isFinite(n) || n < 0) return;
    this._edit((d) => {
      const e = this._hostEntry(d, h);
      if (!e) return;
      if (field === 'gain') { e.gain = e.gain || Array(6).fill(0); const i = Math.min(5, Math.floor(n)); e.gain[i] = clip(e.gain[i] + 1); }
      else if (field === 'arms_count' || field === 'arms_acted') {
        const k = field === 'arms_count' ? 'count' : 'acted';
        e.arms = e.arms || { count: [0, 0], acted: [0, 0] };
        const i = n ? 1 : 0;
        e.arms[k][i] = clip(e.arms[k][i] + 1);
      } else if (field === 'bad_body') { e.fail = e.fail || {}; add(e.fail, 'bad_body', n); }
      else if (field === 'wasted') e.wasted_b = Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.round((e.wasted_b || 0) + n)));
      else if (['probes', 'would_probe', 'slow_switches'].includes(field)) add(e, field, n);
    });
  }

  /**
   * 34.9.7 item 1: `n` model requests left `from` for `to` for the reason `why` (a class of 34.9.1, `slow`, `hedge`),
   * counted on from's entry when `to` is asked. At most 32 distinct (from, to, why) a UTC day across its sends.
   */
  recordMove(from, to, why, n = 1) {
    const f = typeof from === 'string' ? asciiLower(from) : '', t = typeof to === 'string' ? asciiLower(to) : '';
    if (!hostAllowed(f) || !hostAllowed(t) || f === t || !MOVE_WHY.includes(why) || !(n > 0)) return;
    this._edit((d) => {
      const pair = `${f} ${t} ${why}`;
      const rec = this._hostsDay(d.day);
      if (!rec.pairs.includes(pair)) {
        if (rec.pairs.length >= MOVES_MAX) return;
        rec.pairs.push(pair);
        this._putHostsDay(d.day, rec);
      }
      const e = this._hostEntry(d, f);
      if (!e) return;
      e.moves = e.moves || {};
      add(e.moves, `${t} ${why}`, n);
    });
  }

  /** 34.9.7 items 2 and 3: a file's or a download's end on `host`: moved, failed (by `cls`), cancelled, paused, ready,
   * not_ready. */
  recordOutcome(host, key, cls = null) {
    const h = typeof host === 'string' ? asciiLower(host) : '';
    if (!hostAllowed(h) || !OUTCOME_KEYS.includes(key) || (key === 'failed' && !FAIL_KEYS.includes(cls))) return;
    this._edit((d) => {
      const e = this._hostEntry(d, h);
      if (!e) return;
      e.outcome = e.outcome || {};
      if (key === 'failed') { e.outcome.failed = e.outcome.failed || {}; add(e.outcome.failed, cls, 1); } else add(e.outcome, key, 1);
    });
  }

  /** steering_40.json `hosts_send` (a replay's `count` step): counts added to `host`'s record as they are. */
  addHostCounts(host, a = {}) {
    const h = typeof host === 'string' ? asciiLower(host) : '';
    if (!hostAllowed(h)) return;
    this._edit((d) => {
      const e = this._hostEntry(d, h);
      if (!e) return;
      for (const k of ['files', 'requests', 'unreachable', 'hedged', 'slow_switches']) if (a[k]) add(e, k, a[k]);
      if (a.bytes) e.bytes = Math.min(Number.MAX_SAFE_INTEGER, e.bytes + a.bytes);
      for (const [k, len, f] of [['ttfb', HOST_TTFB_MS.length + 1, 'ttfb_ms'], ['kbps', HOST_KBPS.length + 1, 'kbps']]) {
        if (Array.isArray(a[f])) for (let i = 0; i < len; i++) e[k][i] = clip(e[k][i] + (a[f][i] || 0));
      }
      for (const f of ['fail', 'proto']) if (a[f]) { e[f] = e[f] || {}; for (const [k, n] of Object.entries(a[f])) add(e[f], k, n); }
    });
  }

  /** 34.6: the day's `hosts` as the server takes it; 34.4's hedged and 34.5's slow_switches as counted (4.0.5); 34.9's
   * fail, proto and day_first and 34.9.7's moves and outcome with `detail` (`dayFirst(host)`: 1 or 0); 35.9's five
   * fields with `split` (the switch SEND_SPLIT). */
  static hostsBody(v, { split = false, detail = false, dayFirst = () => 1 } = {}) {
    const out = [];
    for (const [host, e] of Object.entries((v && v.hosts) || {})) {
      if (out.length >= HOSTS_MAX || !hostAllowed(host) || !e) continue;
      const n = (x) => (Number.isFinite(x) && x > 0 ? Math.min(Number.MAX_SAFE_INTEGER, Math.round(x)) : 0);
      const list = (a, len) => Array.from({ length: len }, (_, i) => n(Array.isArray(a) ? a[i] : 0));
      const entry = { role: 'models', host: asciiLower(host), files: n(e.files), bytes: n(e.bytes), requests: n(e.requests), unreachable: n(e.unreachable),
        hedged: n(e.hedged), slow_switches: n(e.slow_switches), ttfb_ms: list(e.ttfb, HOST_TTFB_MS.length + 1), kbps: list(e.kbps, HOST_KBPS.length + 1) };
      if (detail) {
        const keyed = (o, keys) => Object.fromEntries(keys.filter((k) => o && n(o[k]) > 0).map((k) => [k, Math.min(10_000_000, n(o[k]))]));
        entry.fail = keyed(e.fail, FAIL_KEYS);
        entry.proto = keyed(e.proto, PROTO_KEYS);
        entry.day_first = dayFirst(entry.host) ? 1 : 0;
        const moves = [];
        for (const [k, c] of Object.entries(e.moves || {})) {
          const [to, why] = k.split(' ');
          if (n(c) > 0 && hostAllowed(to) && to !== entry.host && MOVE_WHY.includes(why)) moves.push({ to, why, n: Math.min(10_000_000, n(c)) });
        }
        if (moves.length) entry.moves = moves;
        if (e.outcome) {
          const o = {};
          for (const k of OUTCOME_KEYS) {
            if (k === 'failed') { const f = keyed(e.outcome.failed, FAIL_KEYS); if (Object.keys(f).length) o.failed = f; } else if (n(e.outcome[k]) > 0) o[k] = Math.min(10_000_000, n(e.outcome[k]));
          }
          if (Object.keys(o).length) entry.outcome = o;
        }
      }
      if (split) {
        const arms = e.arms || {};
        Object.assign(entry, { probes: n(e.probes), would_probe: n(e.would_probe), gain: list(e.gain, 6), wasted: Math.floor(n(e.wasted_b) / 1000),
          arms: { count: list(arms.count, 2), acted: list(arms.acted, 2) } });
      }
      out.push(entry);
    }
    return out;
  }

  // ---- the install's days and the open session (state keys written with the counters) ----
  journal() { return LearnerJournal.from(this.state.get('learner')); }
  _saveJournal(j) { this.state.set('learner', j.toJSON()); }

  // edit the payload of `day` (a take recovered after a kill counts on its own day, 17.6), or today's
  _edit(fn) {
    if (!this._at) return super._edit(fn);
    if (!this.enabled) return;
    const days = this._days();
    const day = this._at;
    if (!days[day]) days[day] = { v: 2, day, product: this.product, platform: this.platform, sdk_version: this.sdkVersion, app_version: this.appVersion, device: this.device, cohorts: [], coverage: {}, downloads: [] };
    fn(days[day]);
    const keys = Object.keys(days).sort();
    while (keys.length > 7) delete days[keys.shift()];
    this._save(days);
  }
  on(day, f) { const at = this._at; this._at = day && /^\d{4}-\d{2}-\d{2}$/.test(day) && day >= utcDay(this.clock() - 6 * 86_400_000) ? day : null; try { return f(); } finally { this._at = at; } }

  /**
   * A take ended (17.8): an active day when it had audio; a finished take's seconds into take_s and its speech by
   * local hour into hour_speech_s; its audio into the open analytics session (session_s). `hourSpeechMs`: { hour: ms }.
   */
  recordTake({ samples = 0, sampleRate = 16000, aborted = false, hourSpeechMs = {} }) {
    if (!this.enabled || samples <= 0) return;
    const now = this.clock(), day = utcDay(now);
    const j = this.journal();
    j.markActive(day, this.local(now).day);
    this._saveJournal(j);
    const audioMs = Math.floor((1000 * samples) / sampleRate);
    this._edit((d) => {
      const v = (d.v4 = d.v4 || {});
      if (!aborted) {
        v.take_s = v.take_s || new Array(8).fill(0);
        v.take_s[bucket(audioMs / 1000, TAKE_BUCKETS[1])]++;
        v.hour_ms = v.hour_ms || {};
        for (const [h, ms] of Object.entries(hourSpeechMs || {})) if (ms > 0 && +h >= 0 && +h <= 23) add(v.hour_ms, String(+h), ms);
      }
    });
    const s = this.state.get('analytics.session') || { day, audioMs: 0 };
    s.audioMs += audioMs;
    this.state.set('analytics.session', s);
  }

  /** The page session ends (the page is left, the Client closes, or a kill left one open): its audio into session_s. */
  closeSession() {
    const s = this.state.get('analytics.session');
    if (!s) return;
    this.state.set('analytics.session', null);
    if (!this.enabled || !(s.audioMs > 0)) return;
    this.on(s.day, () => this._edit((d) => {
      const v = (d.v4 = d.v4 || {});
      v.session_s = v.session_s || new Array(7).fill(0);
      v.session_s[bucket(s.audioMs / 1000, SESSION_BUCKETS[1])]++;
    }));
  }

  /**
   * One finished take's counts (17.1, 17.8, 17.9), from recited.js takeCounts: `c` = { source, measured, app, judged,
   * range: { surah, first, last } of the measured take }. `repeatSeen`: the measured ayahs of this page session;
   * `detectorRan`: the take was fed to the detector; `recovered`: finished from the journal after a kill.
   */
  countTake(c, { repeatSeen = new Set(), detectorRan = false, recovered = false, day = null } = {}) {
    this.on(day, () => {
      const dayKey = this._at || utcDay(this.clock());
      const j = this.journal();
      this._edit((d) => {
        const v = (d.v4 = d.v4 || {});
        const takes = (v.recited_takes = v.recited_takes || {});
        if (c.source === 'measured') {
          const { surah, first, last } = c.range;
          add(d, 'ayahs', last - first + 1);
          d.surah_ayahs = d.surah_ayahs || {};
          add(d.surah_ayahs, String(surah), last - first + 1);
          // 22.7 (4.1.0): and 1 for each ayah of the range, in the same step, the same day, from the same take
          d.ayah_counts = d.ayah_counts || {};
          for (let a = first; a <= last; a++) add(d.ayah_counts, `${surah}:${a}`, 1);
          add(takes, 'measured', 1);
          if (c.context) add(takes, 'context', 1);
          v.juz = v.juz || {};
          for (let a = first; a <= last; a++) {
            add(v.juz, String(juzOf(surah, a)), 1);
            const k = `${surah}:${a}`;
            if (repeatSeen.has(k)) add(v, 'repeat_ayahs', 1); else repeatSeen.add(k);
          }
        } else if (c.source === 'app') {
          add(d, 'app_ayahs', c.app.ayahs);
          d.app_surah_ayahs = d.app_surah_ayahs || {};
          add(d.app_surah_ayahs, String(c.app.surah), c.app.ayahs);
          add(takes, 'app', 1);
        } else if (detectorRan) {
          add(takes, 'none', 1);
        }
        if (recovered) add(takes, 'recovered', 1);
        const g = c.judged;
        if (g && (g.ayahs || g.unpaired || g.mistakes)) {
          d.judged = d.judged || {};
          for (const k of JUDGED_KEYS) if (g[k]) add(d.judged, k, g[k]);
          for (const [f, m] of [['judged_surah_ayahs', g.bySurah], ['correct_surah_ayahs', g.correctBySurah]]) {
            for (const [s, n] of Object.entries(m || {})) if (n) { d[f] = d[f] || {}; add(d[f], s, n); }
          }
          for (const [rule, n] of Object.entries(g.rules || {})) {
            d.rule_checks = d.rule_checks || {}; d.rule_flags = d.rule_flags || {};
            add(d.rule_checks, rule, n); d.rule_flags[rule] = Math.min(d.rule_checks[rule], (d.rule_flags[rule] || 0) + n);
          }
          if (g.ayahs) {
            const t = j.tenure(dayKey);
            v.tenure = v.tenure || {};
            const x = (v.tenure[t] = v.tenure[t] || { judged: 0, correct: 0 });
            x.judged = clip(x.judged + g.ayahs);
            x.correct = clip(x.correct + g.correct);
            for (const a of g.ayahList || []) j.judged(dayKey, a.correct);
          }
        }
      });
      this._saveJournal(j);
    });
  }

  /** One lease request's outcome (17.8 `lease`): 'ok' or a cause of LEASE_CAUSES. */
  recordLease(outcome) {
    this._edit((d) => {
      const v = (d.v4 = d.v4 || {});
      if (outcome === 'ok') add(v, 'lease_ok', 1);
      else { v.lease_failed = v.lease_failed || {}; add(v.lease_failed, LEASE_CAUSES.includes(outcome) ? outcome : 'other', 1); }
    });
  }

  /** A send point (3.x seal) with the facts of 17.8 and 17.9 sealed into a day's first delta, in the same step. */
  seal({ before = null } = {}) {
    const off = this.metricsOff();
    const days = this._days();
    const sealed = this._sealed();
    const j = this.journal();
    let n = 0;
    for (const day of Object.keys(days).sort()) {
      if (before && day >= before) continue; // (34.9.3 item 4: the days that ended, before the send after a download)
      const p = days[day];
      const v = (p.v4 = p.v4 || {});
      if (!off.has('learner')) { const f = j.takeFacts(day); if (f) { v.learner = f.learner; v.learner_gap = f.gap; v.streak = f.streak; } }
      if (!off.has('judged')) { const t = j.takeTrend(day); if (t) v.trend = t; }
      const ad = this._apiDay(day);
      const body = Telemetry4.wire(p, off, { hosts: this.sendHosts, split: this.sendSplit, detail: this.sendDetail, dayFirst: this._dayFirst(day),
        api: this.sendApi, routesSealed: ad.routes, readySealed: ad.ready, continuity: this.sendContinuity, ayahCounts: this.sendAyahCounts });
      // 37.4: an idle delta is not sealed. Its counts wait, unsealed, for the next delta with other
      // content; a day that ended with them waiting drops them, never sent alone
      if (Telemetry4.idle(body)) {
        if (day < utcDay(this.clock())) delete days[day];
        continue;
      }
      delete days[day];
      if (!Telemetry4.hasContent(body)) continue;
      this._markSealed(day, body.hosts);
      if (body.api || body.ready) {
        for (const e of body.api || []) if (!ad.routes.includes(e.route)) ad.routes.push(e.route);
        if (body.ready) ad.ready = true;
        this._putApiDay(day, ad);
      }
      const reportId = globalThis.crypto.getRandomValues(new Uint8Array(16)).reduce((s, b) => s + b.toString(16).padStart(2, '0'), '');
      sealed.push({ report_id: reportId, day, body: JSON.stringify({ ...body, report_id: reportId }), attempts: 0, next: 0 });
      n++;
    }
    this._saveJournal(j);
    this._putSealed(this._fresh(sealed));
    this._save(days);
    return n;
  }

  // 34.9.4: day_first of `day`: 1 for a host no entry of that day was sealed for yet (read, not changed)
  _dayFirst(day) {
    const sealed = new Set(this._hostsDay(day).sealed);
    return (h) => (sealed.has(h) ? 0 : 1);
  }
  // the hosts of a body sealed for `day`: their later entries that day carry day_first 0
  _markSealed(day, hosts) {
    if (!Array.isArray(hosts) || !hosts.length || !this.sendDetail) return;
    const rec = this._hostsDay(day);
    for (const e of hosts) if (!rec.sealed.includes(e.host)) rec.sealed.push(e.host);
    this._putHostsDay(day, rec);
  }

  /**
   * 34.9.2 (the send after a download): today's host counts not yet sealed, sealed alone into a delta of their own: the
   * v2 body's head, cohorts [], a fresh report_id and `hosts`, nothing else; every other count of the day stays for the
   * next ordinary send point. Nothing to seal (no host counted since the last seal), telemetry off, `hosts` held, or
   * the day's DL_SENDS made: nothing sealed (34.9.2 item 4, 34.9.3 item 5). Returns 1 when a body was sealed.
   */
  sealHosts() {
    if (!this.enabled || !this.sendHosts) return 0;
    const day = utcDay(this.clock());
    // 34.9.3 item 4: a day that ended is sealed with its last delta (the web has no timer at 00:00 UTC: the day's
    // counts are sealed here, before today's, so they go first)
    if (Object.keys(this._days()).some((d) => d < day)) this.seal({ before: day });
    const days = this._days();
    const p = days[day];
    const v = p && p.v4;
    if (!v || !v.hosts || !Object.keys(v.hosts).length) return 0;
    const rec = this._hostsDay(day);
    if (rec.sends >= this.dlSends) return 0;
    const hosts = Telemetry4.hostsBody(v, { split: this.sendSplit, detail: this.sendDetail, dayFirst: this._dayFirst(day) });
    if (!hosts.length) return 0;
    delete v.hosts;
    this._save(days);
    const reportId = newReportId();
    const body = { v: 2, day, product: p.product, platform: p.platform, sdk_version: p.sdk_version, app_version: p.app_version, device: p.device, cohorts: [],
      report_id: reportId, hosts };
    const sealed = this._sealed();
    sealed.push({ report_id: reportId, day, body: JSON.stringify(body), attempts: 0, next: 0 });
    this._putSealed(this._fresh(sealed));
    this._markSealed(day, hosts);
    const after = this._hostsDay(day);
    after.sends += 1;
    this._putHostsDay(day, after);
    return 1;
  }

  /** Everything dropped (flags.analytics false), the day's host bookkeeping with it. */
  clear() { super.clear(); this.state.set('telemetry.hostsday', null); this.state.set('telemetry.apiday', null); }

  /**
   * 37.4: a delta whose only content would be `api` entries of the events route, none with a failure:
   * the delta's own send counts the one before it, so without this an install left open and idle would post at every
   * send point. A failure among them (no answer, a status that is not 2xx, a cut) sends them; so does anything else
   * (a count of PLATFORM_CLIENT 6, hosts, ready, an api entry of another route).
   */
  static idle(b) {
    if (!Array.isArray(b.api) || !b.api.length || b.ready) return false;
    if (!b.api.every((e) => e.route === 'events' && !Object.values(e.fail || {}).some((n) => n > 0))) return false;
    return !Telemetry4.hasContent({ ...b, api: undefined });
  }

  static hasContent(b) {
    return baseHas.call(Telemetry, b) || ['app_ayahs', 'app_surah_ayahs', 'judged', 'juz_ayahs', 'hour_speech_s', 'take_s', 'session_s', 'learner',
      'repeat_ayahs', 'recited_takes', 'lease', 'trend', 'hosts', 'api', 'ready', 'ayah_counts'].some((k) => b[k] !== undefined);
  }

  /** The closed body: the 3.x body, the 4.0 fields each left out when empty, none of a group switched off; `hosts`
   * (34.6) only with the switch on (`hosts: true`) and a host counted that day. */
  static wire(p, off = new Set(), { hosts = false, split = false, detail = false, dayFirst = () => 1, api = false, routesSealed = [], readySealed = false, continuity = false, ayahCounts = false } = {}) {
    const out = baseWire.call(Telemetry, { ...p, coverage: {}, downloads: continuity ? Telemetry4.downloadsWithContinuity(p) : p.downloads });
    delete out.reported;
    const v = p.v4 || {};
    const surahs = (m) => Object.fromEntries(Object.entries(m || {}).filter(([k, n]) => +k >= 1 && +k <= 114 && n > 0).map(([k, n]) => [k, clip(n)]));
    if (p.app_ayahs > 0) out.app_ayahs = clip(p.app_ayahs);
    for (const f of ['app_surah_ayahs', 'judged_surah_ayahs', 'correct_surah_ayahs']) { const m = surahs(p[f]); if (Object.keys(m).length) out[f] = m; }
    const jd = Object.fromEntries(JUDGED_KEYS.filter((k) => p.judged && p.judged[k] > 0).map((k) => [k, clip(p.judged[k])]));
    if (Object.keys(jd).length) out.judged = jd;
    const juz = Object.fromEntries(Object.entries(v.juz || {}).filter(([k, n]) => +k >= 1 && +k <= 30 && n > 0));
    if (Object.keys(juz).length) out.juz_ayahs = juz;
    if (v.repeat_ayahs > 0) out.repeat_ayahs = clip(v.repeat_ayahs);
    const takes = Object.fromEntries(RECITED_KEYS.filter((k) => v.recited_takes && v.recited_takes[k] > 0).map((k) => [k, clip(v.recited_takes[k])]));
    if (Object.keys(takes).length) out.recited_takes = takes;
    if (v.take_s && v.take_s.some((x) => x > 0)) out.take_s = hist(TAKE_BUCKETS[0], v.take_s);
    if (v.session_s && v.session_s.some((x) => x > 0)) out.session_s = hist(SESSION_BUCKETS[0], v.session_s);
    const hours = Object.fromEntries(Object.entries(v.hour_ms || {}).filter(([h, ms]) => +h >= 0 && +h <= 23 && ms > 0).map(([h, ms]) => [h, Math.min(86_400, ms / 1000)]));
    if (Object.keys(hours).length) out.hour_speech_s = hours;
    const lease = {};
    if (v.lease_ok > 0) lease.ok = clip(v.lease_ok);
    const lf = Object.fromEntries(LEASE_CAUSES.filter((k) => v.lease_failed && v.lease_failed[k] > 0).map((k) => [k, clip(v.lease_failed[k])]));
    if (Object.keys(lf).length) lease.failed = lf;
    if (Object.keys(lease).length) out.lease = lease;
    const ten = {};
    for (const k of TENURE_KEYS) { const x = v.tenure && v.tenure[k]; if (x && x.judged > 0) ten[k] = { judged: clip(x.judged), correct: clip(Math.min(x.correct, x.judged)) }; }
    if (Object.keys(ten).length) out.judged_tenure = ten;
    if (v.learner) out.learner = v.learner;
    if (v.learner_gap) out.learner_gap = { [v.learner_gap]: 1 };
    if (v.streak) out.streak = { [v.streak]: 1 };
    if (v.trend) out.trend = { [v.trend]: 1 };
    if (hosts) { const h = Telemetry4.hostsBody(v, { split, detail, dayFirst }); if (h.length) out.hosts = h; }
    // 37.4, 37.5 (4.0.5): the API's calls and the time to a ready model, with the switch SEND_API
    if (api) {
      const a = Telemetry4.apiBody(v, { routesSealed });
      if (a.length) out.api = a;
      const r = v.ready;
      const nine = (x) => Array.from({ length: READY_S_BOUNDS.length + 1 }, (_, i) => clip((Array.isArray(x) ? x[i] : 0) || 0));
      if (r && (r.not_ready > 0 || (r.first || []).some((x) => x > 0) || (r.later || []).some((x) => x > 0))) {
        out.ready = { first: nine(r.first), later: nine(r.later), not_ready: clip(r.not_ready || 0), day_first: readySealed ? 0 : 1 };
      }
    }
    for (const g of off) for (const f of METRIC_GROUPS[g] || []) delete out[f];
    const reported = REPORTED_4.filter((k) => out[k] !== undefined);
    if (reported.length) out.reported = reported;
    // 22.7 (4.1.0): measured, never in `reported`, in no group of flags.metrics; last, in the room the body leaves (22.7.3
    // item 3: the report_id the seal adds counted in)
    if (ayahCounts && p.ayah_counts) {
      // (in UTF-8 bytes: the field's keys and counts are ASCII, the rest of the body may not be: an app version)
      const room = BODY_MAX - utf8Length(JSON.stringify({ ...out, report_id: '0'.repeat(32) })) - '"ayah_counts":,"ayah_counts_dropped":6236,'.length;
      const a = ayahCountsBody(p.ayah_counts, { room });
      if (a) Object.assign(out, a);
    }
    return out;
  }

}
