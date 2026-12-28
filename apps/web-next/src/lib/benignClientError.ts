// Recognises benign client-side errors that are noise rather than real bugs.
//
// The main offender is Firebase Analytics' IndexedDB access. When a user
// navigates away or reloads, the browser tears down the IndexedDB connection
// while Firebase still has a read/write transaction in flight. The transaction
// is aborted ("The transaction was aborted..." / "the database connection is
// closing"), Firebase rethrows it as an AbortError (DOMException code 20), and
// because nothing awaits that internal promise it surfaces to Sentry as an
// unhandled rejection. The page itself loads fine — these are not actionable,
// so we drop them in instrumentation-client.ts (mirrors the server-side
// self-healing-network filter in transientNetworkError.ts).
//
// WebKit also drops the page's connection to the IndexedDB server outright
// when it suspends a backgrounded tab (tab switch, screen lock, memory
// pressure). On resume, Firebase's internal IDB operations reject with
// "UnknownError: Connection to Indexed Database server lost. Refresh the
// page to try again" — name/code don't match the AbortError gate below, so
// that signature is matched unconditionally. The page itself is unaffected.
//
// WebKit has a second, distinct teardown signature: "InvalidStateError:
// Database is closing/hidden" (CREDITODDS-JAVASCRIPT-NEXTJS-1G), raised when a
// page opens IndexedDB while Mobile Safari is suspending the tab. It is neither
// an AbortError nor a connection-lost error, so it needs its own entry.
// The auth-side consequence of this one was real rather than cosmetic —
// Firebase let it escape from initializeCurrentUser and wedged
// onAuthStateChanged — and that is fixed at the source in auth/firebase.ts by
// putting localStorage ahead of IndexedDB. What survives is the rejection
// itself: Firebase Analytics/Installations still touch IndexedDB, and their
// internal promises have no handler we can attach to, so the same message can
// still surface as unhandled noise with nothing to act on.
//
// A third WebKit teardown signature: "UnknownError: Database deleted by
// request of the user" (CREDITODDS-JAVASCRIPT-NEXTJS-1H). Safari deletes the
// page's IndexedDB while the page still holds a connection — the user clearing
// website data, or ITP evicting script-writable storage — and Firebase's
// in-flight idb-get/idb-set operations reject with this message (followed by
// "database connection is closing" as the doomed connection winds down). Same
// name/code as connection-lost (UnknownError, code 0), so the AbortError gate
// misses it and it needs its own unconditional entry. Nothing to act on: the
// deletion is the browser/user's doing and Firebase falls back gracefully.
//
// Firebase Installations also rejects with "installations/app-offline" when
// navigator.onLine is false during Analytics init. getAnalytics() never awaits
// that internal registration promise, so a visitor who loses connectivity
// mid-load produces an unhandled rejection even though the (already rendered)
// page is fine. Only their device being offline triggers it — not actionable.
//
// Mobile Safari can also surface WebExtension content-script messaging failures
// as page-level unhandled rejections even though the page never calls the
// extension API. These are user-extension/WebKit noise, not app failures.
//
// A separate shape entirely: an unhandled rejection whose reason is a bare DOM
// Event (Sentry: "Event `Event` (type=error) captured as promise rejection",
// CREDITODDS-JAVASCRIPT-NEXTJS-12). Audit of everything shipped on the page
// (2026-07-26) found no promise that rejects with a raw event — our own code
// doesn't, and Turbopack's chunk loader rejects with undefined, Next's router
// wraps chunk failures in real Errors, posthog-js reports loader failures via
// callbacks, and Firebase rejects DOMExceptions/FirebaseErrors/strings. So an
// Event-as-rejection-reason can only come from foreign main-world code
// (browser extensions, injected third-party scripts), and it is inherently
// unactionable: a bare Event carries no stack, no message, and no URL.
// ErrorEvent is deliberately NOT matched — it carries a real message/error
// payload worth reporting.
//
// Five more shapes come from code that isn't ours at all:
//
// 1. "Object Not Found Matching Id:N, MethodName:update, ParamCount:4"
//    (CREDITODDS-JAVASCRIPT-NEXTJS-16), rejected as a bare STRING rather than
//    an Error. That wording is the CefSharp .NET/Chromium host bridge failing
//    to resolve a JS object it registered — it is emitted by embedded-Chromium
//    crawlers, chiefly Microsoft Outlook's SafeLinks scanner following a link
//    from an email. No browser or library we ship produces it, the id and
//    method name vary per hit, and there is no stack. Bot traffic, not users.
//
// 2. "Converting circular structure to JSON ... property '__reactFiber$...'"
//    (CREDITODDS-JAVASCRIPT-NEXTJS-17): an injected script has monkey-patched
//    Node.prototype.appendChild and JSON.stringify's the node React hands it
//    during commit. React attaches its fiber to every DOM node it owns
//    (`__reactFiber$<random>`), and a fiber points back at its stateNode, so
//    stringifying any mounted node always cycles. The throw happens inside the
//    extension's wrapper — every frame above our chunk is `<anonymous>` — so
//    there is nothing to fix on our side. Both substrings are required: a
//    genuine circular-structure bug in our own code would not be walking a
//    React fiber.
//
// 3. "Unable to load image data:image/svg+xml;base64,..."
//    (CREDITODDS-JAVASCRIPT-NEXTJS-1F), rejected as a bare STRING from
//    Firefox iOS. The base64 payload decodes to one of our inline <svg>
//    elements (the FollowXCallout X logo) — but we never serialise inline
//    SVGs to data URIs or load them via Image(), and no code we ship says
//    "Unable to load image" (nor could our chunks appear in a stack: string
//    rejections carry no frames, which is also why hasOnlyForeignFrames
//    can't catch this). Firefox iOS injects content scripts that walk the
//    page's images (metadata/thumbnail extraction), and inline SVGs get
//    re-encoded as data: URIs whose load can fail inside the injected
//    context. The "data:" scheme is required in the signature so a
//    hypothetical real image-load failure pointing at an https URL stays
//    reportable.
//
// 4. "WKWebView API client did not respond to this postMessage"
//    (CREDITODDS-JAVASCRIPT-NEXTJS, issue 7774873892, DuckDuckGo Mobile on
//    iOS, /news/:id). WebKit's own wording, raised when a page script calls
//    `window.webkit.messageHandlers.<name>.postMessage()` against a native
//    reply handler (WKScriptMessageHandlerWithReply) and the host app never
//    calls the reply block — e.g. the tab is backgrounded or navigates
//    mid-request. We never touch `webkit.messageHandlers`; the caller is the
//    host browser's injected content scripts (DuckDuckGo's privacy/autofill
//    scripts bridge to native this way). The message is specific to that
//    native bridge, so it is matched outright.
//
// 5. "invalid origin" (CREDITODDS-JAVASCRIPT-NEXTJS, issue 7805517316,
//    DuckDuckGo Mobile on iOS, /articles/:slug), an unhandled rejection with
//    no stack. Same bridge as #4, other direction: DuckDuckGo's native side
//    answered the injected script's message with an error, and
//    `UserScriptMessagingError.policyRestriction` is literally "invalid
//    origin" (duckduckgo/apple-browsers, BrowserServicesKit
//    UserScriptMessaging.swift), raised when the native feature's origin
//    allowlist rejects the frame that sent it. Nothing we ship or bundle says
//    "invalid origin". The phrase is generic enough that a future dependency
//    could use it in a longer message, so only the exact string is dropped.
//
// The same Firebase IndexedDB teardown has a WebKit-specific spelling:
// "AbortError: The operation was aborted." (CREDITODDS-JAVASCRIPT-NEXTJS,
// issue 7728583818, Mobile Safari on /best-card-for/:slug after a reload).
// Firebase's `idb` wrapper rejects `tx.done` with `tx.error || new
// DOMException('AbortError', 'AbortError')` (idb/build/wrap-idb-value.js).
// Chrome leaves `tx.error` null when the connection closes mid-transaction,
// producing the bare "AbortError" message matched below; WebKit instead
// populates it with a DOMException carrying its platform default AbortError
// text, "The operation was aborted." Nothing on this site ever aborts a fetch
// (fetchWithRetry only attaches never-aborting signals), so an AbortError with
// WebKit's generic default message has no other origin worth reporting. It is
// kept behind the AbortError name/code gate, and Chrome's descriptive fetch
// abort ("The user aborted a request.") stays reportable.
//
// Firebase Auth's popup sign-in can lose a race with its own close detector:
// "INTERNAL ASSERTION FAILED: Pending promise was never set" (Sentry issue
// 7772370032, Chrome iOS on /login). Chrome iOS opens the Google popup as a
// separate tab, so when the user comes back PopupOperation.pollUserCancellation
// sees the window closed and, 8s later, rejects signInWithPopup with
// auth/popup-closed-by-user, clearing pendingPromise. If the popup's auth event
// arrived first but its signInWithIdp round-trip (throttled while the tab was
// backgrounded) finishes after that timer, onAuthEvent calls resolve() on the
// cleared promise, the debugAssert throws, its catch calls reject(), which
// asserts again — inside an async method nobody awaits, so it escapes as an
// unhandled rejection. The sign-in itself has already succeeded by then
// (_signIn updates currentUser before resolve), and the login page redirects
// on authState.isAuthenticated. The throw lives in
// AbstractPopupRedirectOperation with no handle we can attach to.
//
// Firebase Auth's hidden helper iframe can time out on slow or filtering
// mobile connections: "FirebaseError: Firebase: Error
// (auth/network-request-failed)." (CREDITODDS-JAVASCRIPT-NEXTJS-2D, Firefox
// Mobile on Android, /news/:id, onunhandledrejection). On mobile browsers and
// Safari, browserPopupRedirectResolver initialises proactively at page load:
// it loads gapi from apis.google.com and opens
// https://<authDomain>/__/auth/iframe, then pings it. If the ping hasn't
// answered within PING_TIMEOUT (5s in a browser), _openIframe rejects the
// promise it hands to gapi's context.open callback, and that promise appears
// to be left without a handler. Firebase's own caller (_initialize, awaited in
// a try/catch during auth init) does handle its side, so the escape is inside
// gapi, where we can't attach anything. The device was not offline in -2D (the
// breadcrumbs show 200s from firebaseinstallations and firebase.googleapis.com
// just before); the iframe itself was slow or blocked, likely by the browser's
// tracking protection. Nothing breaks: auth state still loads from local
// persistence, and the resolver drops its failed promise so a later
// signInWithPopup retries the iframe. User-initiated sign-in failures with
// this code are caught and shown by the login page and BestCardForMe, never
// sent to Sentry, so the only way this code reaches Sentry is as SDK-internal
// noise. Checked when adding this: the CSP allows the auth domain in
// frame-src and apis.google.com in script-src, so this isn't a policy block
// that would hit every mobile visitor. If sign-in starts failing for
// everyone, check that again first, since this filter hides that signal.
//
// Finally, hasOnlyForeignFrames (below) drops exceptions by stack shape rather
// than message: every frame lacks a resolvable script URL. See its comment.
const BENIGN_CLIENT_SIGNATURES = [
  'The transaction was aborted',
  'The operation was aborted.',
  'database connection is closing',
  'idb-get',
  'idb-set',
  'IndexedDB',
];

