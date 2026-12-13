// A key's own builds. One storage folder may serve more than
// one key: the frame's storage is per site (and per `storage` option), the Node path's per app, and an app's development
// key and production key are the same app on the same device. On 2026-12-12 a release build opened the build only the
// development key's config named, because the build in use was one record per folder. From 4.1.2:
//
//   - the stored state of a key (the signed config, the remembered refusal) is written with the key it was asked under
//     and read only by a Client of that key (50.2 item 2). The web keeps no app token (it is per page load), so a record
//     with no key, written before 4.1.2, is the reading Client's own;
//   - each key has its own current-build record, `files.current:<key>` (50.2 item 3). A Client opens, trials against and
//     keeps only its own key's build in use; a record with no key (`files.current`, before 4.1.2) is adopted by the first
//     Client that reads it, and with no record of its own a Client's open is a first install of its config's build;
//   - build files stay shared per build, and a prune keeps every build any key's record names (50.2 item 4).
//
// The functions below are the rules as the contract's tools/keybuilds50.py states them; the vectors of
// vectors/key_builds_50.json run through them (test/v4/key_builds50.test.mjs).
import { utf8, hex, sha256 } from './bytes.js';

/** 50.1: a developer key qlk_v1_<id>_<22 base64url>, its id as qlab-api's keys.ts has it. */
export const KEY_RE = /^qlk_v1_([a-z0-9][a-z0-9-]{1,38}[a-z0-9])_([A-Za-z0-9_-]{22})$/;

/** 50.1: the key id of a developer key, or null for a string not of that form. */
export function keyIdOf(key) {
  const m = typeof key === 'string' ? KEY_RE.exec(key) : null;
  return m ? m[1] : null;
}

/**
 * The tag this SDK writes its state of a key with: the key id, or for a string not of 50.1's form (no such key reaches
 * the server) `#` and 32 hex of its SHA-256, which no key id can be.
 */
export async function keyTagOf(key) {
  return keyIdOf(key) || `#${hex(await sha256(utf8(String(key)))).slice(0, 32)}`;
}

/**
 * 50.2 item 2: whose the stored state is, and whether this Client uses it: [owner, use]. `storedKey` the key it was
 * written with (null: before section 50), `tokenKey` the key the stored token names (null: none, or one that names no
 * key; on the web always null, there is no stored token).
 */
export function storedOwner(keyId, storedKey, tokenKey = null) {
  const owner = storedKey !== null && storedKey !== undefined ? storedKey : tokenKey !== null && tokenKey !== undefined ? tokenKey : keyId;
  return [owner, owner === keyId];
}

/**
 * 50.2 item 3: this key's build in use and what the app's open does. `records` each key's current-build record
 * ({ key, build }), `legacy` a record with no key ({ build, owner }) or null, `config` the build the key's config in
 * force names (null: none). Returns { inUse, adopted, open }, open one of `in_use` (the config names it, or there is no
 * config in force), `in_use_update` (the config names another build: it downloads and trials, 44.2), `first_install`
 * (no build in use: the config's build), `needs_connection` (neither).
 */
export function inUseOf(keyId, records, legacy, config) {
  const own = (records || []).filter((r) => r && r.key === keyId).map((r) => r.build);
  let inUse = null, adopted = false;
  if (own.length) inUse = own[0];
  else if (legacy && legacy.owner === keyId) { inUse = legacy.build; adopted = true; }
  if (inUse !== null) return { inUse, adopted, open: config === null || config === undefined || config === inUse ? 'in_use' : 'in_use_update' };
  return { inUse: null, adopted, open: config !== null && config !== undefined ? 'first_install' : 'needs_connection' };
}

/** 50.2 item 4: the builds a prune keeps (sorted): every build a key's record names, the record before 50's, and `keep`. */
export function pruneKeeps(records, legacy, keep) {
  const kept = new Set((records || []).map((r) => r.build));
  if (legacy !== null && legacy !== undefined) kept.add(legacy);
  if (keep !== null && keep !== undefined) kept.add(keep);
  return [...kept].sort();
}

/** The KV name of the current-build record written before section 50 (one per folder, no key). */
export const CURRENT = 'files.current';
/** The KV name of one key's current-build record (50.2 item 3). */
export const currentName = (tag) => `${CURRENT}:${tag}`;

/** Every key's current-build record in a KV map (name -> value): [{ key, build, rec }], and the record before 50 or null. */
export function currentRecords(entries) {
  const records = [];
  let legacy = null;
  for (const [k, v] of entries) {
    if (!v || typeof v !== 'object' || typeof v.build !== 'string') continue;
    if (k === CURRENT) legacy = v;
    else if (k.startsWith(`${CURRENT}:`)) records.push({ key: k.slice(CURRENT.length + 1), build: v.build, rec: v });
  }
  return { records, legacy };
}
