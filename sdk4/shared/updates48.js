// The hosted web app's updates: the codes of the fallback report (48.5) and
// the families its `detail` names. Shared by the loader (which makes the app codes) and the frame (which sends them).

export const APP_ID_RE = /^[0-9a-f]{12}$/;
export const APP_CAUSES = Object.freeze(['hello', 'init', 'open', 'cache']);
export const ENGINE_CAUSES = Object.freeze(['index', 'signature', 'sha256', 'fetch', 'compile', 'cache']);
const APP_CODE_RE = /^app:([0-9a-f]{12}|unknown):(hello|init|open|cache):([0-9a-f]{12})$/;
const ENGINE_CODE_RE = /^engine:(\d{8}\.[0-9a-f]{12}):(index|signature|sha256|fetch|compile|cache):(\d{8}\.[0-9a-f]{12})$/;
export const BROWSERS = Object.freeze(['chrome', 'edge', 'firefox', 'safari', 'samsung', 'opera', 'other']);
export const SYSTEMS = Object.freeze(['android', 'ios', 'windows', 'macos', 'linux', 'chromeos', 'other']);
const VERSION_RE = /^\d{1,3}\.\d{1,3}\.\d{1,3}$/;

/** 48.5 item 1: { family, failed, cause, to } for a valid web code of update_failed, else null. */
export function parseCode(code) {
  if (typeof code !== 'string' || code.length > 64) return null;
  for (const [family, rx] of [['app', APP_CODE_RE], ['engine', ENGINE_CODE_RE]]) {
    const m = rx.exec(code);
    if (m) return m[1] === m[3] ? null : { family, failed: m[1], cause: m[2], to: m[3] };
  }
  return null;
}

/** The app code: the failed app (or null for one the loader could not name), the cause, the app fallen back to. */
export function appCode(failed, cause, to) {
  const c = `app:${failed && APP_ID_RE.test(failed) ? failed : 'unknown'}:${cause}:${to}`;
  return parseCode(c) ? c : null;
}

/** The engine code, or null when it is not one (an id or a cause outside 48.5). */
export function engineCode(failed, cause, to) {
  const c = `engine:${failed}:${cause}:${to}`;
  return parseCode(c) ? c : null;
}

/** The browser's family (48.5 item 2), from User-Agent Client Hints where offered, else the user agent string. */
export function browserFamily(nav = globalThis.navigator) {
  const brands = nav && nav.userAgentData && Array.isArray(nav.userAgentData.brands) ? nav.userAgentData.brands.map((b) => String(b && b.brand)) : [];
  if (brands.some((b) => /Microsoft Edge/i.test(b))) return 'edge';
  if (brands.some((b) => /Opera|OPR/i.test(b))) return 'opera';
  if (brands.some((b) => /Samsung/i.test(b))) return 'samsung';
  if (brands.some((b) => /Google Chrome|Chromium/i.test(b))) return 'chrome';
  const ua = String((nav && nav.userAgent) || '');
  if (/Edg(e|A|iOS)?\//.test(ua)) return 'edge';
  if (/OPR\/|Opera/.test(ua)) return 'opera';
  if (/SamsungBrowser\//.test(ua)) return 'samsung';
  if (/Firefox\/|FxiOS\//.test(ua)) return 'firefox';
  if (/Chrome\/|CriOS\/|Chromium\//.test(ua)) return 'chrome';
  if (/Safari\//.test(ua) && /Version\/|Mobile\//.test(ua)) return 'safari';
  return 'other';
}

/** The operating system's family (48.5 item 2). */
export function osFamily(nav = globalThis.navigator) {
  const p = nav && nav.userAgentData && typeof nav.userAgentData.platform === 'string' ? nav.userAgentData.platform.toLowerCase() : '';
  if (p) {
    if (p === 'android') return 'android';
    if (p === 'windows') return 'windows';
    if (p === 'macos') return 'macos';
    if (p === 'chrome os' || p === 'chromeos') return 'chromeos';
    if (p === 'linux') return 'linux';
    if (p === 'ios') return 'ios';
  }
  const ua = String((nav && nav.userAgent) || '');
  if (/Android/.test(ua)) return 'android';
  if (/iPhone|iPad|iPod/.test(ua)) return 'ios';
  // an iPad that asks for the desktop site names a Mac; it has touch
  if (/Macintosh/.test(ua)) return nav && nav.maxTouchPoints > 1 ? 'ios' : 'macos';
  if (/CrOS/.test(ua)) return 'chromeos';
  if (/Windows/.test(ua)) return 'windows';
  if (/Linux/.test(ua)) return 'linux';
  return 'other';
}

/** The report's `detail` (48.5 item 2): the families and the loader's version (another value: 0.0.0). */
export function reportDetail(loader, nav = globalThis.navigator) {
  return { browser: browserFamily(nav), os: osFamily(nav), loader: typeof loader === 'string' && VERSION_RE.test(loader) ? loader : '0.0.0' };
}
