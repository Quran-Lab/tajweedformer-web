# Changelog

## 4.1.2

Each key opens only its own builds, and a Session can ask for any head the model has. No change is needed in an app.
The npm package moves from 4.1.0 to 4.1.2, with what the hosted SDK 4.1.1 brought (below).

- **Each key opens only its own builds.** When one site (or one desktop app's storage folder) is used with two keys,
  such as a development key on the beta channel and a production key on stable, each key now keeps its own signed
  config and its own model in use. Before, the model in use was one per folder, and the production key could open
  the build that only the development key's config named. Model files stay shared per build, and a clean-up never
  removes another key's model in use. A device updated from 4.1.1 keeps its model in use with no download: the first
  key that starts takes it over as its own.
- **Heads come from the model.** `model.heads` lists the heads a Session can compute: the twelve every model has,
  then any the build adds (its signed manifest declares them, and the engine gives them to the frame). A Session's
  `heads` option takes any of them by name, `'all'` is every head of the model, and the Heads of a chunk or a take
  hold them as they hold the twelve (`get(name)`, `greedy(name)` for a ctc head). With today's engine the model has
  exactly the twelve, as before.
- A head name the open model does not have is refused when the Session starts, with `invalid_argument` and the words
  `unknown head "<name>"; this model's heads are ...`.

## 4.1.1 (the hosted SDK only)

Released as the hosted SDK on 2026-12-11, with no npm release; the npm package has it from 4.1.2. No change is needed
in an app.

- **A page that started online once now starts offline.** The frame keeps its own page and files in the browser (a
  service worker on Quran Lab's origin, kept for each site apart), so with no network the frame opens from the
  device, and the lease and the model it already kept open as before. Before this, every start with no network failed
  with `needs_connection`, although the model and the lease were on the device. Online, the frame still loads fresh
  from Quran Lab, and a key that Quran Lab refuses removes what was kept for it.
- **An update that does not start is never used.** The browser remembers the release of the frame that last opened a
  model, and when a new release does not start, the loader goes back to that release (online or offline) and stays on
  it until Quran Lab ships another. The engine does the same.
- Every such fallback is reported once a day per browser (`update_failed`, with the browser's and system's family and
  the loader's version; nothing of the learner).

## 4.1.0

A new build of the model never stops an app, and the whole reference data. No change is needed in an app; the
reference data's new calls are additions.

- **A new build of the model never stops an app.** Each build's files are kept apart on the device, the model on the
  device opens at once while a new build downloads beside it, and the new build is installed between takes and used
  from a later `client.model()` once it has opened in a trial. That call makes no network request for it. A build that
  fails its trial is not used, and the model on the device stays, until Quran Lab names another; anything else (no
  network, a full store, little memory, a take) only puts the update off. The model on the device keeps working
  offline throughout. (On 2026-12-04 a new build of the same version made every web app fail with "The model folder
  is damaged"; the hosted SDK has repaired that case since then.)
- **A model a 4.0 SDK installed keeps working after the update,** with no new download.
- **The whole reference data.** `model.reference` gives `words(surah, ayah)` (each word's units, what is expected at
  each unit, its madd entries and every legal form of the word at waqf and in wasl), `crossAyah(surah, ayah)` and
  `names()`, read from a public reference pack that `model.reference.fetch()` downloads once (about 1 MB) and
  `removeModels()` keeps. `units()` does not change. The types are `TajweedReferenceWord`, `TajweedReferenceUnitFlags`,
  `TajweedReferenceMadd`, `TajweedReferenceForm` and `TajweedReferenceCrossAyah`.
- **Ready for the protected engine 4.1.0-c4.** The SDK hands the engine Quran Lab's signed time with every model lease
  when the engine takes it, so with 4.1.0-c4 a device whose clock runs ahead no longer has a fresh lease refused. The
  hosted SDK and the Node package go on with 4.0's engine for now; the move to 4.1.0-c4 comes later from Quran Lab's
  side, with no change in an app.
- **`prefetch()` while a take runs never fails because a file is in use:** the file waits on the device and is
  installed at the model's next open.
- **One ayah search per take.** With `session.reportRecited()`, a range reported during the take, or within 30
  seconds after it ends and before the next take, is the take's range, and the SDK runs no search of its own for it.
- **How often each ayah was recited.** The anonymous daily totals now say how many times each ayah was recited, per app
  and day, for the takes the SDK measured itself (never from `reportRecited`). No audio, and no user or device
  identifier, is sent.
- **An answer that cannot be used goes to the next server.** When a Quran Lab server's answer cannot be used (a page
  that a hotel or airport network shows in its place, or an answer for the model that the protected engine refuses),
  the SDK asks the next Quran Lab server at once, for the token and the challenge too. If no server's answer can be
  used, the app gets `download_failed`, never `needs_connection`, and `error.errorCause.errorCode` names what was
  wrong with the answer.
- **Error reports carry the steps that led to a failure:** each server's answer that was not used, by the kind of
  server (a main or a backup server, never its name), so a failure every server shared can be told from one server's.
- **`diagnose()` gains `protected`:** the protected model's state, and `lastFailure`, the cause of the last attempt of
  this page or process that brought no answer for the model, with its steps. `endpoints.lastFailover` gains `check`.
- **When the browser says the network is back,** the SDK asks Quran Lab at once for an answer it is due to ask for.
- **Slow networks get their model.** On a slow network a Quran Lab server is no longer given up while it is still
  answering. Before, each server had a short time to start its answer and was then dropped for the next, so on
  networks where connecting takes longer every server was dropped in turn and the request failed although the network
  worked. Now the next server is asked beside the slow one and the first answer is used. For a request that must not
  be sent twice (registering, the token, the lease, analytics, reports, sharing), the next server is first checked
  with a small request that carries no data of the app, and the request moves there only once that server has
  answered. Model downloads keep their second request and ask the next servers in turn while none has answered, and
  none is dropped for being slow. A request with no answer at all from any server now gives up after 30 to 40
  seconds. Its error report names `connect_timeout`, and the app gets the same error code as before
  (`needs_connection` when nothing is on the device yet). A model file that gets no new byte for 60 seconds, across
  all its tries, ends with `download_failed`, so a network that connects but never answers fails in about a minute; a
  slow download that keeps bringing bytes goes on.

## 4.0.3

- **Fixed: `model.calibration` was `null` and `model.sampleClips` was empty,** in Node and in browsers, while
  `model.reference` worked. They now hold the model's signed calibration data and its sample clips, which a feedback
  engine reads (https://sdk.quranlab.ai/docs/engine). In browsers the hosted SDK has had this fix since 2026-11-24,
  with no update needed; in Node it comes with this release.
- **Fixed: in some browsers the model did not open, with `engine_failed`.** Where the browser's file storage is
  missing or refuses to work, including Safari on iOS, the model now opens from memory for that visit and is
  downloaded again on the next one. A storage failure that remains answers `storage_failed` or `storage_full`, and
  `errorCause.errorCode` names the step that failed. The hosted SDK has had this since 2026-11-24.
- **`NAMES.md`** no longer says that `model.reference` is null in 4.0.0: it gives the expected units of each ayah
  wherever the model's build has them.
- **Licence:** the SDK and the model are now under the Quran-Lab No-Profit License 1.3 (NPL-1.3), which replaces
  NPL-1.2. NPL-1.3 forbids using the model or its outputs to train other models without Quran Lab's written
  permission, and TajweedFormer V4 and later models are used only through the SDK. The licence's Changes paragraph
  lists the rest.

## 4.0.2

- **Nothing waits for Wi-Fi.** Downloads and uploads use any network. The `unmeteredOnly` option of `prefetch()` is
  gone, with no replacement; a page that still passes it gets the download. `diagnose().connection` only reports.
- **New `error.errorCause`:** where a failure was and why, in short tokens (`stage`, `reason`, `httpStatus`,
  `errorName`, `errorCode`; on `needs_connection`, `needs`: `model` when the model files are not on the device yet,
  `lease` when the model is on the device and needs Quran Lab's answer to open).
- **Each `storage` name keeps its own queue of shared recordings** (`quranlab-sharing.<name>`), so one name's uploads
  or "off" never delete another name's recordings. Recordings a named client queued before 4.0.2 are kept and move to
  its queue at its next page load.
- **A shared recording whose write fails** (a full disk) keeps its finished segments and uploads them, as after a
  closed page.
- **When Quran Lab's servers are busy,** the SDK waits longer before asking again, never sooner than a server asks
  (`Retry-After`), and a new page load or process goes on waiting where the last one stopped; analytics, error reports
  and shared recordings step back further and are kept, never dropped.
- **Each model file is one request,** the whole file. A download that is cut goes on from its last byte with one more
  request (in Node, only if the file has not changed). What a 4.0.1 page or process left half downloaded is completed,
  not downloaded again. On a first install, the model files that came while the SDK waited for Quran Lab's answer stay
  on the device when that answer does not come (the servers busy or out of reach), still encrypted, so the next try
  does not download them again; a refusal still removes them.
- **The daily telemetry** also counts, per Quran Lab download server, how model downloads went (files, bytes,
  requests, failures, time to the first answer and speed, in coarse ranges; nothing of the learner or the device), and
  sends these counts with the rest of the day's telemetry.
- **Fixed:** a take on another context with no connection failed with `engine_failed` or `invalid_argument`; it is
  `needs_connection` now. `prefetch()` reports every byte it downloaded.
- **Fixed:** closing the client, or the page, just as Quran Lab's answer for the model arrived could lose that answer,
  so the next start had to ask again, and offline the model could not open. The answer is kept now, and one that the
  close no longer waits for never counts as a failure.
- **Fixed:** with the site open in two tabs, the tab holding the older answer for the model could save it over the
  newer one the other tab had just received, so a later start offline could not open the model. The newer answer is
  kept.
- **Fixed:** an answer for the model that was on its way when Quran Lab stopped the key (by another of its answers)
  was still taken and kept; it is now refused, and the model stays stopped.

## 4.0.1

**Hosted fix** (app `64e00d3777a0`, served by the hosted loader; the npm package needs no update):

- **Fixed: a shared recording could lose its end when the site was open in another tab.** That tab, or a client
  closed earlier in the same page, could take a recording that was still being made for one a closed page had left,
  and send only the part recorded so far. A recording being made now holds a browser lock that every page of the site
  sees, so the take goes up whole; a recording a closed page left is still sent. A browser without Web Locks works as
  before.

**In 4.0.1:**

- **Backup servers.** The SDK uses backup servers for Quran Lab's API, the model files and the frame if the main ones
  can't be reached. A site with a Content-Security-Policy adds the hosts the README lists. Everything is signed and
  checked as before, whatever server it came from.
- **`diagnose()` gains `endpoints`**, the servers in use, and error reports say which kind of server a failed request
  went to.
- **`model.reference.units()` works in every browser** (the hosted frame of 4.0.0 has had this fix since 2026-11-20),
  and its later calls are faster.
- **A faster first open:** the model starts downloading while its permission is asked, and its files come two at a time.
- **New option `appBuild`:** with `appVersion`, it lets Quran Lab give an app's older releases the model they were
  built for.
- **A model that fails to open says why:** busy, no memory, the engine, or an argument.
- **Node:** when Quran Lab refuses the key, `model()` says so at once (`invalid_key`), without downloading the engine;
  `close()` no longer waits for slow servers, and what it could not send goes at the next run.
- **Fixed:** a page could lose its kept permission to open the model and ask Quran Lab again; shared recordings that
  could not be uploaded are now tried again at the next page load; a resumed download could lose the bytes it already
  had.

## 4.0.0

The model is protected. A loader hosted by Quran Lab opens Quran Lab's frame on your page, and the engine, the model
and its lease live there; your page's scripts never see the model's files. The calls of a take stay as they were.
Moving from 3.x: [docs/migrating-to-4.md](docs/migrating-to-4.md).

- **Install: one script tag**, `https://web.quranlab.ai/4/loader.js`, or the npm package, which now wraps the same
  loader. If your site sends a Content-Security-Policy, add the README's lines.
- **Two hosts.** When `web.quranlab.ai` gives no answer within 4 seconds, the loader opens the same frame from
  `web2.quranlab.ai`.
- **Works offline after the first visit.** The model opens under a lease for this browser and your site, kept across
  page loads: after the first visit a page opens the model with no connection.
- **An invisible check.** The first lease passes Cloudflare Turnstile inside the frame, and a learner never sees a box.
  A check that fails or cannot run still gives a lease.
- **Node, for desktop apps.** The package's Node entry runs the same API with a desktop key and its app id, with its
  lease kept in its storage folder.
- **Removed: the `analytics` option.** The anonymous analytics (daily counts and durations, never audio, text, names
  or device identifiers) are always on. Passing `analytics`, whatever its value, is refused with `invalid_argument`:
  delete it.
- **Removed: the `audience` option.** Every app shows the same sharing sheet, with no guardian variant;
  `TajweedClient.create()` with an `audience` key, whatever its value, fails with `invalid_argument`. Delete the
  option. Complying with children's privacy law is the app's and the app store's. A learner who said yes before keeps
  that yes and is never asked again.
- **Error reports.** Every error your page gets (except misuse of the API) and every failure the SDK goes on from
  reaches Quran Lab as a small anonymous report. You see them on your app's Problems page at sdk.quranlab.ai.
- **More exact error codes.** `needs_connection` only when Quran Lab gave no answer; an answer from a server that
  failed is `download_failed`, with what answered in the message.
- **Recited ayahs.** The SDK counts the ayahs of each take itself; `reportRecited` is the fallback, and its new
  `outcome` and `perAyah` carry your app's own judgement.
- **Sharing.** Asked later and less often (never right after the install, at most three times), and a recording stays
  open up to 60 seconds between takes. There is still no developer switch.
- **Every learner is asked** and the choice is theirs: Not now, stop, or delete at any time. No app is exempt.
- **Model versions.** From V4.1 on, new model versions are published only encrypted, for SDK 4.0. SDK 3.x stops
  receiving the V4 model on 15 January 2027, 00:00 UTC.

## 3.1.7

Every failure a learner can hit is now reported to Quran Lab, so a model that does not load can be explained from
data instead of a screenshot. No call changed.

- **New: error reports.** Every `TajweedError` your app is given (except the ones that only say a call was used
  wrongly: `invalid_argument`, `client_exists`, `session_open`, `session_closed`, `cancelled`), a take that
  failed or lost its microphone, and the failures the SDK goes on without (a browser that blocks storage, model
  files the browser evicted, the engine that could not start in a Worker, a config, register or token call that
  failed with an answer, a telemetry report refused or kept a week, a recording that will not be uploaded)
  become one small report: the stage of the cause and a reason, the HTTP status, the error's class (never its
  message), the code your app was given, whether it was the install's first launch, how many times it happened
  that day, and what the browser can do: its family and major version, the OS family, mobile or not,
  `crossOriginIsolated`, WebAssembly SIMD and threads, `SharedArrayBuffer`, WebCrypto and Ed25519,
  `AudioWorklet`, whether the engine runs in a Worker, the Cache API and IndexedDB, online, the device memory
  bucket and a bucket of free storage. No message, URL, path, user agent string, text, audio or identifier. One
  report per day per kind of failure, at most 16 kinds a day and 32 waiting; sent at the launch, at each
  telemetry send point and 30 seconds after a new one, and kept until the network works. Quran Lab can switch
  them off in the signed config. They appear on your app's Problems page at sdk.quranlab.ai.
- **Fixed: an answer that could not be used was `needs_connection`.** A config that did not verify or had
  expired, with no stored one to stand in, raised `needs_connection`; it is now `download_failed`, and a server
  error (5xx, 429) says so in the message. `needs_connection` now means only that no request got an answer and
  the model is not on the device.
- **Fixed: the engine running out of memory was `invalid_argument`.** Where the engine runs on the page (no
  module Worker), a WebAssembly memory failure was a `RangeError` and reached the app as `invalid_argument`. It
  is now `engine_failed` with "not enough memory" in the message; a failed take likewise.
- **Fixed: a failed model download was never counted.** The day's telemetry now counts it with its reason
  (network, http, hash mismatch, signature, storage, other), as the other SDKs do.
- **Changed: the engine starts when the model is opened, not at its first call**, so a runtime that cannot run it
  is reported as such. A Worker's error keeps its class (a `CompileError`, a `RangeError`) on its way to the page.

## 3.1.6

Two causes of a model that never loads, seen on live pages: a browser without Ed25519 in WebCrypto, and a
device clock that is days off. No call changed.

- **Fixed: a browser without Ed25519 in WebCrypto could never load the model.** Chrome before 137, Safari
  before 17 and some embedded browsers answer `NotSupportedError` (DOMException code 9) to Ed25519, so the
  signed config never verified (issue `config:9`) and the learner saw `needs_connection`. Every Ed25519
  signature the SDK checks (the signed config and the model manifest) now uses WebCrypto's Ed25519 where the
  browser has it and, where it does not, the vendored @noble/ed25519 2.3.0 (MIT, verify only, RFC 8032 strict:
  ZIP 215 off; `web/third_party/noble-ed25519`, the file of the npm package unchanged). Which one is decided
  once per page, by verifying a known signature (RFC 8032 section 7.1, test 1). Ed25519 in WebCrypto is no
  longer part of the minimum runtime.
- **Fixed: a runtime that cannot check a signature at all says so.** A page without WebCrypto (not a secure
  context) raised `needs_connection`; it is now `runtime_unsupported` with the minimum runtime in the fix, and
  no `signature_invalid` issue is reported for it.
- **Fixed: a device clock that is days off refused every config (`config:config_expired`).** The config lives
  for a set time and was judged by the device clock alone. The SDK now reads the server's time from the config
  answer's `Date` header. When it differs from the device clock by more than five minutes, `expires_at` is
  judged by the later of the two, and by the server's time alone when the device clock is ahead of it by more
  than the config's validity. A config the server's clock calls expired is never accepted, whatever the device
  clock says; the config's own `issued_at` is never taken as the time, so an old answer replayed later is still
  refused. The difference is kept with the stored config, so the next start judges the stored config, and
  whether it is near its expiry, by the same clock. Without a readable `Date` the device clock decides, as
  before. In a browser the API must list `date` in `Access-Control-Expose-Headers` for the SDK to read it
  (`Date` is not a CORS-safelisted response header); Node reads it always.

## 3.1.3

The key that binds a downloaded model to the device (3.1.0) no longer keeps a browser or a container from the
model. No call changed.

- **Fixed: a browser that blocks the site's storage could not run the model at all.** With cookies and site
  data blocked, for the site or for every site, a browser still has IndexedDB and the Cache API, and both
  refuse. `client.model()` and `client.prefetch()` failed there with `storage_failed`. Such a browser now
  counts as one that has no storage: the model is downloaded, verified and run from memory for the page load,
  and downloaded again at the next visit. "Blocked" is what browsers were seen to answer and nothing more: a
  `SecurityError` from `indexedDB.open` (Firefox 150), or an `UnknownError` from it while the Cache API
  refuses with `SecurityError` (Chrome 157 and Edge 157, which give `UnknownError` for a real failure too, so
  the name alone decides nothing). Every other failure, and any failure of a store that had opened, is still
  `storage_failed`, and nothing is deleted or downloaded on it. Private windows, and third-party frames in
  Chrome and Edge, are not affected: their storage works and they keep the model as before.
- **Fixed: Node in a container downloaded the model at every start.** Where no machine id can be read (no
  `/etc/machine-id`) the key was made from the host name, which is new for every container. It is now a random
  key file in the SDK's folder (`models/device/key`, mode 0600), made at the first download, and the host name
  is no part of any key. A folder kept on a volume opens in every container that mounts it, and a copy of the
  folder carries its key. An install on such a machine that updates from 3.1.0, 3.1.1 or 3.1.2 downloads the
  model once more.
- **Fixed: on Windows and macOS a slow start could cost a download.** The machine id is read there by a
  command of the system (`reg`, `ioreg`) with a limit of 5 seconds; when the read failed, the key changed and
  the model was downloaded again. The SDK now keeps the answer in its folder: a read that works is used and
  kept, and the kept answer is used when a read fails. A folder carried to another machine has another
  machine's answer in it: the model is downloaded once there, and nothing is reported. An install on a machine
  whose id can be read keeps its model through this update.
- Fixed: Node under a user that the system cannot name (a container whose uid has no entry in the user list)
  could not make the key at all, and every model call failed with `storage_failed`. The process's uid is used
  there.
- **Fixed: no request of the SDK follows a redirect.** Model requests have refused a redirect since 3.1.0.
  Every other request (the token request, register, config, telemetry, issue reports, the origin check, the
  sharing calls, the upload of a recording's segments, delete what I shared) was left at the default of
  `fetch`, which follows one. Had Quran Lab's API answered such a request with a redirect to another host, an
  earlier version would have asked that host. On Node, where the key is a secret of the developer's server,
  the key's header of the token request would have gone with it (the token would not: Node leaves
  `authorization` out on the way to another host), and on a 307 or 308 the request's body too. In a browser a
  web key is public by design (it is in the page's source and bound to the page's origins), so there it is
  mostly the bodies that count: a telemetry report, the start of a shared recording, a recording's segment.
  Quran Lab's servers never answered a redirect, so nothing was sent anywhere. From 3.1.3 every request is
  made with `redirect: 'error'`: a redirect answered is a failed request of its kind, handled as a request
  that got no answer and tried again by that call's own rules, and the host it names is never asked.
- **Fixed: a wrong answer to a model download could throw away a download in progress.** A download asks for
  a file in ranges and keeps each range it has, so that it can go on after an interruption. An answer with
  status 200 was taken as the whole file whatever its length: one that was not the file (a shorter or a longer
  body, an error page) deleted the ranges already kept before the download failed. And a 206 whose
  `Content-Range` named another total size was accepted. So a released build could lose what it had stored
  of a file; it never opened wrong bytes, because every file is checked against the manifest's size and
  SHA-256 at the end; and it never asked again in a loop, because a download asks once for each range and then
  fails. Now a 200 is the file only at the manifest's size (a body that runs
  past it is cut off); a 206 must name the range that was asked for and the manifest's size, where the page can
  read that header (Quran Lab's CDN shows it; where a host does not, the range's exact length and the file's
  SHA-256 decide); any other answer is a failed download; and a failed download keeps its ranges. Ranges are
  deleted in one case only: all of them are there and the file made of them fails its check.
- Tests, and where each ran.
  - In a real browser (headless Chrome 157, Edge 157 and Firefox 150, each with its own setting that blocks
    cookies and site data; on a developer's machine, the public runner has no browser): with storage blocked
    the Client gets the model and runs a take, the next page load downloads the model again, and nothing
    throws; with storage working the model is kept across page loads, and a key store that opens and then
    fails on a read is `storage_failed` with nothing deleted. The server, the model and the engine are
    stand-ins in that test. `STORAGE=blocked npm run test:browser` runs the quick start with the real engine
    and a real model in Chrome with storage blocked: two page loads, the model downloaded at each.
  - In Node with a stand-in for the machine (the readers of the machine id, the host name and the user are
    injected; the SDK's folder is a real folder): the key file; two containers with different host names on
    one volume, one download in all; a read that fails at one start and works at the next, and the other way
    round; a folder carried to another machine; a kept answer copied without its folder, which is not used; a
    key file that cannot be read, which is `storage_failed` with nothing deleted.
  - In Node with stand-ins for IndexedDB and the Cache API: each answer named above, and the failures that
    are not "blocked".
  - In Node with two real servers on the loopback and Node's own fetch: a redirect (301, 302, 303, 307 and
    308) answered to the token request, to a call that carries the token, to the origin check, to a sharing
    start, to a segment upload, to the delete calls and to a model request is not followed, and the second
    server is never asked. In headless Chrome 157, for the token request (`node scripts/browser-redirect.mjs`):
    the same.
  - In Node with a stand-in for the CDN: each wrong answer to a range request (a 204; a 200 that is shorter,
    longer or an error body; an empty 206 and one of the wrong length; a 206 that names another total, start
    or end) fails the download after one request and keeps the range that was stored, and the next download
    goes on from it.
  - Not run: Safari; a real container; a real `reg` timeout on Windows; a real Mac; a redirect in a
    browser other than Chrome.

## 3.1.2

- **Changed: the sharing sheet and "What is shared" have the text of copy deck `2026-11-09.1` again.** Copy
  deck `2026-11-13.1` (consent `share-2026-11-09`), in eight languages. A learner who already agreed is not
  asked again, and their recordings keep the version they agreed to.
- Tests: the bundled decks are the published ones, by the SHA-256 of each file; the sheet and its guardian
  variant show `sheet.who` whole, and "What is shared" shows `what.detail` whole, in each of the eight
  languages (in Node with a stand-in for the page, and in headless Chrome where a developer has it; the
  public runner has no browser); a yes stored under `share-2026-11-12` (3.1.0 and 3.1.1) or under
  `share-2026-11-09` is kept with its version and without an ask, at the start, after many sessions and
  after a restart.

## 3.1.1

The sharing sheet has a new design. No word, no consent rule and no call changed.

- **Changed: how the sharing sheet looks.** `<quranlab-consent>` was the deck's lines stacked in one style
  with two outlined buttons; it now has the design the Apple and Android SDKs share. What a learner sees, top
  to bottom: the emblem with the name Quran Lab beside it, the title, the body, one card with what is shared,
  who receives it and how to stop (each line whole, with an icon), the hadith with its reference in a soft
  card, and the line on mistakes. At the bottom a bar stays in view while the text scrolls under it, with two
  buttons of the same size and shape: "Share my recitations" filled with the accent, "Not now" in a tint of
  the accent. On a viewport under 600 px wide the sheet rises from the bottom; on a wider one it is a card in
  the middle, at most 480 px wide. The disclosure card now comes before the hadith (3.1.0 had the hadith
  first), so that what is shared, who receives it and how to stop are on the first screen of a phone. Dark
  mode follows `prefers-color-scheme`. Arabic and Urdu are laid out right to left from the deck, whatever the
  page's direction, with their own line heights. The children's variant asks the guardian with a switch, and
  its share button stays disabled until the switch is on.
- **Changed: the page's styles no longer reach the sheet's type.** Sizes, weights and line heights are set
  inside the element, so a rule such as `* { font-size: 30px }` changes nothing in it. The sizes follow the
  browser's own text size (the learner's setting), not the page's root size. Before, its sizes were in rem,
  so a page that changed its root font size changed the sheet.
- What themes it is what themed it in 3.1.0, set on the element, on an ancestor or through `theme`: `--ql-accent`
  (the share button, "Not now", the icons; the two tints are made from it), `--ql-accent-fg` (the share button's
  label; when you do not set it, white when white has a contrast of at least 3 to 1 with your accent, else
  near-black), `--ql-bg`, `--ql-fg`, `--ql-muted` (the hadith's reference), `--ql-font` and `--ql-title-font`
  (font families), and `--ql-radius`, which is still the sheet's corner radius: 28 px by default now (16 px in
  3.1.0), and the cards, the buttons and the emblem follow it (18, 14 and 12 px at 28). When your accent does not
  reach 3 to 1 against its tint, "Not now" and the emblem's glyph take the text colour, and the icons do when it
  does not reach 3 to 1 against the card; when the browser asks for more contrast (`prefers-contrast: more`) the
  bar is 4.5 to 1, for these and for the white label. A theme changes no word, no line and no consent version.
  The parts of 3.1.0 (`sheet`, `title`, `body`, `primary`, `secondary`, `guardian`) are still there; the name
  Quran Lab is in none of them.
- **Changed: two defaults a themed page may notice.** `--ql-radius`, when the page does not set it, is now 28 px
  (16 px in 3.1.0), and a radius you set gives the sheet's corners with the cards, buttons and emblem following
  it (in 3.1.0 the buttons took 0.6 of it). `--ql-accent-fg`, when the page does not set it, is now white when
  white has at least 3 to 1 against the accent (4.5 to 1 under `prefers-contrast: more`), else near-black (in
  3.1.0 always white): with a light accent of yours, a yellow for one, the share button's label turns near-black
  unless you set `--ql-accent-fg`; a blue like the system's keeps a white label.
- Unchanged: the words (the eight decks of 3.1.0, `2026-11-12.1`, consent `share-2026-11-12`), when the sheet
  is shown and how often, what `QuranLabConsent.ask()` resolves with, Escape as "Not now", a click beside the
  sheet doing nothing, and the focus kept in the sheet (it now starts on the name, first on the sheet, never
  on a button). The thank-you note and `<quranlab-sharing-settings>` take the same colours, corners and type;
  their structure is unchanged.
- Tests: the name and the order of the sheet's parts in all eight languages, and in headless Chrome (run
  where Chrome is installed; the public runner has none): both buttons the same size in every language at
  320, 390 and 1280 px wide and at twice the text size, the share button disabled until the guardian's switch
  is on, the direction from the deck, the colour fallback of a light accent, a page with hostile styles that
  changes nothing in the sheet, Escape, a click beside the sheet, and focus. The test that every deck line is
  on the sheet whole, in all eight languages, is the one of 3.1.0, unchanged.

## 3.1.0

A model comes only from Quran Lab's server, through the Client.

- **Removed: opening a model folder the app supplies.** `TajweedModel.open(folder)` is gone, and with it the
  package's `@quran-lab/tajweedformer/node` entry and its `dirReader`. A model comes from Quran Lab's server
  through the Client: `const model = await client.model()`, and `client.prefetch()` to download it ahead of
  use. Why: the model is Quran Lab's to deliver, verify and update, and an app that carries its own copy cannot
  be told of a newer or a withdrawn build. A Node program uses the Client as a page does
  (`TajweedClient.create({ key, appId })` with the app's desktop key; [examples/node.mjs](examples/node.mjs)).
  If your code called `TajweedModel.open(...)`, replace that call with `await client.model()`; nothing else of
  the Model changes. The constructors of `TajweedClient` and `TajweedModel`, never part of the API, now refuse
  to be called (`invalid_argument`).
- **Changed: the Client opens only a model it downloaded itself on this device.** It keeps a record of each
  download, bound to the device: in a browser with a key that cannot be exported, kept in IndexedDB; in Node,
  which has no such store, with a key derived from the machine and the user. Model files that are in the
  Client's storage without a valid record are not opened: they are deleted and the model is downloaded. So an
  install that updates from an earlier version downloads the model once more; without a connection at that
  first start `client.model()` fails with `needs_connection`. After that download a learner without a
  connection keeps working, as before. In a browser with no IndexedDB at all the record lasts for the page
  load, so every load downloads the model; where IndexedDB is there and fails, the call fails with
  `storage_failed`, nothing is deleted, and the next call tries again.
- **Changed: model files are requested with the install's token.** Every request for a model file carries
  `authorization: Bearer <token>`, the token the SDK already uses for its other calls, and the key as before.
  A token that has run out is renewed once and the request repeated once. A redirect is never followed.
- **Changed: an app Quran Lab has refused does not run the model.** When an answer of Quran Lab refuses the
  key or the app with one of the reasons `key_revoked`, `key_unknown`, `app_not_allowed`, `origin_not_allowed`,
  `key_type_mismatch`, `app_blocked` or `developer_not_approved`, `client.model()` and `client.prefetch()` fail
  with that refusal's error (`invalid_key` for a revoked or unknown key, else `server_rejected` with the
  reason), also at a later start without a network. It ends when Quran Lab accepts the key again; a refusal
  of a model request ends only when a later model request is served. In a page, a refusal that the browser
  hides (Quran Lab answers CORS only for a key's own origins) is read from the origin check and counts the
  same. A Model that is already open keeps running until your app closes it. An answer without one of these
  reasons never stops a model on the device: no connection, a failure or a limit of the server, a network the
  server does not serve, `sdk_too_old`, `invalid_key` without a reason.
- **Changed: a refused app's model is removed.** When Quran Lab refuses the key or the app (a revoked key, a
  paused or blocked app), the SDK stops running the model and removes the downloaded model from the browser.
  Once the key is accepted again the model is downloaded again. The removal takes what `removeModels()` takes
  (every model build in the SDK's stores, its records and partial downloads) and nothing else: the sharing
  state and unsent recordings stay. A removal that cannot be done at once is done at the next start, before
  anything else.
- **Changed: a model on the device keeps running when a model request fails at a start.** When the CDN
  answers the request for the model's manifest with an error that is not one of those refusals (a limit, a
  failure, a network it does not serve, a refusal of this install's request such as
  `model_attestation_required` or `model_not_allowed`), the model a download left opens from the device.
  Before, such an answer made `client.model()` fail.
- `server_rejected` has two new reasons for a refused model request, `model_attestation_required` and
  `model_not_allowed`. The daily limit of model downloads is `download_failed` with its own sentence. The
  message and fix of `app_blocked` say that the app is blocked by Quran Lab or paused by its developer. The fix
  sentence of `model_missing` no longer names a folder.
- **Changed: the sharing sheet's text.** The sharing sheet and "What is shared" now say that no human ever
  listens to your recordings: only software learns from them. A learner who already agreed is not asked
  again, and their recordings keep carrying the consent version they agreed to; a learner asked from now on
  agrees to `share-2026-11-12` (copy deck `2026-11-12.1`, eight languages).

## 3.0.2

A fix for recitation sharing: a recording that was waiting when the learner turned sharing off is never
uploaded later.
No change of the API.

- **Fixed: recordings that were waiting when sharing was turned off could stay on the device and be uploaded
  when sharing was turned on again** (the first "Known" point of 3.0.1). A queue of recordings exists through the
  Client since 2.0.1, so each of these begins with that version unless it says otherwise:
  - Nothing on the device said under which consent a recording was made. Whatever was left in the queue was
    uploaded once sharing was on again.
  - Turning sharing off in a page that had not recorded a take deleted nothing: the queue is loaded by the
    first take, and the off only stopped a queue that was loaded.
  - Nothing deleted leftover recordings when the page started with sharing off. The console line of 3.0.1 that
    said such a recording "is deleted at the next start" was not true.
  - When the device's storage refused to delete a recording (a file in use), the off call of 3.0.1 tried again
    recording by recording and took 21 s for nine recordings where it promises 3 s. Before 3.0.1 the off call
    failed at the first such recording and left the others.
  - In the same page, a recording the off call could not delete was read back from storage and uploaded when
    sharing came on again. This form is 3.0.1's own; before it the failed off call left the whole queue.
  - "Delete what I shared" stopped the queue late: in 3.0.1 after it had looked up the contributor key, so an
    upload pass that ran in that moment still sent a waiting recording; before 3.0.1 only after Quran Lab had
    answered.
  - The off of an accepted "delete what I shared" was stored after Quran Lab's answer (3.0.1), so a page that
    was closed in between started again with sharing on.
  - A write of the learner's answer that the device refused (localStorage over its quota) was neither reported
    nor tried again, and the page went on reading the old answer: an off that could not be stored read as on
    in the same page. In Node the failed write was thrown out of `sharing.setOn(false)` before the uploads
    were stopped. Since 2.0.0 (the second "Known" point of 3.0.1).

  The shared test for this (nine waiting recordings whose deletion fails; the page ends where the case says
  so) fails on 3.0.1 in every run of each of its five cases, and where sharing comes on again all nine
  recordings are uploaded (317,344 bytes of audio in the test). On 3.0.2 every case passes 20 of 20 runs and
  the test's server receives no request for a recording of an earlier consent.
  Where this ran: the queue's part (a recording with another count is never loaded for upload and is deleted
  by the next page) ran in a real browser, headless Chrome on IndexedDB, on a developer's PC and not on the
  public runner. The rest (the count stored in localStorage, the deletion at a page's start, the order of
  "Delete what I shared") ran in Node with a stand-in for the browser's store, not in a browser.
- **The rule now.** The SDK keeps a count of the learner's changes of mind (sharing turned off, an accepted
  deletion, sharing coming on) and stores it in the same write as the learner's answer. Every recording carries
  the count it was begun under, on the device only: it is not part of what is uploaded. A recording whose count
  is not the one in force is never loaded for upload and is deleted when the page starts, before every upload
  pass and when sharing is turned off, also in a page that has not recorded a take. Quran Lab's own pause of
  sharing (the signed config) is not the learner's no and keeps the queue. A queue left by an earlier version
  carries no count: it is uploaded as before while sharing stayed on, and deleted at the first start when it
  did not.
