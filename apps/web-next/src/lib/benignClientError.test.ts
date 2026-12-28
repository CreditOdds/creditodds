import { describe, expect, it, vi } from "vitest";
import {
  hasOnlyForeignFrames,
  isBenignClientError,
  isBlobWorkerEvalError,
  isInjectedDocumentCallbackError,
  isInjectedDocumentScriptError,
  isOffBundleScriptError,
} from "./benignClientError";

// Mimics a browser DOMException without depending on the DOM lib in tests.
const domException = (message: string, name = "AbortError", code = 20) =>
  ({ name, message, code }) as unknown;

describe("isBenignClientError", () => {
  it("drops Firebase IndexedDB transaction-aborted errors", () => {
    expect(
      isBenignClientError(
        domException(
          "The transaction was aborted, so the request cannot be fulfilled.",
        ),
      ),
    ).toBe(true);
  });

  it("drops the bare 'AbortError: AbortError' rethrow", () => {
    expect(isBenignClientError(domException("AbortError"))).toBe(true);
  });

  it("drops 'database connection is closing' aborts", () => {
    expect(
      isBenignClientError(
        domException(
          "Failed to execute 'transaction' on 'IDBDatabase': The database connection is closing.",
        ),
      ),
    ).toBe(true);
  });

  it("drops WebKit's default-message AbortError from IDB teardown", () => {
    // Safari populates tx.error with its platform default AbortError text
    // where Chrome leaves it null (bare "AbortError" above).
    expect(
      isBenignClientError(domException("The operation was aborted.")),
    ).toBe(true);
  });

  it("keeps 'The operation was aborted.' when it is not an AbortError", () => {
    expect(
      isBenignClientError(
        domException("The operation was aborted.", "UnknownError", 0),
      ),
    ).toBe(false);
  });

  it("walks the cause chain when Firebase wraps the DOMException", () => {
    const wrapped = {
      name: "Error",
      message: "wrapped",
      cause: domException("The transaction was aborted"),
    };
    expect(isBenignClientError(wrapped)).toBe(true);
  });

  it("drops Safari/WebExtension runtime.sendMessage tab-missing noise", () => {
    expect(
      isBenignClientError(
        new Error("Invalid call to runtime.sendMessage(). Tab not found."),
      ),
    ).toBe(true);
  });

  it("drops WebKit's IDB-server-connection-lost noise (DOMException shape)", () => {
    expect(
      isBenignClientError(
        domException(
          "Connection to Indexed Database server lost. Refresh the page to try again",
          "UnknownError",
          0,
        ),
      ),
    ).toBe(true);
  });

  it("drops WebKit's IDB-server-connection-lost noise (wrapped-message shape)", () => {
    expect(
      isBenignClientError(
        new Error(
          "UnknownError: Connection to Indexed Database server lost. Refresh the page to try again",
        ),
      ),
    ).toBe(true);
  });

  it("drops WebKit's database-deleted noise (DOMException shape)", () => {
    expect(
      isBenignClientError(
        domException("Database deleted by request of the user", "UnknownError", 0),
      ),
    ).toBe(true);
  });

  it("drops WebKit's database-deleted noise (wrapped-message shape)", () => {
    expect(
      isBenignClientError(
        new Error("UnknownError: Database deleted by request of the user"),
      ),
    ).toBe(true);
  });

  it("drops WebKit's closing/hidden IDB-open noise (DOMException shape)", () => {
    expect(
      isBenignClientError(
        domException("Database is closing/hidden", "InvalidStateError", 11),
      ),
    ).toBe(true);
  });

  it("drops WebKit's closing/hidden IDB-open noise (Firebase rethrow shape)", () => {
    // Firebase's _withRetries rethrows the DOMException as a plain Error once
    // the retry budget is spent, which is the shape Sentry actually recorded.
    expect(isBenignClientError(new Error('Database is closing/hidden'))).toBe(
      true,
    );
  });

  it("drops Firebase Installations app-offline noise", () => {
    // FirebaseError shape: name "FirebaseError", code "installations/app-offline".
    expect(
      isBenignClientError({
        name: "FirebaseError",
        code: "installations/app-offline",
        message:
          "Installations: Could not process request. Application offline. (installations/app-offline).",
      }),
    ).toBe(true);
  });

  it("drops Firebase Auth's iframe ping-timeout network-request-failed", () => {
    // FirebaseError shape from _openIframe's PING_TIMEOUT reject (issue -2D).
    expect(
      isBenignClientError({
        name: "FirebaseError",
        code: "auth/network-request-failed",
        message: "Firebase: Error (auth/network-request-failed).",
      }),
    ).toBe(true);
  });

  it("keeps other Firebase Auth errors", () => {
    expect(
      isBenignClientError({
        name: "FirebaseError",
        code: "auth/internal-error",
        message: "Firebase: Error (auth/internal-error).",
      }),
    ).toBe(false);
  });

  it("keeps other FirebaseErrors", () => {
    expect(
      isBenignClientError({
        name: "FirebaseError",
        code: "installations/request-failed",
        message:
          "Installations: Create Installation request failed with error (installations/request-failed).",
      }),
    ).toBe(false);
  });

  it("keeps unrelated UnknownErrors", () => {
    expect(
      isBenignClientError(
        domException("An internal error was encountered.", "UnknownError", 0),
      ),
    ).toBe(false);
  });

  it("keeps a real AbortError that isn't IndexedDB-related", () => {
    // e.g. a genuine fetch abort we'd still want to see — bare name only is
    // benign, but a descriptive non-idb abort message is not matched.
    expect(
      isBenignClientError(domException("The user aborted a request.")),
    ).toBe(false);
  });

  it("keeps unrelated errors", () => {
    expect(
      isBenignClientError(
        domException("Cannot read properties of undefined", "TypeError", 0),
      ),
    ).toBe(false);
  });

  it("keeps unrelated extension API failures", () => {
    expect(
      isBenignClientError(
        new Error("Invalid call to runtime.sendMessage(). Permission denied."),
      ),
    ).toBe(false);
  });

  it("handles null/undefined safely", () => {
    expect(isBenignClientError(null)).toBe(false);
    expect(isBenignClientError(undefined)).toBe(false);
  });

  // "Event `Event` (type=error) captured as promise rejection" — foreign
  // main-world code (extensions) rejecting with a raw DOM Event. Node has a
  // global Event, so these use the real constructor.
  it("drops a bare DOM Event used as a rejection reason", () => {
    expect(isBenignClientError(new Event("error"))).toBe(true);
  });

  it("drops bare DOM Events regardless of type", () => {
    expect(isBenignClientError(new Event("unhandledrejection"))).toBe(true);
  });

  it("keeps ErrorEvents, which carry a real error payload", () => {
    // Node has no ErrorEvent; stub one derived from the real Event so both
    // instanceof checks in the implementation see it.
    class FakeErrorEvent extends Event {
      readonly message: string;
      constructor(type: string, message: string) {
        super(type);
        this.message = message;
      }
    }
    vi.stubGlobal("ErrorEvent", FakeErrorEvent);
    try {
      expect(
        isBenignClientError(new FakeErrorEvent("error", "boom")),
      ).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps an Error whose message merely mentions an Event", () => {
    expect(isBenignClientError(new Error("Event: something failed"))).toBe(
      false,
    );
  });

  // CefSharp embedded-Chromium crawlers (Outlook SafeLinks) reject with a bare
  // string; the id and method name vary per hit.
  it("drops the CefSharp bridge string rejection", () => {
    expect(
      isBenignClientError(
        "Object Not Found Matching Id:2, MethodName:update, ParamCount:4",
      ),
    ).toBe(true);
  });

  it("drops CefSharp bridge noise wrapped in an Error", () => {
    expect(
      isBenignClientError(
        new Error("Object Not Found Matching Id:7, MethodName:getData, ParamCount:1"),
      ),
    ).toBe(true);
  });

  it("keeps other bare-string rejections", () => {
    expect(isBenignClientError("something actually broke")).toBe(false);
  });

  // Firefox iOS content scripts re-encode inline SVGs as data: URIs and
  // reject with a bare string when the load fails inside their context.
  it("drops Firefox iOS's data-URI image-load string rejection", () => {
    expect(
      isBenignClientError(
        "Unable to load image data:image/svg+xml;base64,PHN2ZyB3aWR0aD0iMjQi",
      ),
    ).toBe(true);
  });

  it("keeps image-load failures pointing at a real URL", () => {
    expect(
      isBenignClientError(
        "Unable to load image https://creditodds.com/cards/some-card.png",
      ),
    ).toBe(false);
  });

  // An iOS host browser's (DuckDuckGo) injected scripts calling a native
  // WKWebView reply handler that never answered.
  it("drops WKWebView native-bridge postMessage timeouts", () => {
    expect(
      isBenignClientError(
        new Error("WKWebView API client did not respond to this postMessage"),
      ),
    ).toBe(true);
  });

  it("keeps unrelated postMessage errors", () => {
    expect(
      isBenignClientError(new Error("Failed to execute 'postMessage' on 'Window'")),
    ).toBe(false);
  });

  // DuckDuckGo iOS native bridge rejecting its own injected script's message
  // (UserScriptMessagingError.policyRestriction).
  it("drops DuckDuckGo's native-bridge 'invalid origin' reply", () => {
    expect(isBenignClientError(new Error("invalid origin"))).toBe(true);
  });

  it("keeps longer messages that merely mention an invalid origin", () => {
    expect(
      isBenignClientError(new Error("invalid origin: https://evil.example")),
    ).toBe(false);
  });

  // Firebase popup sign-in losing the race with its own close detector
  // (Chrome iOS); sign-in has already succeeded when this throws.
  it("drops Firebase's popup pending-promise assertion", () => {
    expect(
      isBenignClientError(
        new Error("INTERNAL ASSERTION FAILED: Pending promise was never set"),
      ),
    ).toBe(true);
  });

  it("keeps other Firebase internal assertions", () => {
    expect(
      isBenignClientError(
        new Error("INTERNAL ASSERTION FAILED: Expected a user"),
      ),
    ).toBe(false);
  });

  // An injected script stringifying a React-owned DOM node inside a patched
  // appendChild. Both halves of the message are required.
  it("drops circular-structure errors that walk a React fiber", () => {
    expect(
      isBenignClientError(
        new TypeError(
          "Converting circular structure to JSON\n    --> starting at object with constructor 'HTMLAnchorElement'\n    |     property '__reactFiber$n203s0946xd' -> object with constructor 'rg'\n    --- property 'stateNode' closes the circle",
        ),
      ),
    ).toBe(true);
  });

  it("keeps circular-structure errors from our own data", () => {
    expect(
      isBenignClientError(
        new TypeError(
          "Converting circular structure to JSON\n    --> starting at object with constructor 'Object'\n    --- property 'self' closes the circle",
        ),
      ),
    ).toBe(false);
  });
});

// Builds a minimal Sentry error event carrying the given stack frames.
const eventWithFrames = (
  frames: Array<Record<string, unknown>>,
): Parameters<typeof hasOnlyForeignFrames>[0] => ({
  exception: { values: [{ stacktrace: { frames } }] },
});

describe("hasOnlyForeignFrames", () => {
  // CREDITODDS-JAVASCRIPT-NEXTJS-18: stack overflow from the Google iOS
  // app's in-page translator — one frame, no filename at all.
  it("drops an exception whose only frame has no filename", () => {
    expect(
      hasOnlyForeignFrames(
        eventWithFrames([{ function: "?", lineno: 189, in_app: true }]),
      ),
    ).toBe(true);
  });

  it("drops frames whose filenames are anonymous/native placeholders", () => {
    expect(
      hasOnlyForeignFrames(
        eventWithFrames([
          { filename: "<anonymous>", function: "e" },
          { filename: "[native code]", function: "forEach" },
          { filename: "native", function: "map" },
          { filename: "", function: "?" },
        ]),
      ),
    ).toBe(true);
  });

  it("keeps an exception once any frame names a real script", () => {
    expect(
      hasOnlyForeignFrames(
        eventWithFrames([
          { filename: "<anonymous>", function: "wrapper" },
          {
            filename: "https://creditodds.com/_next/static/chunks/abc123.js",
            function: "handleCardApplyClick",
          },
        ]),
      ),
    ).toBe(false);
  });

  it("keeps a frame resolvable via abs_path alone", () => {
    expect(
      hasOnlyForeignFrames(
        eventWithFrames([
          {
            filename: "<anonymous>",
            abs_path: "https://creditodds.com/_next/static/chunks/abc123.js",
          },
        ]),
      ),
    ).toBe(false);
  });

  it("keeps frame-less events (e.g. bare 'Script error.')", () => {
    expect(hasOnlyForeignFrames(eventWithFrames([]))).toBe(false);
    expect(hasOnlyForeignFrames({ exception: { values: [{}] } })).toBe(false);
    expect(hasOnlyForeignFrames({ exception: { values: [] } })).toBe(false);
  });

  it("handles missing/malformed event shapes safely", () => {
    expect(hasOnlyForeignFrames(null)).toBe(false);
    expect(hasOnlyForeignFrames(undefined)).toBe(false);
    expect(hasOnlyForeignFrames({})).toBe(false);
    expect(hasOnlyForeignFrames({ exception: null })).toBe(false);
    expect(
      hasOnlyForeignFrames({ exception: { values: [null, { stacktrace: null }] } }),
    ).toBe(false);
  });

  it("checks frames across all exception values in a chain", () => {
    expect(
      hasOnlyForeignFrames({
        exception: {
          values: [
            { stacktrace: { frames: [{ filename: "<anonymous>" }] } },
            {
              stacktrace: {
                frames: [
                  {
                    filename:
                      "https://creditodds.com/_next/static/chunks/abc123.js",
                  },
                ],
              },
            },
          ],
        },
      }),
    ).toBe(false);
  });
});

describe("isInjectedDocumentScriptError", () => {
  const documentFrame = (overrides: Record<string, unknown> = {}) => ({
    filename: "app:///news/wells-fargo-attune-discontinued",
    abs_path: "https://creditodds.com/news/wells-fargo-attune-discontinued",
    function: "global code",
    lineno: 1,
    colno: 3,
    in_app: true,
    ...overrides,
  });
  const eventWith = (frames: unknown[]) => ({
    exception: { values: [{ stacktrace: { frames } }] },
  });

  it("drops WebKit 'global code' at the document URL before any script could start", () => {
    // Issue 7729803906: "Can't find variable: _G", line 1 column 3 of the page.
    expect(isInjectedDocumentScriptError(eventWith([documentFrame()]))).toBe(
      true,
    );
  });

  it("keeps document-URL frames past the <!DOCTYPE html> preamble (our inline scripts)", () => {
    expect(
      isInjectedDocumentScriptError(eventWith([documentFrame({ colno: 2100 })])),
    ).toBe(false);
    expect(
      isInjectedDocumentScriptError(eventWith([documentFrame({ colno: 16 })])),
    ).toBe(false);
  });

  it("keeps frames on later lines or without a column", () => {
    expect(
      isInjectedDocumentScriptError(eventWith([documentFrame({ lineno: 5 })])),
    ).toBe(false);
    expect(
      isInjectedDocumentScriptError(
        eventWith([documentFrame({ colno: undefined })]),
      ),
    ).toBe(false);
  });

  it("keeps anything that touches a script we ship", () => {
    expect(
      isInjectedDocumentScriptError(
        eventWith([
          documentFrame({
            filename: "app:///_next/static/chunks/abc123.js",
            abs_path: "https://creditodds.com/_next/static/chunks/abc123.js",
          }),
        ]),
      ),
    ).toBe(false);
    expect(
      isInjectedDocumentScriptError(
        eventWith([
          documentFrame(),
          documentFrame({
            filename: "app:///_next/static/chunks/abc123.js",
            function: "onClick",
            lineno: 1,
            colno: 3,
          }),
        ]),
      ),
    ).toBe(false);
  });

  it("keeps non-'global code' frames and frame-less or foreign-only events", () => {
    expect(
      isInjectedDocumentScriptError(
        eventWith([documentFrame({ function: "handler" })]),
      ),
    ).toBe(false);
    expect(isInjectedDocumentScriptError(eventWith([]))).toBe(false);
    expect(
      isInjectedDocumentScriptError(
        eventWith([documentFrame({ filename: "<anonymous>", abs_path: "" })]),
      ),
    ).toBe(false);
    expect(isInjectedDocumentScriptError(null)).toBe(false);
    expect(isInjectedDocumentScriptError({})).toBe(false);
  });
});

describe("isInjectedDocumentCallbackError", () => {
  const documentFrame = (overrides: Record<string, unknown> = {}) => ({
    filename: "app:///best-card-for/temu",
    abs_path: "https://creditodds.com/best-card-for/temu",
    function: "?",
    lineno: 8,
    colno: 98031,
    in_app: true,
    ...overrides,
  });
  const eventWith = (frames: unknown[]) => ({
    exception: { values: [{ stacktrace: { frames } }] },
  });

  it("drops an injected image-onload fetch attributed to the document", () => {
    // Issue 7760401564: "TypeError: Failed to fetch" from HTMLImageElement.onload.
    expect(
      isInjectedDocumentCallbackError(
        eventWith([
          documentFrame({ function: "HTMLImageElement.onload", colno: 98516 }),
          documentFrame(),
        ]),
      ),
    ).toBe(true);
  });

  it("keeps document stacks made only of top-level or unnamed frames", () => {
    expect(isInjectedDocumentCallbackError(eventWith([documentFrame()]))).toBe(
      false,
    );
    expect(
      isInjectedDocumentCallbackError(
        eventWith([documentFrame({ function: "global code" })]),
      ),
    ).toBe(false);
    expect(
      isInjectedDocumentCallbackError(
        eventWith([documentFrame({ function: undefined })]),
      ),
    ).toBe(false);
  });

  it("keeps anything that touches a script we ship", () => {
    expect(
      isInjectedDocumentCallbackError(
        eventWith([
          documentFrame({ function: "HTMLImageElement.onload" }),
          documentFrame({
            filename: "app:///_next/static/chunks/abc123.js",
            abs_path: "https://creditodds.com/_next/static/chunks/abc123.js",
            function: "loadImage",
          }),
        ]),
      ),
    ).toBe(false);
  });

  it("keeps frame-less, foreign-only, and malformed events", () => {
    expect(isInjectedDocumentCallbackError(eventWith([]))).toBe(false);
    expect(
      isInjectedDocumentCallbackError(
        eventWith([
          documentFrame({
            function: "HTMLImageElement.onload",
            filename: "<anonymous>",
            abs_path: "",
          }),
        ]),
      ),
    ).toBe(false);
    expect(isInjectedDocumentCallbackError(null)).toBe(false);
    expect(isInjectedDocumentCallbackError({})).toBe(false);
  });
});

describe("isOffBundleScriptError", () => {
  const eventWith = (frames: Array<Record<string, unknown>>) => ({
    exception: { values: [{ stacktrace: { frames } }] },
  });
  const ourChunk = {
    filename: "app:///_next/static/chunks/abc123.js",
    function: "handleCardApplyClick",
  };

  // Issue 7804757103: an extension/agent-browser script's TypeError, both
  // frames in a non-bundle .js path after Sentry's app:/// rewrite.
  it("drops a stack that lives entirely in a non-bundle script", () => {
    expect(
      isOffBundleScriptError(
        eventWith([
          { filename: "app:///executors/200.js", function: "E", lineno: 1, colno: 1442 },
          { filename: "app:///executors/200.js", function: "Y", lineno: 1, colno: 761 },
        ]),
      ),
    ).toBe(true);
  });

  it("drops vendor-only script stacks too (accepted scope)", () => {
    expect(
      isOffBundleScriptError(
        eventWith([{ filename: "app:///static/recorder.js?v=1.2.3", function: "t" }]),
      ),
    ).toBe(true);
  });

  it("keeps the stack once any frame is in one of our bundles", () => {
    expect(
      isOffBundleScriptError(
        eventWith([
          { filename: "app:///executors/200.js", function: "Y" },
          ourChunk,
        ]),
      ),
    ).toBe(false);
    expect(isOffBundleScriptError(eventWith([ourChunk]))).toBe(false);
  });

  it("keeps document-URL, anonymous, and filename-less frames", () => {
    expect(
      isOffBundleScriptError(
        eventWith([
          { filename: "app:///best-card-for/discount-tire", function: "HTMLImageElement.onload" },
        ]),
      ),
    ).toBe(false);
    expect(
      isOffBundleScriptError(
        eventWith([
          { filename: "app:///executors/200.js", function: "Y" },
          { filename: "<anonymous>", function: "wrapper" },
        ]),
      ),
    ).toBe(false);
    expect(isOffBundleScriptError(eventWith([{ function: "?" }]))).toBe(false);
  });

  it("keeps frame-less and malformed events", () => {
    expect(isOffBundleScriptError(eventWith([]))).toBe(false);
    expect(isOffBundleScriptError({ exception: { values: [{}] } })).toBe(false);
    expect(isOffBundleScriptError(eventWith([null as unknown as Record<string, unknown>]))).toBe(false);
    expect(isOffBundleScriptError(null)).toBe(false);
    expect(isOffBundleScriptError({})).toBe(false);
  });
});

describe("isBlobWorkerEvalError", () => {
  const blob = {
    filename: "blob:app:///784fd1b8-0eee-4371-8054-e262cbfb200e",
    function: "?",
    lineno: 2,
    colno: 1320381,
  };
  const chunk = { filename: "app:///_next/static/chunks/abc123.js" };
  const workerError = {
    value:
      "Uncaught EvalError: Evaluating a string as JavaScript violates the following " +
      "Content Security Policy directive because 'unsafe-eval' is not an allowed " +
      "source of script: script-src 'self' 'unsafe-inline'",
    mechanism: { synthetic: true },
    stacktrace: { frames: [blob] },
  };
  const eventWith = (frames: unknown[]) => ({
    exception: { values: [{ ...workerError, stacktrace: { frames } }] },
  });

  it("drops the synthetic Chrome CSP error for a single blob worker", () => {
    expect(isBlobWorkerEvalError(eventWith([blob]))).toBe(true);
    const rawBlob = {
      filename: "blob:https://creditodds.com/8d83d919-8fe1-41e1-86a5-5f2e45111cac",
    };
    expect(isBlobWorkerEvalError(eventWith([rawBlob]))).toBe(true);
  });

  it("keeps other blob errors and exceptions with a real Error object", () => {
    for (const override of [
      { value: "Uncaught TypeError: worker failed" },
      { value: "Uncaught EvalError: other error" },
      { mechanism: { synthetic: false } },
    ]) {
      const values = [{ ...workerError, ...override }];
      expect(isBlobWorkerEvalError({ exception: { values } })).toBe(false);
    }
  });

  it("keeps app, document, mixed, and missing stacks", () => {
    for (const frames of [
      [chunk],
      [{ filename: "app:///best-card-for/tire-rack" }],
      [chunk, blob],
      [{ ...blob, abs_path: chunk.filename }],
      [null],
      [],
    ]) {
      expect(isBlobWorkerEvalError(eventWith(frames))).toBe(false);
    }
    const values = [workerError, { stacktrace: { frames: [chunk] } }];
    expect(isBlobWorkerEvalError({ exception: { values } })).toBe(false);
  });
});
