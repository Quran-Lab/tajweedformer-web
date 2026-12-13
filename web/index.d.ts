// Type definitions for @quran-lab/tajweedformer 4.1.2 (web API 4): the whole public surface, and nothing else.
// The package is a thin wrapper that loads Quran Lab's hosted loader; the same names are on globalThis.QuranLab.
// Five concepts: Client, Model, Session, Heads, Backend. Call order: Client, model, listen, read.

/** The hosted loader's URL for API 4. */
export declare const LOADER_URL: string;
/** The API number of this package and of the loader it loads. */
export declare const API: 4;
/** Load the hosted loader (once): an explicit URL and its SRI hash when the site pins one. */
export declare function loadQuranLab(options?: { src?: string; integrity?: string }): Promise<unknown>;

/** Every failure the SDK raises. `code` is stable and the same in every TajweedFormer SDK. */
export declare class TajweedError extends Error {
  /** One of the catalogue's codes, for example "needs_connection" or "microphone_denied". */
  readonly code: TajweedErrorCode;
  /** One sentence a developer can act on. */
  readonly fix: string;
  /** https://sdk.quranlab.ai/docs/errors#<code> */
  readonly docs: string;
  /** 4.0.2: where the failure was and why, in short tokens an app can log, match on and send in a support request
   * (never a message, a URL or an identifier). A frozen object, or undefined for the codes that only say the app used the
   * API wrongly (invalid_argument, client_exists, session_open, session_closed, cancelled). The platform's own `cause`
   * keeps the underlying error. */
  readonly errorCause?: TajweedErrorCause;
}

/** 4.0.2: the cause on a TajweedError (`error.errorCause`). Every field is a token; the optional ones are there when known. */
export interface TajweedErrorCause {
  /** Where the failure was. */
  readonly stage: 'config' | 'register' | 'attest' | 'lease' | 'manifest' | 'download' | 'verify' | 'storage' | 'runtime'
    | 'model_open' | 'accelerator' | 'audio' | 'session' | 'sharing' | 'events';
  /** Why, for that stage: for example 'network' (no answer at all), 'http', 'rate_limited', 'refused', 'quota',
   * 'permission_denied', 'wasm_compile', 'memory'; 'other' when none fits. New reasons may be added. */
  readonly reason: string;
  /** The HTTP status of the answer that failed, when there was one. */
  readonly httpStatus?: number;
  /** The platform error's class, for example 'QuotaExceededError', 'NotAllowedError' or 'CompileError'. */
  readonly errorName?: string;
  /** The error's code, for example the server's error token ('model_limit', 'app_blocked'). */
  readonly errorCode?: string;
  /** On needs_connection only: 'model' when the model files are not on the device yet (connect to download), 'lease'
   * when the model is on the device and needs Quran Lab's answer to open (connect to continue). */
  readonly needs?: 'model' | 'lease';
}
type TajweedErrorCode =
  | 'invalid_argument' | 'invalid_key' | 'sdk_too_old' | 'server_rejected' | 'client_exists' | 'needs_connection' | 'network_not_permitted'
  | 'download_failed' | 'storage_full' | 'storage_failed' | 'model_missing' | 'model_invalid' | 'signature_invalid'
  | 'checksum_mismatch' | 'model_incompatible' | 'model_unavailable' | 'reference_missing' | 'session_open' | 'session_closed' | 'cancelled'
  | 'engine_failed' | 'microphone_denied' | 'microphone_unavailable' | 'interrupted' | 'sharing_unavailable' | 'runtime_unsupported';

/** The options of TajweedClient.create(). There is no analytics option in 4.0: the anonymous analytics are always on, and
 * an `analytics` key, whatever its value, is refused with invalid_argument. There is no audience option either: every
 * app shows the same sharing sheet, and an `audience` key, whatever its value, is refused with invalid_argument. */