- **"Delete what I shared", the order.** Before anything else, and before any wait, the call stops the uploads
  and stores the learner's answer as off. A page that starts after this one was closed there finds sharing off
  and deletes the waiting recordings. So does a second page of the same site that loads while the deletion is
  being asked: if Quran Lab then does not take the deletion, sharing is on as before and those recordings are
  gone, not uploaded. What your app sees does not change while Quran Lab is asked: `isOn` stays what it was;
  accepted, it turns false once; not taken, the earlier answer is stored again and nothing changed. When the
  device cannot store the off (a full quota), Quran Lab is asked all the same, and the off is stored as soon
  as the device can: once more when the queue is deleted, and with every later write of the answer. One case
  remains and is accepted: the off was stored, Quran Lab does not take the deletion, the write that puts the
  earlier answer back fails, and the page ends before a retry succeeds. Sharing is then off at the next
  start, never an upload; the learner turns it on again with the switch and is not asked again.
- **When the device cannot store the learner's answer**, the page goes by the answer in force, not by the
  stored one: an off holds at once, a recording made after sharing came on again is uploaded, and the answer is
  stored with the next write. A page that starts meanwhile has only what is stored.
- The off call keeps its 3 s when the device refuses to delete: it tries again for at most 1.5 s. What is left
  is never uploaded and is deleted at the next pass or start, with one console line per recording.