// Matched on any error, regardless of name/code (unlike the abort-gated
// signatures above).
const BENIGN_ANY_ERROR_SIGNATURES = [
  'Invalid call to runtime.sendMessage(). Tab not found.',
  'Connection to Indexed Database server lost',
  'Database deleted by request of the user',
  'Database is closing/hidden',
  'installations/app-offline',
  'Object Not Found Matching Id:',
  'Unable to load image data:',
  'INTERNAL ASSERTION FAILED: Pending promise was never set',
  'WKWebView API client did not respond to this postMessage',
  'auth/network-request-failed',
];

// Matched only when the whole message equals the entry, for wording too
// generic to match as a substring.
const BENIGN_EXACT_MESSAGES = ['invalid origin'];

// Every substring here must be present for the error to count as benign. Used
// for shapes whose message alone is too generic to drop outright.
const BENIGN_COMPOUND_SIGNATURES = [
  ['Converting circular structure to JSON', '__reactFiber$'],
];

// DOMException.ABORT_ERR — the numeric code carried by AbortErrors.
const ABORT_ERR_CODE = 20;

// True when the rejection reason is a bare DOM Event (see block comment above).
// Guarded lookups because this module is also exercised in Node-based tests,
// where Event exists but ErrorEvent does not.
function isBareEventRejection(error: unknown): boolean {
  if (typeof Event === 'undefined' || !(error instanceof Event)) {
    return false;
  }
  if (typeof ErrorEvent !== 'undefined' && error instanceof ErrorEvent) {
    return false;
  }
  return true;
}