export interface TajweedClientOptions {
  /** The developer key, qlk_v1_..., from sdk.quranlab.ai (a web key in browsers, a desktop key in Node). */
  key: string;
  /** The app's version (from 4.0.1 the config request carries it, cleaned: ASCII letters, digits, dots, plus and minus,
   * at most 32). */
  appVersion?: string;
  /** The app's build number, a string (4.0.1): the config request carries it, cleaned as appVersion; anything but a
   * string is invalid_argument. */
  appBuild?: string;
  /** Node only (a desktop key): the app id you gave that key at sdk.quranlab.ai. Required in Node. */
  appId?: string;
  /** In a browser: a name that separates this client's stored state (letters, digits, dot, dash, underscore; at most 40).
   * In Node: the storage folder (default: the OS cache folder, then quranlab/tajweedformer/<appId>). */
  storage?: string;
  /** 'off' (default): one thread. 'auto': the threads engine when this page is cross-origin isolated and the device has 4 or more cores. */
  threads?: 'auto' | 'off';
}

/** The app's link to Quran Lab. One per process (per page): a second one while the first is open is client_exists. */
export declare class TajweedClient {
  private constructor();
  static create(options: TajweedClientOptions): Promise<TajweedClient>;
  /** The Model for this app: downloads on first use, verifies, opens and warms the engine. `version` pins a model version. */
  model(version?: string | { version?: string }): Promise<TajweedModel>;
  /** Download and verify the model ahead of use: resumable, a no-op when done. It downloads on whatever network the device
   * has; there is no option to wait for Wi-Fi (4.0.2). Each model file is one request for the whole file; a cut download
   * goes on from its last byte with one more request (4.0.2). */
  prefetch(options?: { onProgress?: (p: { bytesDone: number; bytesTotal: number }) => void; version?: string }):
    Promise<{ bytesDone: number; bytesTotal: number; complete: boolean }>;
  /** What the SDK holds on this device, in bytes. */
  storage(): Promise<{ models: { version: string; build: string; bytes: number }[]; sharingQueueBytes: number }>;
  /** Remove the model files of this site (ciphertext only is ever stored). */
  removeModels(): Promise<void>;
  /** One structured report, safe to paste into an issue. */
  diagnose(): Promise<TajweedDiagnosis>;
  readonly sharing: TajweedSharing;
  readonly analytics: TajweedAnalytics;
  /** The answer to a pinned model version the server could not serve, or null. */
  readonly pin: { version: string; status: string } | null;
  /** The app left the foreground. Automatic in browsers; a call in Node. */
  background(): Promise<void>;
  /** The app returned to the foreground. Automatic in browsers; a call in Node. */
  foreground(): void;
  close(): Promise<void>;
}

export interface TajweedAnalytics {
  /** The app's own judge checked `rule` `checked` times and flagged `flagged` of them (anonymous daily totals). */
  reportChecks(rule: string, checked: number, flagged: number): void;
}

export interface TajweedDiagnosis {
  sdk: { version: string; latest: string | null };
  /** accepted: null while no answer from Quran Lab was seen (offline). */
  key: { accepted: boolean | null; reason: 'invalid_key' | 'sdk_too_old' | 'server_rejected' | null };
  config: 'fresh' | 'stale' | 'none';
  /** The open model (verified), or the one last used on this device; null when there is none. */
  model: { version: string; build: string; verified: boolean } | null;
  context: string | null;
  backend: TajweedBackend | null;
  microphone: 'granted' | 'denied' | 'notAsked' | 'none';
  storage: { models: { version: string; build: string; bytes: number }[]; sharingQueueBytes: number };
  /** The code of the last TajweedError, or null. */
  lastError: TajweedErrorCode | null;
  /** Waiting chunks dropped because the app did not read `chunks` (at most 256 wait), since the Client was made. */
  droppedChunks: number;
  /** The connection as far as the runtime can tell; 'unknown' in Node and where the browser has no Network Information API.
   * Reported only: no download or upload waits for, or is held by, the kind of network. */
  connection: 'unmetered' | 'metered' | 'none' | 'unknown';
  /** 4.0.1: the servers in use: the API and model servers asked first, the frame's server (the engine's in Node), and the
   * last request whose first server could not be reached, or null. */
  /** 4.0.5: the protected model's state, and the cause of the last attempt of this process that brought no answer for the
   * model (its steps: each server's answer that was not used, by its kind, never its name), or null. */
  protected?: {
    keyStore: 'webcrypto';
    lease: 'valid' | 'grace' | 'expired' | 'stopped' | 'none';
    leaseExpires: number | null;
    refreshAfter: number | null;
    graceUntil: number | null;
    core: string;
    lastFailure: {
      stage: string; reason: string; httpStatus: number | null; errorCode: string | null; hostRole: 'api' | 'models' | 'web_frame' | null; fallback: boolean | null;
      chain: { stage: string; hostRole?: 'api' | 'models' | 'web_frame'; host?: 'first' | 'standby'; httpStatus?: number; reason: string; errorName?: string; errorCode?: string }[];
    } | null;
  };
  endpoints?: {
    api: string;
    models: string;
    webFrame?: string;
    /** check (4.0.5): what was wrong with the first server's answer when it was not used (reason invalid_answer), else null. */
    lastFailover: { role: 'api' | 'models' | 'web_frame'; from: string; to: string | null; reason: string; status: number | null; at: number; check?: string | null } | null;
  };
}