- In production the sharing sheet has so far been offered on iOS and macOS only.

## 3.0.1

A fix for recitation sharing, and one change of behaviour that comes with it.

- **Fixed: sharing turned off while a recording was being uploaded.** Since 2.0.0, when a learner turned sharing
  off, or deleted what they shared, while a recording was on its way up, the SDK did not abort a request to
  Quran Lab that was in flight (the start of an upload, a batch of upload URLs, a take list). The off call waited
  for the answer, and with the answer the SDK wrote the recording's state and sent the next segment of that
  recording, after the learner had turned sharing off. An upload pass that ran while the queue was being deleted
  could also leave a file of the recording on the device and make the off call fail. A new test that holds each
  kind of request in flight and then turns sharing off, or deletes, found it: on 3.0.0 it passed 56 of 240 runs,
  and in 85 runs a segment of audio was sent after the call. Now every request is aborted, the SDK starts no
  request and writes nothing once the call is made, the call returns within 3 s whatever was in flight, nothing
  unsent is left on the device (also after the request that was in flight has come back), and turning sharing on
  again works at once: 240 of 240 runs, with 0 bytes arriving at the test's stub after the call. What that
  cannot promise: bytes of the segment in flight that the browser or the system had already buffered for the
  connection may still go out after the abort, and that can be the whole segment. Measured on a phone with the
  Android SDK (Android 11), the system's buffer held 2,220,032 bytes when the request was ended, which is more
  than one segment; a browser's buffer is not measured. Nothing after that segment is sent. One more case of it, found while testing the fix: a write to the device's storage that
  took longer than the off call waits (3 s) could bring the state file of a deleted recording back afterwards
  (its ids and counts; no audio). Such a write is now deleted again when it comes back. In production the
  sharing sheet has so far been offered on iOS and macOS only, so no learner could share from a web app yet.