export function isBenignClientError(error: unknown): boolean {
  if (isBareEventRejection(error)) {
    return true;
  }

  // Walk the cause chain in case Firebase wraps the original DOMException.
  let current: unknown = error;
  for (let depth = 0; current != null && depth < 5; depth++) {
    const e = current as {
      name?: unknown;
      message?: unknown;
      code?: unknown;
      cause?: unknown;
    };
    const name = typeof e.name === 'string' ? e.name : '';
    // A promise can reject with a bare string (no Error wrapper), in which case
    // the value itself is the only message we get.
    const message =
      typeof current === 'string'
        ? current
        : typeof e.message === 'string'
          ? e.message
          : '';
    const isAbort = name === 'AbortError' || e.code === ABORT_ERR_CODE;

    if (BENIGN_ANY_ERROR_SIGNATURES.some((sig) => message.includes(sig))) {
      return true;
    }

    if (BENIGN_EXACT_MESSAGES.includes(message)) {
      return true;
    }

    if (
      BENIGN_COMPOUND_SIGNATURES.some((sigs) =>
        sigs.every((sig) => message.includes(sig)),
      )
    ) {
      return true;
    }

    if (isAbort) {
      // Bare "AbortError: AbortError" (Firebase's rethrow loses the original
      // message) or any of the IndexedDB teardown signatures.
      if (
        message === 'AbortError' ||
        BENIGN_CLIENT_SIGNATURES.some((sig) => message.includes(sig))
      ) {
        return true;
      }
    }
    current = e.cause;
  }
  return false;
}