/** Recitation sharing: every learner is asked, under the SDK's rules, and the choice is theirs: "Not now", and turning
 * sharing off or deleting what they shared at any time. */
export interface TajweedSharing {
  /** Sharing can be offered now: false in Node, on a platform where it is not offered yet, and while Quran Lab has paused
   * it for everyone (its global incident switch in the signed config). Never a decision about one app. */
  readonly isAvailable: boolean;
  /** The learner said yes. */
  readonly isOn: boolean;
  /** The settings switch. Off starts no upload request from the call on, aborts the one in flight (what the
   * browser or the system had already buffered of that segment may still go out) and deletes the unsent queue. */
  /** Off: the promise resolves when the uploads in flight are aborted and the unsent queue is gone. */
  setOn(on: boolean): Promise<void>;
  /** Ask at the app's own moment: only when an ask is due by the SDK's rules (the first not right after the
   * install and after a few completed takes, a re-ask card only much later; three at most; never again after a
   * yes), never before a completed take of this visit and never during a take. Resolves with the
   * learner's answer, or null when no ask is due (nothing is shown). */
  ask(): Promise<{ yes: boolean } | null>;
  /** Audio the app already captures outside takes: used for the lead-in and tail of shared recordings only. */
  feed(samples: Float32Array, sampleRate: number): void;
  /** The outbox: each recording's status. */
  items(): Promise<Array<{ id: string; status: string; [key: string]: unknown }>>;
  /** The learner's summary (the gratitude line), or null. */
  summary(): Promise<{ you: { sessions: number; minutes: number }; app: { contributors: number; minutes: number } | null; all: { contributors: number; minutes: number } } | null>;
  /** "Delete what I shared". */
  delete(): Promise<unknown>;
  /** The code for deletion when the device is lost; null before the first shared recording. */
  readonly recoveryCode: string | null;
  /** The app's own wording ({ deck key: text }); null goes back to the SDK's wording. */
  setWording(overrides: Record<string, string> | null): { version: string; textSha256: string | null; canonicalText: string | null };
}

/** What ran or will run the model. On the web always the CPU engine in WebAssembly. */
export interface TajweedBackend {
  kind: 'cpu' | 'accelerator';
  name: string;
  stage: 'cpu' | 'downloading' | 'compiling' | 'testing' | 'promoted' | 'demoted';
  reason: string | null;
}

/** The vocabulary of the model. */
export interface TajweedTokens {
  readonly count: number;
  readonly blank: number;
  readonly wordBar: number;
  name(id: number): string | null;
  id(name: string): number | null;
}

/** The model's calibration.json as signed: read-only data for the app's feedback engine (https://sdk.quranlab.ai/docs/engine). The SDK never applies it. */
export interface TajweedCalibration {
  readonly format: string | null;
  readonly sha256: string;
  /** The file's exact text. */
  readonly text: string;
  /** The file parsed, frozen. */
  readonly json: Readonly<Record<string, unknown>>;
  readonly contexts: readonly string[];
  readonly classes: readonly string[];
  readonly presets: readonly string[];
  context(name: string): Readonly<Record<string, unknown>> | null;
  /** The threshold of a site class at a preset in a context (nats on the fused LLR), or null. */
  threshold(context: string, cls: string, preset: string): number | null;
}