- **Changed: `sharing.setOn(on)` returns a promise.** Off resolves when the uploads in flight are aborted and
  the unsent queue is gone. An app that ignored the call's return value is unaffected; one that counted on the
  queue being gone as soon as the call was made must await it.
- **Changed: an accepted "delete what I shared" turns sharing off** (`sharing.delete()`; `isOn` is false
  afterwards), on every platform from 3.0.1. The learner turns it on again with the switch, is not asked again,
  and shares under a new contributor from then on. In 3.0.0 `isOn` stayed true after a delete although that page
  uploaded nothing more until it was loaded again. A delete Quran Lab does not take (an error, or no answer)
  changes nothing: the promise rejects, sharing is still on, nothing on the device was deleted and the queue goes
  on. Uploads stand still while Quran Lab is asked.
- **Fixed: `client.diagnose()` with no Model open** reports the `context` and the `backend` a Session would run
  on, from the model on the device and the signed config (both were null).
- **Known, fixed in 3.0.2: recordings that were waiting when sharing was turned off can stay on the device
  and be uploaded later.** Turning sharing off deletes the unsent queue only in a page that has already
  recorded a take: the queue is loaded by the first take. When sharing is turned off in a later page before any
  take, when the page or process ends between the off and the deletion of the queue (a closed tab, a kill),
  or when the device's storage refuses to delete a recording, the waiting recordings stay on the device.
  They are not deleted at the next start, and they are uploaded when the learner turns sharing on again: in a
  test with nine such recordings all nine went up. While the storage refuses to delete, the off call can
  also take longer than its 3 s. This is as old as the queue itself (2.0.1). In production the sharing
  sheet has so far been offered on iOS and macOS only, so no learner could have such a queue from a web app.