// Drops exceptions where no stack frame carries a resolvable script URL —
// code that reached the page without ever loading a script we ship or could
// even name (injected webview scripts, translated-page rewriters, extension
// eval blobs). First instance: CREDITODDS-JAVASCRIPT-NEXTJS-18, a
// "RangeError: Maximum call stack size exceeded" from the Google iOS app with
// in-page translation active (clicked element was `a > font > font` — the
// translator's text-node wrappers), whose entire stack was one frame with no
// filename ("Line 189" of undefined). Nothing in the apply-click path
// recurses, and without a single named frame there is nothing to symbolicate
// or fix.
//
// Deliberately NOT matched on the message: "Maximum call stack size exceeded"
// is exactly what a genuine infinite recursion in our own code would say, and
// such a bug would carry frames pointing at our chunks, so it passes this
// filter untouched. At least one frame is required — frame-less events
// ("Script error." and friends) are a different shape and stay reportable.

// Filenames browsers substitute when a frame has no real script URL.
const FOREIGN_FRAME_FILENAMES = new Set([
  '',
  '<anonymous>',
  'native',
  '[native code]',
  'undefined',
]);

interface FrameLike {
  filename?: unknown;
  abs_path?: unknown;
  function?: unknown;
  lineno?: unknown;
  colno?: unknown;
}

interface SentryEventLike {
  exception?: {
    values?: Array<{
      value?: unknown;
      mechanism?: { synthetic?: boolean };
      stacktrace?: { frames?: unknown[] } | null;
    } | null>;
  } | null;
}

function isForeignFrame(frame: FrameLike): boolean {
  for (const value of [frame.filename, frame.abs_path]) {
    if (typeof value === 'string' && !FOREIGN_FRAME_FILENAMES.has(value)) {
      return false;
    }
  }
  return true;
}

export function hasOnlyForeignFrames(
  event: SentryEventLike | null | undefined,
): boolean {
  const values = event?.exception?.values;
  if (!Array.isArray(values)) return false;
  let frameCount = 0;
  for (const value of values) {
    const frames = value?.stacktrace?.frames;
    if (!Array.isArray(frames)) continue;
    for (const frame of frames) {
      frameCount++;
      if (
        frame != null &&
        typeof frame === 'object' &&
        !isForeignFrame(frame as FrameLike)
      ) {
        return false;
      }
    }
  }
  return frameCount > 0;
}