/** The expected units of each ayah: read-only data from the model's build, downloaded with the model. */
/**
 * The reference data of the model (SPEC 13.7; from 4.1.0 the whole table, contract section 43): units() as before, from
 * the table the model build ships; words(), crossAyah() and names() from the public reference pack, which fetch()
 * downloads once (about 1 MB) and removeModels() keeps. The records come from quran-g2p and quran-tajweed-phonetics; the
 * SDK never judges, aligns or compares a take with them: that is the app's own judge's work.
 */
export interface TajweedReference {
  /** True when what the reference reads is on the device: the pack the config names, stored. */
  readonly isDownloaded: boolean;
  /** Downloads the reference pack the config names, once per install; no request when it is stored. */
  fetch(): Promise<void>;
  /** The unit ids of an ayah in reading order (the word bar between words included), each unit's word, the word count. */
  units(surah: number, ayah: number): Promise<{ units: number[]; words: number[]; wordCount: number }>;
  /** The ayah's phonetic words, in order. reference_missing before fetch() (cause.errorCode pack_download). */
  words(surah: number, ayah: number): Promise<TajweedReferenceWord[]>;
  /** The forms read in wasl across the ayah's two boundaries. */
  crossAyah(surah: number, ayah: number): Promise<TajweedReferenceCrossAyah>;
  /** The wajh (khilaf reading) names the pack uses, in id order. */
  names(): Promise<string[]>;
}

/** One phonetic word of an ayah. */
export interface TajweedReferenceWord {
  /** The 0-based word, as units() numbers them. */
  index: number;
  /** The index in units() of the word's first unit. */
  offset: number;
  /** The word's units in the canonical reading: tokens.txt ids, no word bar. */
  units: number[];
  /** What the reference expects at each unit, one per unit. */
  flags: TajweedReferenceUnitFlags[];
  /** The word's madd entries, in unit order. */
  madd: TajweedReferenceMadd[];
  /** Every legal form of the word, in the table's order, cross-ayah forms last. */
  forms: TajweedReferenceForm[];
  /** A stop may follow this word (false between the letter names of a muqatta'at word). */
  stoppableAfter: boolean;
}

/** The token flags of a unit, decoded: each class is the index of the head of the same name. */
export interface TajweedReferenceUnitFlags {
  geminate: boolean;
  qalqalahSite: boolean;
  /** 0 none, 1 sughra, 2 kubra (attr_qalqalah). */
  qalqalah: number;
  /** 0 none, 1 plain, 2 mushaddadah, 3 ikhfa, 4 idgham with ghunna (attr_ghunna). */
  ghunna: number;
  /** 0 thin, 1 heavy, 2 low heavy (attr_tafkheem). */
  tafkheem: number;
}

export type TajweedMaddClass = 'fixed2' | 'muttasil' | 'free' | 'lazim' | 'consonant_length';
export type TajweedMaddKind = 'fixed' | 'free';

/** A madd entry of a word (43.5.1). */
export interface TajweedReferenceMadd {
  /** The index in the word's units. */
  unit: number;
  maddClass: TajweedMaddClass;
  kind: TajweedMaddKind;
  /** The counts the rules allow, ascending, each 0 to 7. */
  allowed: number[];
  /** The counts a judge accepts, ascending. */
  accepted: number[];
  /** The count of the canonical reading. */
  canonical: number;
  /** The unit is a long vowel on a madd letter: the madd ladder applies only to these. */
  maddLetter: boolean;
}