- **Known, fixed in 3.0.2: an off the device refuses to store.** When the device refuses to store the
  learner's answer at the moment sharing is turned off (a full storage quota in a browser, a disk that
  cannot be written under Node), a browser page reads sharing as on again, and under Node the error leaves
  `sharing.setOn(false)` before the uploads are stopped; the write is not tried again. This has been so since
  2.0.0. In production the sharing sheet has so far been offered on iOS and macOS only, so sharing is not on
  for web apps.

## 3.0.0

A breaking release: the SDK is a pure inference SDK with a new, smaller API. How to move an app from 2.x is in
[docs/migrating-to-3.md](docs/migrating-to-3.md).

- **No scorer.** `tf.score()`, the verdict types, the tajweed settings and presets, the expected-ayah calls, the
  scoring-only build (`./scorer`, `dist/tajweedformer-scorer.*`) and the handling of the signed config's tajweed
  block are removed. The SDK gives the model's output; a judge is the app's own. The calibration
  (`model.calibration`) and the expected units of each ayah (`model.reference`) ship as read-only data for it; the
  SDK applies neither.
- **Five concepts, the same names in every TajweedFormer SDK:** `TajweedClient`, `TajweedModel`,
  `TajweedSession`, `TajweedHeads`, `TajweedBackend`. Call order: Client, model, listen, read. The package has one
  entry point (and `./node` for the folder reader); `./platform`, `./consent` and `./sharing` are folded into it,
  `./scorer` and `./tajweed` are gone, and everything else is internal. `TajweedFormer`, `TajweedStream` and
  `QuranLab` are no longer exported.