// Drops errors whose every frame is "global code" attributed to the page's own
// URL at line 1, in a column before any script we serve could begin. First
// instance: issue 7729803906, "ReferenceError: Can't find variable: _G" from
// Mobile Safari on /news/:id, single frame "global code" at line 1, column 3
// of the document itself. Every document Next.js renders for us opens with
// `<!DOCTYPE html><html`, so on line 1 nothing executable can start before
// column 16 (the first inline <script> on that page sits past column 2000),
// and no bundle we ship defines `_G`. Code that WebKit attributes to the
// document URL at such a column has been evaluated INTO the page from outside
// it: an iOS app's WKWebView `evaluateJavaScript`, or a Safari extension —
// WebKit reports those with the document as the source and line 1. That code
// isn't ours, we can't see it, and the page itself is unaffected.
//
// Deliberately narrow. Our own inline scripts (Next's `self.__next_f.push`
// bootstrap, JSON-LD is not executed) also report at the document URL, but on
// line 1 they sit far past the preamble, and any frame touching a `/_next/`
// asset or a `.js` file disqualifies the event outright — so a genuine
// ReferenceError in our code still reaches Sentry.

// `<!DOCTYPE html>` is 15 characters; a <script> cannot open before column 16.
const DOCUMENT_PREAMBLE_COLUMNS = 15;