/** One legal form of a word (43.5.1). */
export interface TajweedReferenceForm {
  start: 'ibtida' | 'wasl';
  end: 'waqf' | 'wasl';
  /** 'plain' exactly when end is 'wasl'; at a stop 'sukun', 'rawm' or 'ishmam'. */
  mode: 'plain' | 'sukun' | 'rawm' | 'ishmam';
  /** The form is read in wasl across the ayah's boundary. */
  crossAyah: boolean;
  /** The khilaf reading the form belongs to, one of names(), or null. */
  wajh: string | null;
  /** The form's units, no word bar. */
  units: number[];
}

/** The forms read in wasl across an ayah's two boundaries (43.5.2). */
export interface TajweedReferenceCrossAyah {
  /** The first word's forms read on from the previous ayah (empty for a surah's first ayah). */
  previous: TajweedReferenceForm[];
  /** The last word's forms read on into the next ayah (empty for a surah's last ayah). */
  next: TajweedReferenceForm[];
}

/** A sample clip of the model (its self-test set). */
export interface TajweedClip {
  readonly name: string;
  readonly kind: string;
  readonly durationMs: number;
}

export interface TajweedSessionOptions {
  /** Default: the config's inference.context, then the manifest's default. */
  context?: string;
  /** For pushed audio only (default 16000); listen sets it from the microphone or the clip. */
  sampleRate?: number;
  /** Names of model.heads, or 'all' (every head of the model). Default: log_probs, inter1_log_probs, timing_log_probs, gem, attr_qalqalah, conf. A name the model does not have is invalid_argument. */
  heads?: string[] | 'all';
  backend?: 'auto' | 'cpu';
  /** Rank this many tokens in every decoded frame (default 0). */
  topK?: number;
  /** When set, the take finishes after that much silence following speech. */
  endOnSilenceMs?: number;
  /** listen({ from }) only: 'realTime' (default) or 'fast'. */
  pace?: 'realTime' | 'fast';
  onChunk?: (chunk: TajweedChunk) => void;
  onEvent?: (event: TajweedEvent) => void;
}

/** One head of the model: the twelve every model has, then any the build adds (its signed manifest declares them). */
export interface TajweedModelHead {
  readonly name: string;
  readonly kind: 'ctc' | 'attribute';
  /** 40 or 20. */
  readonly frameMs: number;
  /** Values per frame: the token count for a ctc head. */
  readonly classes: number;
  /** An attribute head's class names, in value order; null for a ctc head (the names are tokens) and for one the build leaves unnamed. */
  readonly classNames: readonly string[] | null;
}

/** One verified model build on this device, from `client.model()`. Holds the engine (in a Worker in browsers). */
export declare class TajweedModel {
  private constructor();
  readonly id: string;
  readonly version: string;
  /** The build id, for diagnostics only. */
  readonly build: string;
  readonly contexts: readonly string[];
  readonly defaultContext: string;
  chunkMs(context?: string): number;
  readonly tokens: TajweedTokens;
  /** The heads a Session can compute, in the model's order: the twelve, then the build's own. */
  readonly heads: readonly TajweedModelHead[];
  /** The model's signed calibration; null only for a build that has none. */
  readonly calibration: TajweedCalibration | null;
  /** The reference data: the expected units of each ayah, and from 4.1.0 its words, forms and madd entries from the reference pack; null only when the config names no pack for the model and the build has no table of its own. */
  readonly reference: TajweedReference | null;
  /** The model's sample clips (its self-test set), for listen({ from }). */
  readonly sampleClips: readonly TajweedClip[];
  readonly backend: TajweedBackend;
  /** A Session fed by the microphone (asks for the permission), or by a clip or samples with `from`. */
  listen(options?: TajweedSessionOptions & { from?: TajweedClip | Float32Array }): Promise<TajweedSession>;
  /** A Session the app pushes audio into. */
  session(options?: TajweedSessionOptions): TajweedSession;
  close(): Promise<void>;
}