- **One call from the microphone to the output.** `await model.listen()` asks for the permission, captures at
  the device's rate with an AudioWorklet and carries that rate to the Session. A refused permission is the error
  `microphone_denied`; an interruption pauses the take (`interrupted`, `resumed`); a device change reopens the
  microphone and the take goes on; a hidden or left page ends the take (`ended: hidden`). `Microphone` is public
  for apps that want samples only.
- **Without a microphone.** `model.sampleClips` lists the model's sample clips, and `listen({ from })` takes a
  clip or samples in place of the microphone, at real-time pace or as fast as possible.
- **Speech started, speech ended.** Each chunk says whether it holds speech; `session.events` raises
  `speechStarted` and `speechEnded` from the model's own output, and the `endOnSilenceMs` option ends the take
  when the learner stops.
- **Settled output.** Each chunk carries the decoded layer of the take so far, with `settled` (the count of
  leading tokens that will not change) and `isFinal` on the last one.
- **Off the main thread.** In browsers the engine runs in a Worker (2.x ran it on the page's main thread).
  `push` posts the audio; chunks, events and the take's Heads come back as messages. Node runs it in the calling
  thread.
- **Models by version and build.** A model has a version (`model.version`, "4.0.0") and each upload of it is a
  build (`model.build`). The SDK downloads by the build's URL, checks the signed version, refuses a manifest
  without one, and reports the version and the build in telemetry. `client.model('4.0.0')` pins a version.
- **Ready before the learner taps.** `client.prefetch()` (progress in bytes, resumable, unmetered only on
  request), `client.model()` opens and warms the engine, `await client.storage()`, `client.removeModels()`. A first
  run with no network fails at once with `needs_connection`.
- **`client.diagnose()`**: one report (SDK version, key, config, model, context, backend, microphone, storage,
  last error) with no audio, text or identifier in it.
- **Bounds.** A take holds at most 20 minutes of audio: there it ends by itself (`ended: limit`) with its
  Heads kept. `chunks` keeps at most 256 chunks and `events` 64 events waiting for a reader, the oldest
  dropped first; `client.diagnose()` counts the dropped chunks. A microphone take whose device decodes slower
  than real time ends with `engine_failed` once 30 s of audio wait.
- **`npm run proof`**: with a 3.0 model folder, the 35 conformance clips bit for bit and every sample clip
  through the public API, in Node and in headless Chrome with the engine in a Worker.
- **One definition of speech.** A frame is speech when the recognition head or the timing head shows a sound
  on it, so a held vowel does not end a take; `speechEnded` comes when the window has passed after the last
  such frame. `endOnSilenceMs` is off or 500 to 60000. The same frames give the speech and silence seconds
  of the usage statistics.
- **`vite build` with no line of config.** Nothing a bundler follows from the browser entry imports a Node
  built-in (Node has its own entry under the `node` condition of `exports`), and the Worker is written in
  the form bundlers find. `examples/vite` is a plain Vite project; `npm run example:build` builds it.
- **A refusal says what to do.** `server_rejected` carries the message and the fix of the server's reason.
  A page whose origin is not on its key (which gets no answer from the API) is told so, through Quran Lab's
  origin check, asked once per page load and only when a request got no answer.
- **`runtime_unsupported`** for a browser or a Node without something the SDK needs (it was
  `model_incompatible` for a runtime without Ed25519).
- **`diagnose()`** has `droppedChunks` and `connection`; `prefetch({ unmeteredOnly })` waits on a metered
  connection and with none, and downloads where the runtime cannot tell.
- **`npm run check:package`**: what `npm publish` would ship holds the README, AGENTS.md, the CHANGELOG, the
  type declarations and every file the `exports` map names.
- **Errors.** One type, `TajweedError`, with `code`, `message`, `fix` and `docs`; 24 codes shared by the four
  SDKs.
- **One Client per page.** A second one while the first is open is the error `client_exists`.
- **Telemetry.** The cohort is the model version, its build, the context and the backend; the fields that came
  from scoring are gone. New, measured by the SDK: takes, seconds of audio, speech and silence, tokens per head,
  compute seconds. New, reported by the app if it wants them: `session.reportRecited(surah, ayahFrom, ayahTo)`
  and `client.analytics.reportChecks(rule, checked, flagged)`.
- **Recitation sharing** is reached through `client.sharing` (`isAvailable`, `isOn`, `setOn`, `ask`, `feed`,
  `items()`, `summary`, `delete`, `recoveryCode`, `setWording`); the settings element takes the Client. Its rules
  are unchanged: Quran Lab decides whether it is offered, at most three asks, a yes is never asked again.
  New: `sharing.feed(samples, sampleRate)` gives shared recordings a lead-in of up to 1 s and a tail of up to
  0.5 s from audio the app captures outside takes; the session record carries a per-install count of recordings
  and the gap since the previous one; a take list the server refuses as a bad request stays queued and is
  retried instead of being dropped.
- Takes in a row share one recording: when a take ends, the shared recording stays open for a join window (3 s, or
  the signed config's `flags.share_join_ms`), and a take that starts in it at the same sample rate continues the
  same Ogg stream. The take boundaries are sent after the last segment. A recording never holds more than 20
  minutes: where its audio reaches that, also inside a take, it closes as a whole recording and the take goes
  on in a new one.
- After every take a shared recording stays open 1.5 s for a tail from `sharing.feed`; only fed audio is
  recorded in that time.
- The developer site is sdk.quranlab.ai.

## 2.0.2

- Fixed: model manifests with a `golden_tolerance` field did not verify. `verifyManifestSignature` (and `ModelFolder.open`, `TajweedFormer.load`) built the signed text without the
  `golden_tolerance` lines that the signature covers, so the current V4 build (4.0.0, the build with the CoreML
  programs and deltas) was refused as unsigned; manifests without the field were not affected. The signed text now
  has one `golden_tolerance <build> <tokens> <sites> <words>` line per build, sorted by the build key's bytes, after
  the header lines, exactly as Quran Lab signs it. A manifest whose signature does not cover a tolerance still
  verifies without it, and the tolerance is then ignored.
- Tests on the two real signed V4 manifests (both builds): each verifies with the pinned key, and one changed byte
  in a header value, a tolerance value or a file line is refused. The same cross-check runs in every
  TajweedFormer SDK.
- `docs/platform-client.md`: the 2.0.2 text (the accelerator failover rules of the Android and Apple SDKs; nothing
  changes for this SDK, which has no accelerator).

## 2.0.1

- Recitation sharing is offered where Quran Lab decides, per app, in the signed config; the `contributions`
  option is ignored, and without a signed config nothing is offered. Nothing is recorded or sent before the
  learner answers "Share".
- Fixed: web sessions were never uploaded in 2.0.0 (the consent controller passed the wrong device, token and
  decode fields to the uploader).
- Asking: the sheet is shown at most three times per install, ever (the count carries over from 2.0.0);
  "Not now" may lead to a later ask within those three, a yes ends asking forever, and so does turning
  sharing off after a yes (the app's settings can still turn it on). A yes persists across copy decks, app
  wording and the upgrade from 2.0.0 (no sheet, no pause), and each session carries the version the learner
  agreed to. Stopping and deleting work whatever the learner agreed to.
- The consent sheet, default or yours: `theme` (or CSS custom properties) for the SDK's sheets; your own UI
  with `ask: fn`, the SDK's localized strings and `sharing.answer(yes)`; your own wording with `setWording`,
  recorded as consent version `custom-<24 hex>` with its SHA-256 sent with each session for Quran Lab to review.
- Copy deck 2026-11-09.1 (consent `share-2026-11-09`) in eight languages: no longer says the recited ayah is
  sent (it is not), and deletion from Quran Lab's servers is immediate.
- Adaptive Opus bitrate on bad networks: 192, 96, 64 or 32 kbit/s, lowered when uploads fail or back up and
  raised again when they succeed, changed between segments of the same Ogg stream; each segment's bitrate is
  in the outbox items (`segmentBitrates`).
- Telemetry: deltas during the day (every 15 minutes while the page is visible and when it is hidden), each
  with a random `report_id`; new aggregate counters (launches, ayahs, ayahs per surah, words, tajweed rule
  checks and flags, sharing sheet outcomes). Register once per UTC day per install.
- Outside production (the new `debug` option, or `NODE_ENV` not `production`), one warning per load when
  Quran Lab's signed config names a newer SDK: "Quran Lab SDK X is available (severity), you have Y: URL".
- `docs/platform-client.md`: what the SDK sends to Quran Lab, when, and what an app can change.

## 2.0.0 (first public release)

- TajweedFormer V4: `TajweedFormer.load` opens a signed `sdk/v4.0` folder (by URL, files or a
  reader); `createStream` streams audio through the exact engine in WebAssembly and keeps every head;
  `score` returns per-site tajweed verdicts with their evidence.
- `@quran-lab/tajweedformer/scorer`: the scorer alone, for heads computed elsewhere.
- Tajweed settings in three layers (app code, the portal's block, `calibration.json`), identical in
  every TajweedFormer SDK.
- Bit-exact: the 35 conformance clips give the engine's expected outputs, every output of every
  chunk, through this SDK's own API.