function isDocumentFrame(frame: FrameLike): boolean {
  let named = false;
  for (const value of [frame.filename, frame.abs_path]) {
    if (typeof value !== 'string' || FOREIGN_FRAME_FILENAMES.has(value)) {
      continue;
    }
    if (value.includes('/_next/') || /\.[cm]?js(\?|#|$)/.test(value)) {
      return false;
    }
    named = true;
  }
  return named;
}

export function isInjectedDocumentScriptError(
  event: SentryEventLike | null | undefined,
): boolean {
  const values = event?.exception?.values;
  if (!Array.isArray(values)) return false;
  let frameCount = 0;
  for (const value of values) {
    const frames = value?.stacktrace?.frames;
    if (!Array.isArray(frames)) continue;
    for (const raw of frames) {
      frameCount++;
      if (raw == null || typeof raw !== 'object') return false;
      const frame = raw as FrameLike;
      if (
        frame.function !== 'global code' ||
        frame.lineno !== 1 ||
        typeof frame.colno !== 'number' ||
        frame.colno > DOCUMENT_PREAMBLE_COLUMNS ||
        !isDocumentFrame(frame)
      ) {
        return false;
      }
    }
  }
  return frameCount > 0;
}

// Drops errors whose every frame sits in the page document itself and at least
// one of those frames is a named function (a callback or helper), not
// top-level code. First instance: issue 7760401564, "TypeError: Failed to
// fetch" on /best-card-for/temu (Chrome 153, Mac), unhandled rejection with
// two frames, both in the document: an anonymous function at line 8 column
// 98031 called from `HTMLImageElement.onload` at column 98516. Line 8 of that
// page is the Next.js RSC flight payload and was ~92.7k columns long when
// checked, so those columns point past anything we render. The shape is a
// main-world script injected by a browser extension (shopping/coupon
// extensions scrape store pages for images and fetch them); Chrome attributes
// dynamically inserted inline scripts to the document URL.
//
// Why this can't be ours: the only executable inline scripts Next.js renders
// are `self.__next_f.push(...)` data pushes, which run once at top level and
// define no functions, so a document frame can never be a callback of ours.
// Every function we ship lives in a `/_next/` chunk, and a single such frame
// on the stack disqualifies the event (see isDocumentFrame). Stacks made only
// of top-level/unnamed document frames stay reportable, since a broken flight
// push would look like that.

// Function names that denote top-level (non-callback) code or an unknown name.
const TOP_LEVEL_FUNCTION_NAMES = new Set(['', '?', 'global code', '<anonymous>']);

export function isInjectedDocumentCallbackError(
  event: SentryEventLike | null | undefined,
): boolean {
  const values = event?.exception?.values;
  if (!Array.isArray(values)) return false;
  let sawCallback = false;
  let frameCount = 0;
  for (const value of values) {
    const frames = value?.stacktrace?.frames;
    if (!Array.isArray(frames)) continue;
    for (const raw of frames) {
      frameCount++;
      if (raw == null || typeof raw !== 'object') return false;
      const frame = raw as FrameLike;
      if (!isDocumentFrame(frame)) return false;
      if (
        typeof frame.function === 'string' &&
        !TOP_LEVEL_FUNCTION_NAMES.has(frame.function)
      ) {
        sawCallback = true;
      }
    }
  }
  return frameCount > 0 && sawCallback;
}

// Drops errors whose every frame sits in a .js file that is not one of our
// bundles. First instance: issue 7804757103, "TypeError: Cannot read
// properties of undefined (reading 'M_ID')" on /best-card-for/discount-tire
// (Chrome 154, Mac), unhandled rejection with two frames, both in
// `app:///executors/200.js`. Nothing we ship mentions `M_ID` or lives under
// `/executors/` (creditodds.com/executors/200.js is a 404), and the same error
// fired again after every client-side navigation that session, the pattern of
// a browser extension or agent-browser content script re-running per route.
//
// Why the `app:///` path doesn't mean the script is ours: Sentry's Next.js
// client integration (nextjsClientStackFrameNormalizationIntegration) rewrites
// the origin of EVERY frame URL to `app://` before beforeSend runs, so
// `chrome-extension://<id>/executors/200.js` and
// `https://creditodds.com/_next/static/chunks/x.js` both reach us as bare
// paths, and "In app" is a byproduct of that rewrite. The path is what's left
// to go on, and every function we ship lives under `/_next/` (public/ holds no
// scripts). A single `/_next/` frame disqualifies the event, so a crash in our
// own code, including one awaiting a vendor promise (async frames keep the
// caller), still reports.
//
// Accepted scope: a stack made only of vendor-script frames (PostHog's lazy
// chunks from relay.creditodds.com/static/*.js, Google's gapi loader) is also
// dropped. That code isn't ours to fix, and anything it breaks for users
// surfaces through our own callers. Frames at the document URL (no .js) don't
// match, so the inline-script stacks the two predicates above deliberately
// keep stay reportable, as do frame-less events.
export function isOffBundleScriptError(
  event: SentryEventLike | null | undefined,
): boolean {
  const values = event?.exception?.values;
  if (!Array.isArray(values)) return false;
  let frameCount = 0;
  for (const value of values) {
    const frames = value?.stacktrace?.frames;
    if (!Array.isArray(frames)) continue;
    for (const raw of frames) {
      frameCount++;
      if (raw == null || typeof raw !== 'object') return false;
      const filename = (raw as FrameLike).filename;
      if (
        typeof filename !== 'string' ||
        filename.includes('/_next/') ||
        !/\.[cm]?js(\?|#|$)/.test(filename)
      ) {
        return false;
      }
    }
  }
  return frameCount > 0;
}

// CREDITODDS-JAVASCRIPT-NEXTJS-2E: Chrome forwards a blob worker's CSP
// failure to window.onerror without an Error object. Sentry synthesizes one
// frame (blob:https://... becomes blob:app:///...). The reported column
// 1,320,381 is beyond both blob workers we ship (PostHog and confetti).
// Keep real stacks, other worker failures and the separate CSP reports.
export function isBlobWorkerEvalError(
  event: SentryEventLike | null | undefined,
): boolean {
  const values = event?.exception?.values;
  if (!Array.isArray(values) || values.length !== 1) return false;
  const error = values[0];
  if (
    error?.mechanism?.synthetic !== true ||
    typeof error.value !== 'string' ||
    !error.value.startsWith(
      'Uncaught EvalError: Evaluating a string as JavaScript violates the ' +
        "following Content Security Policy directive because 'unsafe-eval'",
    )
  ) {
    return false;
  }

  const frames = error.stacktrace?.frames;
  if (!Array.isArray(frames) || frames.length !== 1) return false;
  const frame = frames[0] as FrameLike | null;
  return (
    typeof frame?.filename === 'string' &&
    frame.filename.startsWith('blob:') &&
    (frame.abs_path == null || frame.abs_path === frame.filename)
  );
}