/** One take: audio in, chunks and events out, the take's Heads at the end. */
export declare class TajweedSession {
  private constructor();
  /** Mono float samples at the Session's sampleRate (only on a Session made with model.session()). */
  push(samples: Float32Array): void;
  readonly chunks: AsyncIterable<TajweedChunk>;
  readonly events: AsyncIterable<TajweedEvent>;
  /** End the take; the take's Heads. On a listen Session it also stops the microphone. */
  finish(): Promise<TajweedHeads>;
  /** End the take and keep nothing. */
  cancel(): Promise<void>;
  readonly backend: TajweedBackend;
  /**
   * Where the learner recited in this take, and optionally how the app judged it (anonymous daily totals; a take is
   * never counted twice). Reported during the take, or within 30 seconds after it ends and before the next take
   * starts, the range is the take's and the SDK runs no search of its own; without a report the SDK measures the
   * take itself. One report per take: a second replaces the first.
   */
  reportRecited(surah: number, ayahFrom: number, ayahTo: number, options?: { outcome?: RecitedOutcome; perAyah?: Record<number, RecitedOutcome> }): void;
}

/** The app's own judgement of an ayah: correct, or incorrect with how many mistakes and which rule ids. */
export type RecitedOutcome = { correct: true } | { correct: false; mistakes?: number; rules?: string[] };

export interface TajweedChunk {
  index: number;
  startMs: number;
  endMs: number;
  firstFrame: number;
  backend: TajweedBackend;
  /** The chunk holds speech frames. */
  speech: boolean;
  /** The Heads of this chunk only. */
  heads: TajweedHeads;
  /** The decoded layer of the take so far. */
  readonly decoded: TajweedDecoded;
}

export type TajweedEvent =
  | { type: 'speechStarted'; atMs: number }
  | { type: 'speechEnded'; atMs: number; silenceMs: number }
  | { type: 'interrupted'; cause: 'interruption' | 'routeChange' }
  | { type: 'resumed' }
  | { type: 'backendChanged'; backend: TajweedBackend; fromChunk: number }
  | { type: 'ended'; reason: 'silence' | 'background' | 'hidden' | 'interrupted' | 'sourceEnd' | 'limit' | 'error'; error?: TajweedError };

export interface TajweedDecoded {
  text: string;
  tokens: TajweedToken[];
  words: TajweedWord[];
  frames: TajweedFrame[];
  /** The count of leading tokens that will not change in this take. */
  settled: number;
  /** True on the last decoded layer of the take. */
  isFinal: boolean;
}

export interface TajweedToken {
  id: number;
  name: string;
  firstMs: number;
  peakMs: number;
  lastMs: number;
  /** 0 to 1 from the conf head; null when the take did not compute it. */
  confidence: number | null;
}

export interface TajweedWord {
  index: number;
  text: string;
  tokens: TajweedToken[];
  firstMs: number;
  lastMs: number;
  confidence: number | null;
}

export interface TajweedFrame {
  top1: number;
  top1LogProb: number;
  runnerUp: number;
  runnerUpLogProb: number;
  margin: number;
  /** With the topK option: the best tokens of the frame, ranked. */
  topK?: Array<{ id: number; name: string; logProb: number; margin: number }>;
}

export interface TajweedHead {
  name: string;
  kind: 'ctc' | 'attribute';
  /** 40 or 20. */
  frameMs: number;
  frames: number;
  classes: number;
  /** [frames x classes], row major: log-probs for a ctc head, probabilities (or one logit) for an attribute head. */
  values: Float32Array;
}

/** Raw model output for a span of audio (a chunk or a whole take). */
export declare class TajweedHeads {
  private constructor();
  readonly names: string[];
  get(name: string): TajweedHead | null;
  /** Greedy tokens of a CTC head (collapsed, blank removed). */
  greedy(name?: string): Array<{ id: number; firstMs: number; peakMs: number; lastMs: number }>;
  /** The decoded layer of exactly these Heads. */
  decoded(): TajweedDecoded;
}

/** The SDK's optional microphone, for apps that want samples only (browsers). */
export declare class Microphone {
  private constructor();
  /** Ask for the microphone and open it: microphone_denied when refused, microphone_unavailable when there is none. */
  static open(): Promise<Microphone>;
  /** The rate of the samples: the device's. */
  readonly sampleRate: number;
  /** Mono float samples, block by block, until close(). */
  samples(): AsyncIterable<Float32Array>;
  close(): void;
}
