#!/usr/bin/env node

/**
 * Check Card Pages Script
 *
 * Fetches the apply page for each active card that has an apply_link,
 * extracts current terms with an LLM, and creates a PR for human review when
 * changes are detected.
 *
 * Run shape is selected by --phase:
 *   all (default) — fetch + extract in one loop via gpt-4o; what
 *                   workflow_dispatch runs.
 *   fetch         — fetch pages and write one extraction prompt per card to
 *                   .card-page-check-work/, then stop.
 *   finish        — read the answers back from
 *                   .card-page-check-work/extractions.json and do the diffing,
 *                   YAML edits and reporting.
 *
 * The fetch/finish split exists so the nightly run can happen inside a Claude
 * Code session, which answers the prompts itself. That path needs no API key
 * and no CLI token. All three phases share one prompt and one JSON contract.
 *
 * Only processes cards where:
 *   - accepting_applications !== false
 *   - apply_link is set
 *
 * Skip handling: a card that can't be fetched or extracted produces no changes,
 * which at the aggregate level is indistinguishable from a card whose terms are
 * unchanged. "No PR opened" therefore reads as "everything is fine" even when a
 * card hasn't actually been verified in weeks — that is how Fidelity's dead offer
 * page (HTTP 400, browser goto timing out) went unnoticed while its stale $150 SUB
 * stayed published. To close that gap:
 *   - every skip path records into `skippedCards` (see recordSkip)
 *   - consecutive skips per card persist across runs in .github/card-page-check-state.json
 *   - a card skipped SKIP_ALERT_THRESHOLD runs in a row fails the job loudly
 *   - HTTP >= 400 is a hard fetch failure, never scraped as if it were card content
 * Cards in knownBlockedReason() are excluded from the alarm: they are permanent,
 * deliberate skips, so counting them would keep the alarm on forever.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const yaml = require('js-yaml');

const REPO_ROOT = path.join(__dirname, '..');
const CARDS_DIR = path.join(__dirname, '..', 'data', 'cards');
const SUMMARY_FILE = path.join(__dirname, '..', '.card-page-check-summary.md');
// Consecutive-skip counters, committed to main by the workflow so the count
// survives across runs. Lives under .github/ because every push-triggered
// workflow either filters on data/** or (deploy-frontend) ignores it — dropping
// this file anywhere under data/ would fire an Amplify build every night.
const STATE_FILE = path.join(__dirname, '..', '.github', 'card-page-check-state.json');
// Same file, repo-relative — the form `git show origin/main:<path>` needs.
const STATE_FILE_REPO_PATH = '.github/card-page-check-state.json';
// Written only when a card has been skipped too many runs in a row; the workflow
// keys its Slack ping / GitHub issue / red build off this file's existence.
const STALE_REPORT_FILE = path.join(__dirname, '..', '.card-page-check-stale.md');
// A skipped card is silently indistinguishable from a healthy one — no changes
// detected either way. After this many consecutive skips the card is presumed
// rotting (dead URL, permanent bot-block, extractor blind spot) and the run
// fails loudly rather than reporting another quiet green.
const SKIP_ALERT_THRESHOLD = Number(process.env.CARD_PAGE_SKIP_ALERT_THRESHOLD || 3);
// Minimum gap between two requests to the SAME host. Politeness only matters
// per-issuer — chase.com doesn't care that citi.com was hit 1s ago — so the gap
// is enforced per hostname, not as a flat sleep between cards. Extraction
// (~1.5–3s of OpenAI latency) usually covers the window for consecutive
// same-host cards, so in practice this rarely sleeps at all; the old
// unconditional 2s sleep was ~5 min of every nightly run.
const FETCH_DELAY_MS = 2000;
// A page that needed the browser once (JS-rendered offer, bot-blocked simple
// fetch) will need it tomorrow too — the ~30 such cards are the same set every
// night. Remember it in the state file and go browser-first, skipping the
// doomed simple fetch AND the wasted extraction of placeholder HTML. The flag
// ages out so a page that reverts to server-rendered HTML stops paying the
// ~10s browser tax after one month (and a flag set by a one-night transport
// blip doesn't stick forever); on expiry the card re-probes simple-first and
// re-flags itself if still browser-dependent.
const BROWSER_FIRST_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 15000;

// ─── Run phases ──────────────────────────────────────────────────────────────
// 'all' (default) is the original single pass: fetch and extract each card in
// one loop, calling gpt-4o. That is what workflow_dispatch still runs.
//
// 'fetch' and 'finish' split that pass in two so the extraction step can be
// performed by the Claude Code session itself rather than by any API this
// script calls. `fetch` writes one self-contained prompt per card to WORK_DIR;
// the session answers them and writes extractions.json; `finish` reads those
// answers back and does the diffing, YAML edits and reporting exactly as the
// single pass would. No API key and no CLI token are involved on that path —
// the inference happens inside the already-authenticated session.
//
// Everything that must be exact (fetching, change detection, YAML rewriting,
// skip accounting) stays in this script. Only the extraction, which is the
// genuinely model-shaped part, moves out.
const PHASE = (() => {
  const arg = process.argv.find(a => a.startsWith('--phase='));
  const v = (arg ? arg.slice('--phase='.length) : process.env.CARD_PAGE_PHASE || 'all').toLowerCase();
  return v;
})();
const WORK_DIR = path.join(__dirname, '..', '.card-page-check-work');
const PROMPTS_DIR = path.join(WORK_DIR, 'prompts');
const PAGES_DIR = path.join(WORK_DIR, 'pages');
const FETCH_STATE_FILE = path.join(WORK_DIR, 'fetch-state.json');
const EXTRACTIONS_FILE = path.join(WORK_DIR, 'extractions.json');

const PER_CARD_TIMEOUT_MS = Number(process.env.CARD_PAGE_PER_CARD_TIMEOUT_MS || 60000);
// Overall safety net. Widening the browser-retry condition (needsBrowserRetry)
// makes every card whose welcome offer is client-side — most of the ~20 Amex
// cards — pay one extra Playwright fetch (~13s measured) per run, roughly +4 min
// on a run that already took ~14 min. Raised 20 → 30 min so that added work
// doesn't silently truncate coverage.
//
// On the single-pass/CI path this MUST stay comfortably below `timeout-minutes`
// in .github/workflows/check-card-pages.yml (currently 45): the job needs
// headroom after this deadline to write the skip summary and open the PR. If the
// two are equal, GitHub hard-kills the job and the graceful exit path never runs.
//
// The 'fetch' phase gets a larger budget: it runs locally with no job cap, and
// it browser-renders far more pages than the single pass does (see FETCH_PHASE
// note in the card loop), which is slower but removes the need for a second
// extraction round trip. At the measured ~45s/card pace, 90 min ran out of clock
// around card ~121 of 147 and stranded the alphabetical tail (US Bank, Wells
// Fargo, Wyndham) unchecked every run; 150 min covers the full catalog plus the
// network-error retry round with headroom. Still overridable via env.
const SCRIPT_TIMEOUT_MS = Number(
  process.env.CARD_PAGE_SCRIPT_TIMEOUT_MS || (PHASE === 'fetch' ? 150 * 60 * 1000 : 30 * 60 * 1000)
);
// Max stripped page text handed to the extractor. Sized so nav-heavy issuer
// pages still include the card terms — e.g. business.bankofamerica.com leads
// with ~11k chars of menu chrome and the bonus/spend/timeframe land at ~12k–18k.
// Most card pages strip to well under this, so the cap only bites on long pages.
const MAX_CONTENT_CHARS = 18000;

// ─── Timeout helpers ─────────────────────────────────────────────────────────

function withTimeout(promise, ms, label) {
  // The timer must die with the race: a pending 60s per-card timeout otherwise
  // keeps the Node event loop alive after main() returns — the final card's
  // timer alone held every nightly run open ~55s past "Exiting." (run #155).
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms: ${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// A gap between two budget checks longer than this cannot be work: the main
// loop caps a card at PER_CARD_TIMEOUT_MS (60s) plus a FETCH_DELAY_MS host
// wait, and the retry pass adds at most its longest backoff on top. Anything
// beyond that is the machine having been suspended.
const SUSPEND_GAP_MS = Number(process.env.CARD_PAGE_SUSPEND_GAP_MS || 5 * 60 * 1000);

/**
 * The run's time budget, measured in ACTIVE time rather than wall clock.
 *
 * This job runs on a laptop, and a laptop on battery sleeps. Date.now() keeps
 * advancing through sleep while the script does nothing, so a wall-clock
 * deadline gets spent while suspended and the run stops having checked a
 * fraction of the catalog. On 2026-08-10 that meant 76 of 168 cards in a
 * nominal 150 minutes — about 25 minutes of real work stretched across three
 * system sleeps (`pmset -g log` shows a 902-second 'Maintenance Sleep' on
 * battery partway through).
 *
 * So: whenever two consecutive checks are further apart than any amount of work
 * could explain, treat the gap as suspend time and push the deadline out by it.
 * Sleeps observed on this machine run 900s+, comfortably clear of the 5-minute
 * threshold, and a genuinely slow stretch stays inside it and is still charged.
 *
 * Detecting the gap after the fact is deliberate — there is no portable way to
 * ask "were we asleep?", and this needs no OS APIs and no privileges.
 */
function createTimeBudget(totalMs, now = Date.now()) {
  let deadline = now + totalMs;
  let lastTick = now;

  const tick = (at) => {
    const gap = at - lastTick;
    if (gap > SUSPEND_GAP_MS) deadline += gap;
    lastTick = at;
  };

  return {
    // Call once per unit of work. Advances the suspend accounting as a side
    // effect, so callers must not treat it as a pure predicate.
    expired(at = Date.now()) {
      tick(at);
      return at > deadline;
    },
    remainingMs(at = Date.now()) {
      tick(at);
      return Math.max(0, deadline - at);
    },
    suspendAdjustedMs: () => deadline,
  };
}

// ─── YAML helpers ────────────────────────────────────────────────────────────

function replaceYamlField(yamlText, field, newValue) {
  const pattern = new RegExp(`^(${field}:\\s*).*$`, 'm');
  const replacement =
    typeof newValue === 'string' ? `$1"${newValue}"` : `$1${newValue}`;
  if (pattern.test(yamlText)) {
    return yamlText.replace(pattern, replacement);
  }
  // Field not present — append it
  return yamlText.trimEnd() + `\n${field}: ${newValue}\n`;
}

function replaceYamlBlock(yamlText, field, newValue) {
  const blockObj = { [field]: newValue };
  const blockYaml = yaml.dump(blockObj, {
    quotingType: '"',
    forceQuotes: true,
    lineWidth: -1,
    sortKeys: false,
  }).trimEnd();

  const blockPattern = new RegExp(`^${field}:.*(?:\\n(?:  |\\t).*)*`, 'm');
  if (blockPattern.test(yamlText)) {
    return yamlText.replace(blockPattern, blockYaml);
  }
  return yamlText.trimEnd() + '\n' + blockYaml + '\n';
}

// ─── Card loading ─────────────────────────────────────────────────────────────

function loadAllCards() {
  const files = fs.readdirSync(CARDS_DIR).filter(f => f.endsWith('.yaml'));
  const cards = [];
  for (const file of files) {
    try {
      const filepath = path.join(CARDS_DIR, file);
      const content = fs.readFileSync(filepath, 'utf8');
      const data = yaml.load(content);
      if (data && data.slug) {
        cards.push({ slug: data.slug, filepath, data });
      }
    } catch (err) {
      console.warn(`Warning: Could not parse ${file}: ${err.message}`);
    }
  }
  return cards;
}

// Card-page-check fetches whichever URL hosts the headline signup bonus.
// When `special_apply_link` is set in the YAML, the SUB lives there — not on
// the generic apply_link — so we treat it as the source of truth for this
// script. The rewards/benefits check (which reads structural earn rates and
// perks) still uses apply_link; see check-card-rewards-and-benefits.js.
//
// Two escape hatches keep this from checking an unfetchable page while leaving
// the card's user-facing Apply button untouched (the frontend renders
// `special_apply_link || apply_link` as the button href — see CardClient.tsx):
//   1. `page_check_url` (checker-only, never rendered) overrides everything.
//      Use it when the SUB lives on a page the Apply button shouldn't point at —
//      e.g. Rakuten, whose marketing page renders the card inside a cross-origin
//      Imprint iframe that a fetch of apply_link can't see into.
//   2. A `special_apply_link` on a knownBlockedReason() host is skipped in favor
//      of apply_link, so a bot-walled targeted-offer URL doesn't blind the check
//      when the generic page is still scrapeable — e.g. Amazon Prime, whose
//      amazon.com/dp offer page is an interstitial but whose Chase apply_link
//      states the same $150 SUB.
function checkUrlFor(card) {
  const { page_check_url, special_apply_link, apply_link } = card.data;
  if (page_check_url) return page_check_url;
  if (special_apply_link && !knownBlockedReason(special_apply_link)) return special_apply_link;
  return apply_link || special_apply_link;
}

// Hosts that serve SESSION-VARYING welcome offers: the same URL returns a
// different bonus depending on session/cookies/IP, so an automated fetch can
// legitimately render a SMALLER offer than a person sees in a clean browser.
// This is not a parsing problem — there is no strikethrough to catch and the
// fetched HTML contains only the lower number.
//
// Verified 2026-08-05 on Delta SkyMiles Reserve Business: the run's headless
// fetch rendered a flat "Earn 80,000 Bonus Miles after you spend $12,000 ... in
// your first 6 months" and the extractor correctly reported 80,000, while an
// incognito browser on the same URL showed "<s>80,000</s> 125,000 Bonus Miles"
// under a "Special Welcome Offer" header. The check proposed 125,000 → 80,000
// and, because the stored entry had no note, no tier guard applied and the
// downgrade was written straight into the YAML.
//
// Only DECREASES are suspect. A targeted-down session cannot invent a number
// higher than the public offer, so increases still flow through normally.
const SESSION_TARGETED_OFFER_HOSTS = ['americanexpress.com'];

function isSessionTargetedOfferHost(url) {
  if (!url) return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return SESSION_TARGETED_OFFER_HOSTS.some(h => host === h || host.endsWith(`.${h}`));
  } catch {
    return false;
  }
}

function filterCardsForCheck(allCards, slugFilter) {
  let cards = allCards.filter(
    c => c.data.accepting_applications !== false && checkUrlFor(c)
  );
  if (slugFilter) {
    // CARD_SLUG accepts a single slug or a comma-separated list, so a run can be
    // scoped to just the cards a previous run skipped (recovery pass) without
    // re-fetching the whole catalog.
    const wanted = new Set(
      slugFilter.split(',').map(s => s.trim()).filter(Boolean)
    );
    cards = cards.filter(c => wanted.has(c.slug));
    if (cards.length === 0) {
      console.warn(`Warning: No active card with apply_link found for slug "${slugFilter}"`);
    }
  }
  return cards;
}

/**
 * Order cards oldest-verification-first, so a run that does exhaust its budget
 * starves a DIFFERENT slice each time.
 *
 * loadAllCards() returns readdir order, which is stable across runs. Combined
 * with a truncating deadline that made the cut deterministic: the same
 * alphabetical tail was dropped every single time, so those cards were never
 * checked at all rather than checked less often. Sam's Club Mastercard sat at
 * last_ok:null through 12 consecutive runs that way, and Wells Fargo, World of
 * Hyatt and Wyndham were all in the same permanently-unreached block.
 *
 * Sorting by last_ok makes truncation self-correcting: whatever a run drops has
 * the oldest timestamp next time and goes to the front. Never-verified cards
 * lead, since they are the ones with no known-good data at all.
 *
 * Cheap-to-skip cards (known blocks) also sort to the front and stay there,
 * which is harmless — knownBlockedReason() short-circuits before any fetch.
 */
function orderCardsByStaleness(cards, state = {}) {
  return [...cards].sort((a, b) => {
    const aOk = state[a.slug]?.last_ok;
    const bOk = state[b.slug]?.last_ok;
    if (!aOk !== !bOk) return aOk ? 1 : -1;
    if (aOk && bOk) {
      const delta = Date.parse(aOk) - Date.parse(bOk);
      if (delta) return delta;
    }
    // Stable tiebreak so a run is reproducible and two cards never swap places
    // between runs for no reason.
    return a.slug.localeCompare(b.slug);
  });
}

// ─── Page fetching ────────────────────────────────────────────────────────────

function stripHtml(html) {
  return html
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
    .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, '')
    .replace(/<nav\b[^<]*(?:(?!<\/nav>)<[^<]*)*<\/nav>/gi, '')
    .replace(/<header\b[^<]*(?:(?!<\/header>)<[^<]*)*<\/header>/gi, '')
    .replace(/<footer\b[^<]*(?:(?!<\/footer>)<[^<]*)*<\/footer>/gi, '')
    // Mark strikethrough content so the model knows to ignore it.
    // Covers semantic tags, CSS class tokens (strike/strikethrough/strike-through/line-through),
    // and inline `text-decoration: line-through` styles. The class regex requires a token
    // boundary so e.g. Chase's sibling class `strikeThroughFollow` is NOT matched.
    .replace(/<(s|del|strike)\b[^>]*>([\s\S]*?)<\/\1>/gi, ' [STRIKETHROUGH: $2] ')
    .replace(/<(\w+)\b[^>]*\sclass\s*=\s*["']([^"']*\s)?(?:strike|strikethrough|strike-through|line-through)(\s[^"']*)?["'][^>]*>([\s\S]*?)<\/\1>/gi, ' [STRIKETHROUGH: $4] ')
    .replace(/<(\w+)\b[^>]*\sstyle\s*=\s*["'][^"']*\bline-through\b[^"']*["'][^>]*>([\s\S]*?)<\/\1>/gi, ' [STRIKETHROUGH: $2] ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&[a-z#0-9]+;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_CONTENT_CHARS);
}

// Hosts whose bot mitigation reliably defeats headless/CI fetches (verified
// 2026-06-11). PNC (Akamai) resets the connection over HTTP/2 and black-holes
// it over HTTP/1.1 — fails from CI and residential IPs alike, via browser and
// curl. We short-circuit these so the run doesn't spend ~30s/card on guaranteed
// timeouts; they still appear in the end-of-run skip summary so the coverage gap
// stays visible. Maintained manually for now — remove an entry to resume
// automated checks if a site's protection eases.
//
// (The Atmos cards previously listed here moved to scrapeable Bank of America
// apply_links; the alaskaair.com SPA that rendered ~20 chars is no longer used.)
//
// Near-empty is the healthy state — an entry here means a card is permanently
// unverified, so each one needs a measurement behind it, not a hunch. Note what
// a *host* block is and isn't: it must be a failure no fetch mode can get past.
// A page that only defeats Playwright belongs in BROWSER_BLOCKED_HOSTS below,
// which keeps the card checked.
//
// samsclub.com added 2026-08-02, after Sam's Club Mastercard hit 6 consecutive
// skips having never once been verified. The apply_link is NOT stale — it is the
// right page, and an ordinary browser renders the full offer. The site is a
// Next.js shell whose content arrives over a persisted-query GraphQL call, and
// PerimeterX + Akamai gate the request. Measured against
// https://www.samsclub.com/credit:
//   simple fetch (node fetch + UA header)   -> HTTP 200, 75 chars
//   Playwright, this script's exact config  -> HTTP 200, 107 chars
//   curl + full desktop Chrome UA           -> HTTP 200, 326 chars (nav chrome only)
//   the page's own SamsCreditLandingPage
//     GraphQL endpoint, called directly     -> HTTP 200, "Let us know you're not
//                                              a robot" interstitial
//   ordinary (non-automated) Chrome         -> full page, all terms present
//
// DON'T bother trying headed mode — it was measured on 2026-08-02 and does not
// help. The gate is the automation surface, not headlessness: Playwright reports
// navigator.webdriver === true in BOTH headed and headless mode, and all four of
// {bundled Chromium, real Chrome channel} x {headed, headless}, including a
// persistent user profile, returned the same ~1,000-char stub. Same IP and same
// minute, a non-automated Chrome returned 6,292 chars with every offer marker.
// It is also not transient rate-limiting: a single cold request after a 15-minute
// quiet period still came back as the stub.
//
// No URL swap fixes this either: /content/credit-cards, /credit/business,
// m.samsclub.com, apply.syf.com and documents.syf.com were all probed and serve
// either the same shell or a targeted-offer stub, never the card's terms.
//
// So this card has to be verified by hand, in an ordinary browser. Its stored
// values were checked that way on 2026-08-02 (no annual fee, $30 statement
// credit after $30 in club purchases in 30 days, purchase APR 20.15%/28.15%,
// no intro APR) and all four matched. The welcome offer amount is the field that
// rotates, so that is the one to watch. Drop this entry if the bot wall eases.
//
// bankofamerica.com and paypal.com were added on 2026-11-16 (issue #2394). Ten
// Bank of America cards and the PayPal Cashback Mastercard skipped five runs in
// a row with "HTTP 403", every run from 2026-11-06 on, after verifying cleanly
// on 2026-11-04. Measured on 2026-11-15 from the machine the local routine
// runs on:
//   bankofamerica.com, plain fetch -> HTTP 200, ~245k chars of HTML, but it is
//     a client-rendered shell: no offer, APR or fee text, only navigation and
//     a meta description. That is why all ten cards carry browser_first.
//   bankofamerica.com, Playwright with this script's exact launch+context
//     config, and again with Playwright's untouched defaults -> HTTP 403,
//     Akamai "Access Denied" (245 chars)
//   paypal.com, plain fetch -> HTTP 403; Playwright, both configs -> HTTP 403
//   ordinary (non-automated) browser, same IP, same hour -> full page for all
//     eleven
// So no automated path reads these pages, and nothing short of disguising the
// client would. That is not something this job should do; the entry below is
// the honest alternative. Dropping browser_first would be worse than the skip:
// the shell would go to the extractor, come back empty, and read as "no
// changes".
//
// All eleven were verified by hand in an ordinary browser on 2026-11-16.
// Annual fees, welcome offers, earning rates and intro APRs matched the stored
// values on every card. The one drift was Bank of America's standard APR, up
// 0.25 points on all ten cards (a field this job does not compare); the YAML
// was updated in the same change.
//
// The match is on the exact host, so business.bankofamerica.com (Atmos Rewards
// Business) is NOT covered and still fetches and verifies normally.
//
// Cost: these eleven cards now need a manual look, and the stale alarm no
// longer fires for them. The welcome offers on Customized Cash, Unlimited
// Cash, Atmos Ascent and Atmos Summit are the fields that rotate. Drop an
// entry as soon as a Playwright fetch of one of its product pages returns the
// real page again.
const KNOWN_BLOCKED_HOSTS = new Map([
  ['samsclub.com', 'samsclub.com serves a JS-only shell to automated clients and answers direct GraphQL calls with a bot interstitial; headed mode does not help (navigator.webdriver is true either way)'],
  ['bankofamerica.com', 'bankofamerica.com product pages are a client-rendered shell on plain fetch and answer headless Chromium with an Akamai "Access Denied" 403 (since 2026-11-06); verify the page by hand in an ordinary browser'],
  ['paypal.com', 'paypal.com answers both plain fetch and headless Chromium with HTTP 403 (since 2026-11-06); verify the page by hand in an ordinary browser'],
]);

// Hosts that answer headless Chromium with a bot interstitial but serve a plain
// HTTP fetch normally. These are NOT skips: the card is still checked, we just
// never let Playwright near it. Enforced inside fetchWithBrowser() so every
// caller is covered — the simple-fetch fallback, the fetch phase's
// no-offer-language re-fetch, the needsBrowserRetry self-heal, and the iframe
// self-heal alike.
//
// This distinction is load-bearing rather than cosmetic. The interstitial is 153
// chars, comfortably over fetchWithBrowser's 100-char floor, so it does not read
// as a failed fetch: it would REPLACE good simple-fetch content and set the
// card's browser_first flag, which sends every later run straight to Playwright
// and makes the damage permanent.
const BROWSER_BLOCKED_HOSTS = new Map([
  ['amazon.com', 'amazon.com answers headless Chromium with a "Continue shopping" interstitial; its plain fetch usually is fine'],
]);

// Bot-wall pages short enough to look like a stub but long enough to clear the
// 100-char content floor. Without this they were handed to the extractor as
// the card's page, and the skip surfaced as the uninformative "no extraction
// returned for this card".
//
// amazon.com is the live case. By 2026-10-21 its PLAIN fetch had started
// getting the same "Continue shopping" interstitial as headless Chromium
// (3,781 bytes of HTML, 151 chars of text, on every attempt and with two
// different user agents), even though the same URL fetched 64k chars of real
// page in July and verified as recently as 2026-10-18. It comes and goes, so
// amazon.com stays a checkable host. When the wall is up, the card skips with
// a reason that says so (issue #2322), and the stale alarm still fires so a
// human checks it in an ordinary browser.
//
// The length cap keeps a real product page that happens to quote one of these
// phrases from being thrown away.
const BOT_INTERSTITIAL_MAX_CHARS = 2000;
const BOT_INTERSTITIALS = [
  [/click the button below to continue shopping/i, 'Amazon "Continue shopping" bot interstitial'],
];

function botInterstitialReason(text) {
  if (!text || text.length > BOT_INTERSTITIAL_MAX_CHARS) return null;
  const hit = BOT_INTERSTITIALS.find(([re]) => re.test(text));
  return hit ? hit[1] : null;
}

function browserBlockedReason(url) {
  try {
    return BROWSER_BLOCKED_HOSTS.get(new URL(url).hostname.replace(/^www\./, '')) || null;
  } catch {
    return null;
  }
}

// Hosts whose Akamai edge rejects Playwright's bundled headless Chromium but
// serves a real Google Chrome install in headless mode. Pages here skip the
// plain fetch and are rendered by realChromeBrowser() instead of getBrowser().
//
// Added 2026-12-04 (issue #2434): all four PNC cards and both PenFed cards had
// gone unverified since 2026-11-23. Measured on the machine that runs
// `card-page-check-local`, against PNC Cash Rewards and PenFed Pathfinder:
//   curl / node fetch, HTTP/1.1               -> PNC hangs; PenFed HTTP 403
//   curl, HTTP/2                              -> stream reset (INTERNAL_ERROR)
//   bundled Chromium 156 headless, this
//     script's old config (--disable-http2)  -> page.goto timeout after 30s
//   bundled Chromium 156 headless, HTTP/2,
//     with or without a version-matched UA   -> net::ERR_HTTP2_PROTOCOL_ERROR
//   Chrome 158 (channel 'chrome') headless,
//     UA left as "HeadlessChrome"            -> net::ERR_HTTP2_PROTOCOL_ERROR
//   Chrome 158 headless, UA with "Headless"
//     removed                                -> HTTP 200, 8,701 / 7,450 chars
//   same, with --disable-http2               -> HTTP 200 (4,142 / 7,450 chars
//                                                before the networkidle settle)
//   Chrome 158 headed                         -> HTTP 200, same content
// So the gate is the bundled browser's fingerprint plus the "HeadlessChrome"
// UA token, not the IP, the HTTP version, or headlessness itself. Both
// conditions matter: fixing only the UA on the bundled build still fails.
//
// This needs Google Chrome installed. Where it isn't (CI), the launch fails and
// these cards skip with a reason that says so, which is the same outcome they
// had before this list existed.
//
// Added 2026-12-12 (issue #2461): 53.com, etihad.com, kroger.com and ford.com,
// four cards from the #2435 batch plus both Etihad cards, unverified since they
// were added. Same machine, same split:
//   curl, browser UA          -> 53.com HTTP 200 with a 381-char "page you're
//                                trying to access doesn't appear to exist"
//                                page (every 53.com URL, so not a dead link);
//                                etihad.com and kroger.com hang; ford.com 403
//   bundled Chromium headless -> 53.com same error page; etihad.com and
//                                kroger.com net::ERR_HTTP2_PROTOCOL_ERROR;
//                                ford.com Akamai "Access Denied" 403
//   Chrome (channel 'chrome') headless, "Headless" dropped from the UA
//                             -> HTTP 200 and the real product page on all
//                                four (4.6k / 7.0k / 8.5k / 15.2k chars)
const REAL_CHROME_HOSTS = new Set(['pnc.com', 'penfed.org', '53.com', 'etihad.com', 'kroger.com', 'ford.com']);

function needsRealChrome(url) {
  try {
    return REAL_CHROME_HOSTS.has(new URL(url).hostname.replace(/^www\./, ''));
  } catch {
    return false;
  }
}

function knownBlockedReason(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\./, '');
    // pnc.com was listed here until 2026-07-21. The block was written when this
    // job ran in GitHub Actions, and it was really about the runner's datacenter
    // IP, not about pnc.com in general. Now that the check runs locally (see the
    // `card-page-check-local` scheduled task) all four PNC cards fetch fine:
    // 10.5k-12.7k chars of real product page, verified per card before removal.
    // Re-add it if the check ever moves back into CI. Since 2026-12-04 PNC
    // also needs a real Chrome install even locally: see REAL_CHROME_HOSTS.

    // amazon.com was listed here until 2026-07-26, on the theory that the host
    // serves an automation interstitial ("Click the button below to continue
    // shopping") instead of card terms. That attribution was wrong: the
    // interstitial is a *headless Chromium* response, not a host-level block.
    // Measured against the Amazon Store apply_link on 2026-07-26, both modes
    // back to back:
    //   simple fetch (node fetch + UA header) -> HTTP 200, 64,002 chars of real
    //     product page (gift card / upon approval / prequalify / APR / 5% back)
    //   Playwright, this script's exact launch+context config -> HTTP 200,
    //     153 chars: "Click the button below to continue shopping"
    // The earlier "154 chars from a residential IP" re-verification was almost
    // certainly measured through the browser path, which is why the conclusion
    // landed on the host. amazon.com is now handled by browserBlockedReason()
    // instead: fetch it, just never with Playwright.
    //
    // Amazon Prime used to depend on this entry — it carries an amazon.com
    // `special_apply_link`, and checkUrlFor() only skips a special_apply_link
    // when knownBlockedReason() flags its host, so removing the entry would have
    // re-pointed Prime away from its scrapeable Chase page. Prime now carries an
    // explicit `page_check_url` for the Chase page, which wins in checkUrlFor()
    // outright. Any NEW card with an amazon.com special_apply_link needs the
    // same explicit page_check_url — don't rely on a block entry to steer it.
    return KNOWN_BLOCKED_HOSTS.get(host) || null;
  } catch { /* malformed URL — let the normal fetch path handle it */ }
  return null;
}

// known_block is what keeps a permanent, deliberate skip out of the stale alarm,
// so a skip that records it as false re-arms the alarm for a card that is
// working exactly as designed. Only a caller that has actually formed a view of
// the host should assert it; every other skip path derives it from the URL.
//
// This defaulting is centralized here rather than left to each call site because
// the failure is silent: the counter keeps climbing either way, and the alarm
// fires runs later with a reason string that points at whatever skipped last.
// Sam's Club Mastercard filed a stale issue at 12 consecutive skips this way —
// samsclub.com had been in KNOWN_BLOCKED_HOSTS since 2026-08-02, but the
// script-timeout path recorded knownBlock:false for every card it never reached,
// and a run that times out before the S's is now routine.
//
// Derived from the URL rather than carried over from prior state so that
// dropping a host from KNOWN_BLOCKED_HOSTS still clears the flag on the next run.
function resolveKnownBlock(url, opts = {}) {
  if (opts.knownBlock !== undefined) return Boolean(opts.knownBlock);
  return Boolean(knownBlockedReason(url));
}

// Transport-level failures that say nothing about the page itself: the request
// never reached the origin, so the card is unchecked for a reason that may be
// gone seconds later. These are the only skips the retry pass reopens.
//
// Deliberately NOT here: HTTP 4xx/5xx, "content too short", and known blocks.
// Each of those is a real answer about the page, and retrying them would burn
// the deadline while blurring the very signal the stale alarm reads.
const NETWORK_ERROR_PATTERNS = [
  /net::ERR_INTERNET_DISCONNECTED/i,
  /net::ERR_NAME_NOT_RESOLVED/i,
  /net::ERR_NETWORK_CHANGED/i,
  /net::ERR_NETWORK_IO_SUSPENDED/i,
  /net::ERR_CONNECTION_(RESET|REFUSED|CLOSED|ABORTED|FAILED|TIMED_OUT)/i,
  /net::ERR_(ADDRESS_UNREACHABLE|SOCKET_NOT_CONNECTED|EMPTY_RESPONSE|TIMED_OUT)/i,
  /\b(ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ENETDOWN|ENETUNREACH|EHOSTUNREACH)\b/,
  /fetch failed/i,
  /socket hang up/i,
  /network (?:error|timeout)/i,
  // page.goto's own transport timeout, and this script's per-card withTimeout.
  // A page slow enough to blow either is usually a stalled connection rather
  // than a slow renderer, and a retry is cheap next to a false stale alarm.
  /Timeout \d+ms exceeded/i,
  /Timed out after \d+ms/i,
];

function isTransientNetworkError(reason) {
  if (!reason) return false;
  return NETWORK_ERROR_PATTERNS.some(re => re.test(reason));
}

// Settle delays before each retry round. An outage that killed one fetch is
// usually still in progress a second later, so retrying immediately just
// re-records the same failure; these waits give the link time to come back.
// Two rounds covers a multi-minute blip without turning a genuinely offline
// machine into a 90-minute no-op.
const NETWORK_RETRY_BACKOFFS_MS = (
  process.env.CARD_PAGE_NETWORK_RETRY_BACKOFFS_MS
    ? process.env.CARD_PAGE_NETWORK_RETRY_BACKOFFS_MS.split(',').map(Number)
    : [30 * 1000, 120 * 1000]
).filter(ms => Number.isFinite(ms) && ms >= 0);

// A card's dedicated page redirecting UP to a listing/hub — e.g. Amex retiring
// /us/credit-cards/card/green/ and 301-ing it to /us/credit-cards/ with a plain
// HTTP 200 — is how an issuer signals a card that has been pulled or paused. The
// hub renders a full, healthy page about OTHER cards, so the 4xx guard and the
// content-length guard both miss it and the extractor just yields "no data" —
// which is indistinguishable from a flaky fetch and only ever bumps the skip
// counter. Detect the redirect explicitly so a pulled card surfaces as a
// possible discontinuation on the FIRST run, not after the stale threshold.
const PULLED_TO_HUB_MARKER = 'redirected to a listing/hub';

function redirectedToAncestor(requestedUrl, finalUrl) {
  let req, fin;
  try {
    req = new URL(requestedUrl);
    fin = new URL(finalUrl);
  } catch {
    return false;
  }
  // A cross-host redirect (rebrand, acquisition, marketing domain) is a
  // different signal with its own false-positive profile — out of scope here.
  if (req.hostname !== fin.hostname) return false;
  const norm = p => p.replace(/\/+$/, '').toLowerCase();
  const reqPath = norm(req.pathname);
  const finPath = norm(fin.pathname);
  // No real move: trailing-slash or query-only normalization, or same path.
  if (!reqPath || finPath === reqPath) return false;
  // The final path is a strict ancestor of the requested one, at a path-segment
  // boundary — i.e. the deep card page collapsed to a shallower hub. Deeper or
  // sibling redirects (e.g. /green → /green/apply, or a rename to another card)
  // are NOT this signal and pass through untouched.
  return reqPath.startsWith(finPath + '/');
}

function pulledToHubReason(finalUrl) {
  return `${PULLED_TO_HUB_MARKER} (${finalUrl}) — card may no longer be accepting applications; verify the live page and set accepting_applications: false if so`;
}

async function fetchPageContent(url) {
  // Status from the plain fetch, remembered so that if the browser fallback also
  // fails we report the origin's real complaint ("HTTP 400") rather than the
  // downstream symptom ("Timeout 30000ms exceeded").
  let simpleStatus = null;

  // A plain fetch to these hosts 403s or hangs until FETCH_TIMEOUT_MS, so it
  // only costs time. Go straight to the browser that works.
  if (needsRealChrome(url)) {
    console.log('  Host needs real Chrome — skipping simple fetch');
    const content = await fetchWithBrowser(url);
    return content ? { content, usedBrowser: true } : null;
  }

  // Try simple fetch first
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

    const response = await fetch(url, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      redirect: 'follow',
      signal: controller.signal,
    });

    clearTimeout(timer);
    simpleStatus = response.status;

    if (response.ok) {
      // A 200 reached only by redirecting up to a hub is a pulled card, not
      // content — bail before the length check waves the hub page through, and
      // skip the browser fallback (it would just re-follow the same redirect).
      if (response.redirected && redirectedToAncestor(url, response.url)) {
        lastFetchError = pulledToHubReason(response.url);
        console.warn(`  Simple fetch ${PULLED_TO_HUB_MARKER}: ${url} → ${response.url}`);
        return null;
      }
      const contentType = response.headers.get('content-type') || '';
      if (contentType.includes('text/html')) {
        const html = await response.text();
        const stripped = stripHtml(html);
        const interstitial = botInterstitialReason(stripped);
        if (interstitial) {
          lastFetchError = `${interstitial} on plain fetch (${stripped.length} chars); verify the page by hand in an ordinary browser`;
          // A browser-blocked host would only refuse the fallback and overwrite
          // this reason with its own, which describes the browser, not the page.
          if (browserBlockedReason(url)) {
            console.warn(`  Simple fetch got the bot wall (${interstitial}) — skipping`);
            return null;
          }
          console.warn(`  Simple fetch got the bot wall (${interstitial}) — falling back to browser`);
        } else if (stripped.length >= 100) {
          return { content: stripped, usedBrowser: false };
        } else {
          console.warn(`  Simple fetch returned too little content (${stripped.length} chars) — falling back to browser`);
        }
      }
    } else {
      // 403/429 are usually bot mitigation the browser can get past, so still fall
      // through. Other 4xx/5xx mean the page is genuinely gone or broken.
      console.warn(`  Simple fetch returned HTTP ${response.status} — falling back to browser`);
    }
  } catch (err) {
    console.warn(`  Simple fetch failed: ${err.message} — falling back to browser`);
  }

  // Fall back to Playwright for JS-rendered pages
  const content = await fetchWithBrowser(url);
  if (content) return { content, usedBrowser: true };

  if (simpleStatus !== null && simpleStatus >= 400) {
    lastFetchError = `HTTP ${simpleStatus} from origin (browser fallback also failed: ${lastFetchError || 'unknown'})`;
  }
  return null;
}

let _browser = null;

// Reason for the most recent browser-fetch failure, surfaced in the
// end-of-run skip summary so silently-dropped cards stay visible.
let lastFetchError = null;

async function getBrowser() {
  if (!_browser) {
    try {
      const { chromium } = require('playwright');
      // --disable-http2 forces HTTP/1.1. Some issuer WAFs (e.g. pnc.com via
      // Akamai) reset the HTTP/2 connection for datacenter/headless clients,
      // which Chromium surfaces as net::ERR_HTTP2_PROTOCOL_ERROR and aborts the
      // whole page load. HTTP/1.1 sidesteps that reset.
      _browser = await chromium.launch({ headless: true, args: ['--disable-http2'] });
    } catch (err) {
      console.warn(`  Playwright not available: ${err.message}`);
      return null;
    }
  }
  return _browser;
}

// Real Google Chrome, headless, for REAL_CHROME_HOSTS. Kept separate from
// _browser so every other card keeps the bundled build and its
// --disable-http2 flag exactly as before. This browser does not need that
// flag: measured 2026-12-04, real Chrome got both pages over HTTP/1.1 and
// HTTP/2 alike, so it is left at Chrome's defaults.
let _realChrome = null; // { browser, userAgent } once launched, false if launch failed

async function realChromeBrowser() {
  if (_realChrome === null) {
    try {
      const { chromium } = require('playwright');
      const browser = await chromium.launch({ headless: true, channel: 'chrome' });
      // Read the browser's own UA and drop the "Headless" token, so the UA
      // matches the real version and platform instead of a hard-coded guess.
      const probe = await browser.newPage();
      const ua = await probe.evaluate(() => navigator.userAgent);
      await probe.close();
      _realChrome = { browser, userAgent: ua.replace('HeadlessChrome', 'Chrome') };
    } catch (err) {
      console.warn(`  Google Chrome not available: ${err.message.split('\n')[0]}`);
      _realChrome = false;
    }
  }
  return _realChrome || null;
}

async function fetchWithBrowser(url) {
  // Refuse before launching: this host hands headless Chromium an interstitial
  // that is long enough to pass for content. Returning null keeps the caller on
  // whatever the simple fetch produced and, because usedBrowser stays false,
  // leaves the card's browser_first flag unset.
  const browserBlocked = browserBlockedReason(url);
  if (browserBlocked) {
    lastFetchError = `browser fetch not attempted: ${browserBlocked}`;
    console.log(`  Skipping browser fetch: ${browserBlocked}`);
    return null;
  }

  let browser;
  let userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
  if (needsRealChrome(url)) {
    const real = await realChromeBrowser();
    if (!real) {
      lastFetchError = 'this host needs a real Google Chrome install (see REAL_CHROME_HOSTS), and none could be launched';
      return null;
    }
    browser = real.browser;
    userAgent = real.userAgent;
  } else {
    browser = await getBrowser();
    if (!browser) { lastFetchError = 'Playwright unavailable'; return null; }
  }

  let context;
  try {
    context = await browser.newContext({
      userAgent,
      viewport: { width: 1280, height: 800 },
      locale: 'en-US',
    });
    const page = await context.newPage();
    // domcontentloaded fires early and reliably (waitUntil:'load' can hang on
    // ad/tracker-heavy issuer pages). Then give client-rendered content a
    // best-effort settle window via networkidle, capped so pages with
    // long-poll/keepalive connections don't stall the whole goto.
    const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });

    // page.goto resolves for 4xx/5xx — it only rejects on transport errors. Without
    // this guard an issuer's "page moved or deleted" template strips to plenty of
    // text, gets handed to the extractor, yields nulls, and is read as "no changes".
    // A retired offer page then looks exactly like an unchanged one.
    const status = response ? response.status() : 0;
    if (status >= 400) {
      lastFetchError = `HTTP ${status}`;
      console.warn(`  Browser fetch returned HTTP ${status} — treating as fetch failure, not content`);
      await context.close();
      return null;
    }

    // Same pulled-card signal as the simple path: a 200 whose final URL has
    // collapsed up to a listing/hub is a discontinuation, not content.
    const finalUrl = response ? response.url() : url;
    if (redirectedToAncestor(url, finalUrl)) {
      lastFetchError = pulledToHubReason(finalUrl);
      console.warn(`  Browser fetch ${PULLED_TO_HUB_MARKER}: ${url} → ${finalUrl}`);
      await context.close();
      return null;
    }

    await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
    await page.waitForTimeout(3000);
    const html = await page.content();
    await context.close();

    const stripped = stripHtml(html);
    const interstitial = botInterstitialReason(stripped);
    if (interstitial) {
      lastFetchError = `${interstitial} in browser (${stripped.length} chars); verify the page by hand in an ordinary browser`;
      console.warn(`  Browser fetch got the bot wall (${interstitial}) — skipping`);
      return null;
    }
    if (stripped.length < 100) {
      lastFetchError = `content too short (${stripped.length} chars)`;
      console.warn(`  Browser fetch still too short (${stripped.length} chars) — skipping`);
      return null;
    }
    lastFetchError = null;
    console.log(`  Browser fetch succeeded (${stripped.length} chars)`);
    return stripped;
  } catch (err) {
    lastFetchError = err.message.split('\n')[0];
    console.warn(`  Browser fetch error: ${err.message} — skipping`);
    if (context) await context.close().catch(() => {});
    return null;
  }
}

// Self-heal for cards whose terms render inside a cross-origin iframe on their
// marketing page (e.g. Rakuten → rakuten.imprint.co). We store that iframe URL
// in page_check_url, but issuers serve it from a dated campaign slug that
// rotates (cham-july-2026 → …), so the stored URL eventually 404s. When that
// happens, load the parent page and re-derive the current iframe URL at runtime
// — the check keeps verifying across rotations instead of going dark until a
// human bumps the slug. Returns the largest visible cross-origin http(s) iframe
// src, or null if the page has no such frame (the common case — most pages don't
// nest their terms, so this returns null cheaply and the card just skips).
// Timeouts are tighter than fetchWithBrowser so this fits inside the per-card
// budget even after the primary fetch already spent some of it.
async function resolveContentIframe(url) {
  const browser = await getBrowser();
  if (!browser) return null;

  let context;
  try {
    context = await browser.newContext({
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      viewport: { width: 1280, height: 800 },
      locale: 'en-US',
    });
    const page = await context.newPage();
    const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 });
    if (response && response.status() >= 400) { await context.close(); return null; }
    await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(2000);

    // Pick the largest visibly-rendered iframe with a cross-origin http(s) src.
    // The size gate (≥ 400×300) filters out the 0×0 tracking pixels (DoubleClick,
    // analytics) these pages are littered with, leaving the content frame.
    const src = await page.evaluate((parentHref) => {
      let parentHost = '';
      try { parentHost = new URL(parentHref).hostname.replace(/^www\./, ''); } catch { /* ignore */ }
      let best = null, bestArea = 0;
      for (const f of document.querySelectorAll('iframe')) {
        const s = f.src || '';
        if (!/^https?:\/\//i.test(s)) continue;
        let host;
        try { host = new URL(s).hostname.replace(/^www\./, ''); } catch { continue; }
        if (host === parentHost) continue; // same-origin frame is not the swapped-in issuer page
        const area = f.offsetWidth * f.offsetHeight;
        if (area >= 400 * 300 && area > bestArea) { bestArea = area; best = s; }
      }
      return best;
    }, url);

    await context.close();
    return src || null;
  } catch (err) {
    // Non-fatal: the card falls through to its normal skip, but say why so a
    // failed re-derivation isn't indistinguishable from "page has no iframe".
    console.warn(`  Iframe re-derivation failed: ${err.message.split('\n')[0]}`);
    if (context) await context.close().catch(() => {});
    return null;
  }
}

async function closeBrowser() {
  if (_browser) {
    await _browser.close();
    _browser = null;
  }
  if (_realChrome) {
    await _realChrome.browser.close();
  }
  _realChrome = null;
}

// ─── Extraction ───────────────────────────────────────────────────────────────

function buildExtractionPrompt(cardName, bankName, applyLink, pageContent, currentSignupBonus, slug, previousNames) {
  const cur = currentSignupBonus || {};
  const currentContext = `Current YAML values (for unit context — DO NOT copy these, extract fresh from the page):
- signup_bonus.value: ${cur.value ?? 'null'}
- signup_bonus.type: ${cur.type ?? 'null'}
- signup_bonus.spend_requirement: ${cur.spend_requirement ?? 'null'}
- signup_bonus.timeframe_months: ${cur.timeframe_months ?? 'null'}
`;

  // The prompt filename is the card's stable internal slug, which is frozen at
  // creation and never renamed even when the card's public name changes (a
  // rebrand relinks by numeric card_id, keeping the slug and URLs stable). So a
  // slug like `chase-freedom-student` can front a card now named "Chase Freedom
  // Rise". Spell this out so an extractor does not mistake the mismatch for a
  // mislabeled file and skip or second-guess a correct page.
  const prevList = Array.isArray(previousNames) ? previousNames.filter(Boolean) : [];
  const prevNote = prevList.length
    ? ` (previously ${prevList.map(n => `"${n}"`).join(', ')})`
    : '';
  const slugNote = slug
    ? `File slug: ${slug}${prevNote}
This file is named by a stable internal slug that may differ from the card's current name (for example after a rebrand). Extract the card named on the "Card:" line above and at the top of the page; a mismatch between the filename and that name is expected, not a labeling error, so do not skip the card over it.
`
    : '';

  const prompt = `You are extracting credit card terms from a bank's apply page for human review.

Card: ${cardName} (${bankName})
Source URL: ${applyLink}
${slugNote}
${currentContext}
Page content:
${pageContent}

Extract the following fields and return ONLY valid JSON — no markdown fences, no explanation.

{
  "annual_fee": <number or null>,
  "signup_bonus": {
    "value": <number or null>,
    "type": <"points"|"miles"|"cash"|"cashback"|"free_nights" or null>,
    "spend_requirement": <number or null>,
    "timeframe_months": <number or null>,
    "authorized_user_bonus": <number or null>,
    "bonus_note": <string or null>,
    "offer_is_tiered": <true|false or null>
  },
  "apr": {
    "purchase_intro_months": <number or null>,
    "balance_transfer_intro_months": <number or null>
  }
}

Rules:
- annual_fee: the ongoing annual fee, NOT an introductory/$0 first year rate. If the card says "$0 intro annual fee" but $99 after, use 99. Use 0 only if the card truly has no annual fee. null if not stated at all.
- signup_bonus.value: raw number only (e.g. 60000 for "60,000 points", or 3 for "3 free night awards"). null if absent.
- signup_bonus.type: the unit the bonus is denominated in. Use "free_nights" when the bonus is free hotel night awards (e.g. Marriott free night certificates). "cash" and "cashback" both mean a dollar-denominated bonus and are treated as identical — return either. Report the unit the page ACTUALLY advertises today; do not copy the current YAML type if the page contradicts it.
- SIGNUP BONUS SCOPE: All signup_bonus fields refer ONLY to the one-time welcome/new-cardmember offer earned during the initial signup window. NEVER capture recurring/ongoing rewards in any signup_bonus field — including: anniversary bonuses, "each calendar year" bonuses, "every account year" bonuses, annual spend bonuses earned year after year, statement credits that reset annually, or cardmember-anniversary point awards. Those are ongoing benefits, not signup bonuses. If the offer is described with phrases like "each year", "every year", "annually", "each calendar year", "each anniversary", "every account anniversary" → it is NOT a signup bonus and must be excluded from value, spend_requirement, timeframe_months, AND bonus_note.
- TIMEFRAME UNITS: signup_bonus.timeframe_months must be expressed in whole MONTHS, never raw days. Issuer pages often state the window in days (e.g. "within the first 90 days", "in the first 180 days") — convert to months: 90 days → 3, 120 days → 4, 150 days → 5, 180 days → 6, 270 days → 9, 365 days → 12. A welcome-offer window is essentially never longer than ~18 months, so NEVER return a value above 18 — if you computed one, you returned days by mistake and must convert it to months.
- TIERED BONUSES: Many cards have one-time tiered signup bonuses (e.g., "earn 70,000 miles after $3,000 in 6 months, plus an additional 20,000 miles after an additional $2,000 in 6 months", or "3 free nights after $3,000 in 3 months, plus 1 more after $4,000 total in 4 months"). When the welcome offer is tiered, use the HEADLINE-MAX convention:
    - value = the **headline maximum** the issuer markets (e.g. 90000 for "up to 90,000 miles", or 4 for "up to 4 Free Night Awards")
    - spend_requirement = the **TOTAL** spend required to earn the maximum across all tiers (e.g. 5000 = $3,000 + $2,000)
    - timeframe_months = the **longest** window across all tiers (typically the same window throughout, e.g. 6)
    - bonus_note = describes the tier structure in the issuer's own words, and includes the offer end date when present on the page (see BONUS NOTE rule below)
  NEVER return just the first/base tier in value — always return the maximum attainable bonus. Floor-as-value is the OLD convention and is being phased out.
  HEADLINE-MAX APPLIES ONLY TO BOUNDED LADDERS — a fixed number of steps with a maximum the issuer actually prints ("up to 90,000 miles"). See REPEATABLE BONUSES below when a step repeats.
- REPEATABLE / UNCAPPED BONUSES: Some offers pay a base bonus and then repeat a reward every time an additional spend threshold is met (e.g. Capital One Spark Cash Plus: "$2,000 when you spend $30,000 in the first 3 months, plus $2,000 for every $500,000 spent during the first year"). Phrases that signal this: "for every $X spent", "each additional $X", "earnable multiple times", "repeatable", "no limit to how many times".
  These are NOT tiered ladders and headline-max does NOT apply — there is no maximum, so any total you compute is an arbitrary guess about how many repeats to assume. Do not multiply out one repeat, two repeats, or any other number.
    - value = the BASE one-time bonus only (2000, not 4000)
    - spend_requirement = the spend for the BASE bonus only (30000, not 530000)
    - timeframe_months = the window for the BASE bonus only (3, not 12)
    - offer_is_tiered = false (a repeating earn is not an earn tier)
    - bonus_note = do NOT describe the repeating component here. It is an ongoing volume/spend benefit, not welcome-offer structure, and it belongs in the card's benefits array — which the maintainers curate by hand. Leave any existing bonus_note text about the base offer as-is.
  Sanity check: a welcome-offer spend_requirement above ~$50,000 almost always means a repeating threshold was folded into the total. Re-read the page and return the base tier only.
- OFFER IS TIERED: signup_bonus.offer_is_tiered describes the welcome offer AS ADVERTISED ON THE PAGE RIGHT NOW. Judge it from the page alone — ignore anything you know or infer about the card's past offers.
    - true = the live welcome offer has two or more earn steps ("earn X after $A, plus an additional Y after $B").
    - false = the live welcome offer is a single flat bonus with one spend requirement ("earn 100,000 miles when you spend $10,000 in the first 3 months"). A lone authorized-user bonus alongside a flat offer is still false — an AU bonus is not an earn tier.
    - null ONLY when the page states no welcome offer at all, or the wording is too ambiguous to judge.
  This field decides whether a stored tier breakdown is still accurate, so answer it from the live page even when every other field is null.
- BONUS NOTE: Use bonus_note ONLY to describe structural aspects of the one-time welcome offer that the base fields (value/spend_requirement/timeframe_months) cannot express. Allowed cases, with example phrasing:
  - Tiered/multi-step earn (describe each tier so readers see how the max breaks down): "Earn 70,000 miles after $3,000 spend in first 6 months, plus an additional 20,000 miles after an additional $2,000 spend within first 6 months. Offer ends 2026-07-15."
  - Multi-component bonus delivered as separate pieces: "$400 Disney eGift Card upon approval + $200 statement credit after spending $1,000 in first 3 months"
  - Bonus delivered in a non-cash form or with unusual timing: "$150 Amazon Gift Card instantly loaded upon approval"
  - Points + separate cash combo earned alongside the main bonus: "Plus $300 Bilt Cash as a signup bonus"
  When the apply page shows an explicit offer end date (e.g. "Offer ends 07/15/26."), append it to the note in ISO form ("Offer ends 2026-07-15.").

  DO NOT use bonus_note for ANY of the following, even when the apply page mentions them prominently — none of them are welcome-offer structure:
  - Redemption value or marketing restatements of the main bonus (e.g. "$600 toward your next trip", "$3,000 value through Chase Travel", "75,000 points valued at $750")
  - Redemption guidance ("can be redeemed for up to N reward nights", "worth 1.5x on travel through the portal")
  - First-year or limited-time enhanced rewards rates ("6% cash back in choice category for first year", "5x dining for first 6 months") — these are bonus EARN rates, not welcome offers
  - Ongoing benefits, statement credits, annual credits, anniversary perks, or any recurring value — these belong in the card's benefits, never in signup_bonus
  - Rephrasing of the existing value/spend_requirement/timeframe_months in different words
  - Authorized-user bonuses (captured in authorized_user_bonus field — set bonus_note to null when only an AU bonus is the "extra")

  When in doubt, return null. A missing note is cheap; an incorrect note clutters the data and triggers false-positive PR proposals.
- AUTHORIZED USER BONUSES: Do NOT include bonus miles/points earned for adding an authorized user in the "value" field. Only count the primary cardholder's signup bonus from spending. For example, if a card offers "90,000 miles after $4,000 spend + 10,000 miles for adding an authorized user", the value is 90000, NOT 100000. Instead, put the authorized user bonus amount in "authorized_user_bonus" (e.g. 10000). null if no AU bonus.
- CASH vs POINTS: Do NOT combine cash/dollar bonuses with points/miles. If a card offers "50,000 points + $300 cash bonus", the signup_bonus value is 50000 (points only). Cash bonuses are separate from points/miles and must NOT be added to the value field. A $300 cash bonus is NOT 300 points.
- POINTS REDEEMED AS CASH: Some cards earn points that convert to a fixed cash amount (e.g. "15,000 bonus points = $150 when deposited into your Fidelity account"). The points and the dollar amount describe the SAME offer in two different units — they are NOT two stackable bonuses. If the current YAML's signup_bonus.type is "cash" or "cashback", return the DOLLAR value (150), NOT the points count (15000). If the current type is "points" or "miles", return the points count. When unsure which unit the card is denominated in, prefer the value matching the existing type. NEVER return a 5-figure number as the value for a card whose current type is cash/cashback — that is the points figure, not the bonus value.
- INTRO APR: The introductory (promotional) APR is the temporary 0% (or low) APR a card extends to new cardholders. Issuer pages state its length in "months" or "billing cycles" — treat one billing cycle as one month. Extract the LENGTH in months only:
    - apr.purchase_intro_months = the intro APR period for PURCHASES (e.g. "0% intro APR for 21 billing cycles on purchases" → 21).
    - apr.balance_transfer_intro_months = the intro APR period for BALANCE TRANSFERS (e.g. "0% intro APR for 21 billing cycles on balance transfers" → 21).
    - When a single 0% intro period is described as applying to both purchases and balance transfers, use that same value for both fields.
    - These are the INTRO/promotional period ONLY. NEVER put the ongoing/regular APR here — e.g. "16.99%–27.99% variable APR" after the intro ends is the regular APR, not an intro length.
    - Return null (NOT 0) when the card has no intro APR offer or the page doesn't state one. Ignore any intro APR length found inside [STRIKETHROUGH: ...] (expired offer) and use the live value.
- STRIKETHROUGH TEXT: Text wrapped in [STRIKETHROUGH: ...] is struck through on the page and represents old/expired values. Always ignore strikethrough values and use the non-strikethrough value instead.
- Return null for any field you cannot determine with confidence.`;

  return prompt;
}

function parseExtractionJson(text, label) {
  const cleaned = (text || '{}')
    .replace(/^```json?\n?/, '')
    .replace(/\n?```$/, '')
    .trim();
  try {
    return JSON.parse(cleaned);
  } catch (err) {
    console.warn(`  Could not parse ${label} response: ${err.message}`);
    return null;
  }
}

async function extractViaOpenAI(prompt) {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error('OPENAI_API_KEY required');

  const response = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: 'gpt-4o',
      max_tokens: 512,
      messages: [{ role: 'user', content: prompt }],
      response_format: { type: 'json_object' },
    }),
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`OpenAI API error: ${response.status} — ${errText}`);
  }

  const data = await response.json();
  return parseExtractionJson(data.choices[0]?.message?.content, 'OpenAI');
}

async function extractCardTerms(cardName, bankName, applyLink, pageContent, currentSignupBonus) {
  const prompt = buildExtractionPrompt(cardName, bankName, applyLink, pageContent, currentSignupBonus);
  return extractViaOpenAI(prompt);
}

// ─── Change detection ─────────────────────────────────────────────────────────

// True when the extractor returned no signal — every primary field is
// null/undefined. Used to decide whether to retry a simple-fetch result with the
// browser, since JS-rendered pages (e.g. citi.com) return real HTML but with
// empty bonus placeholders that hold nothing to extract.
function isExtractionEmpty(extracted) {
  if (!extracted) return true;
  if (extracted.annual_fee != null) return false;
  const sb = extracted.signup_bonus;
  if (sb && (sb.value != null || sb.spend_requirement != null || sb.timeframe_months != null)) {
    return false;
  }
  return true;
}

// isExtractionEmpty only catches a page that yielded NOTHING. A page can render
// its annual fee server-side and its welcome offer client-side — Amex's Delta
// business pages ship the fee in the HTML and leave "Welcome Offer & Key
// Details … Loading" where the bonus belongs. The fee alone made the extraction
// look non-empty, the browser retry never ran, and the extractor returned
// value: 0 for the placeholder, proposing 90,000 → 0 on a card whose offer had
// not moved (caught in review on PR #1589). value: 0 also slips past the
// "a null never erases a real value" rule, since 0 is not null.
//
// So retry whenever the page gave us no signup-bonus signal for a card that
// stores one. This deliberately does NOT suppress a zero — a card really can
// lose its public offer (see the Amazon Store card, #1579). It only insists we
// look at a fully rendered page before believing it.
function needsBrowserRetry(extracted, currentSignupBonus) {
  if (isExtractionEmpty(extracted)) return true;
  if (!(currentSignupBonus?.value > 0)) return false;
  const proposed = extracted.signup_bonus?.value;
  return proposed == null || proposed === 0;
}

// The extractor occasionally returns the signup-bonus timeframe as a raw DAY
// count instead of months (e.g. "180 days" → 180 rather than 6), which surfaced
// a bogus timeframe_months: 180 on Wyndham Earner Business (#1426). No real
// welcome offer runs longer than ~18 months, so any extracted timeframe above 24
// is a days-as-months misread — convert it to whole months. Applied before the
// diff so the change either disappears (YAML already stores the right month
// count) or surfaces in the correct unit (e.g. a genuine 3 → 6 move) instead of
// as 180.
function normalizeTimeframeMonths(v) {
  if (typeof v === 'number' && v > 24) return Math.round(v / 30);
  return v;
}

// The extraction prompt and the YAML convention spell dollar-denominated
// bonuses differently: the prompt's enum says "cashback", YAML says "cash" (36
// cards). They denote the same unit, so collapse them to one canonical form
// before comparing — otherwise every cash-back card would propose a phantom
// cash → cashback change on every run. The remaining values (points, miles,
// free_nights) are shared by both vocabularies and pass through untouched.
const BONUS_TYPE_ALIASES = { cashback: 'cash' };

function normalizeBonusType(type) {
  if (type == null) return null;
  const t = String(type).trim().toLowerCase();
  if (!t) return null;
  return BONUS_TYPE_ALIASES[t] ?? t;
}

// A bonus for adding an employee card or authorized user is a supplementary
// component of the welcome offer, not a spend tier — you unlock it by adding a
// person, not by spending more. It still reads as "10,000 additional miles",
// which is exactly the phrasing the tier regex hunts for, so these clauses are
// removed before any tier reasoning runs.
//
// Missing this deleted live data: United Business and United Club Business both
// store "Plus 2,000 Premier qualifying points ..., and 10,000 additional miles
// for adding an employee card in the first 3 months". Chase advertises no spend
// tiers on either, so the extractor correctly reported offer_is_tiered:false,
// the note matched the tier regex on its employee-card clause, and the
// retirement branch proposed erasing both notes (#1830, closed 2026-07-30).
// The offers were unchanged; merging would have understated each card by 10,000
// miles and 2,000 PQP.
//
// Clause-scoped (stops at , ; .) so only the add-a-card phrase is dropped and a
// genuine tier in the same note still counts. "additional" does not trip \badd\b.
const ADD_CARD_BONUS_CLAUSE_RE =
  /[^,;.]*\b(?:for|after|when|upon)\s+(?:you\s+)?add(?:ing)?\b[^,;.]*?\b(?:employee|authorized\s+user|\bAU\b|additional\s+card)[^,;.]*/gi;

function stripAddCardBonusClauses(noteText) {
  return (noteText || '').replace(ADD_CARD_BONUS_CLAUSE_RE, ' ');
}

// A tiered note carries the tier amounts it describes ("70,000 miles ... an
// additional 20,000 miles"). Pull them out so the tier-collapse guard can
// insist that a proposed downgrade actually LANDS on one of them. Only counts
// followed by a reward unit qualify — spend figures ("$3,000 on purchases")
// never sit next to points/miles/nights, so they don't leak in.
function tierAmountsInNote(noteText) {
  const matches = noteText.matchAll(
    /(\d[\d,]{2,})\s+(?:\w+\s+){0,4}(?:points|miles|nights|free\s+nights?)/gi
  );
  return [...matches].map(m => Number(m[1].replace(/,/g, '')));
}

// The script writes "Offer ends YYYY-MM-DD." into notes when the apply page
// states an end date (see the extraction prompt). Read it back: once that date
// has passed, the note is a description of a DEAD offer and has no authority
// over what the live page says today.
function noteOfferHasExpired(noteText, now) {
  const m = noteText.match(/Offer ends (\d{4})-(\d{2})-(\d{2})/i);
  if (!m) return false;
  const end = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return today > end;
}

// `suppressions` is an out-param: every guard that swallows a change appends a
// record so the run can report what it chose not to show. A silent suppressor is
// indistinguishable from a correct one.
// True when the fetched page actually rendered a new-cardmember welcome OFFER
// BODY. JS/API-gated offer pages (consumer Amex Delta/Marriott — verified
// 2026-07-09 that the offer is absent even after a full ~14s browser render)
// yield only earn-rate copy ("Earn 3X Miles"), so the extractor echoes the stored
// value and defaults offer_is_tiered:false. Trusting that "flat" reading would
// delete a live tiered note (#1598).
//
// Keyed on the offer's spend-requirement language ("after you spend $X",
// "after $N ...") ANCHORED to a new-account window phrase nearby ("in your first
// 3 months", "within the first 90 days", "of account opening", "of Card
// Membership"). Spend language alone is NOT enough: ongoing BENEFITS use the same
// construction — Marriott Bevy's "Free Night Award after spending $15,000 ... in
// a calendar year" and Brilliant's "Each calendar year after spending $60,000"
// defeated the spend-only gate and re-deleted live tiered notes (#1613). Only a
// welcome offer ties the spend to the account's first N months/days, so require
// that anchor within ±150 chars of the spend match.
//
// Header labels like "Welcome Offer" are deliberately NOT used: Amex ships that
// header with a "Loading" body (Delta Gold Business, #1590), so it's present even
// when the offer isn't. The window phrase alone is also not enough — intro-APR
// copy says "for the first 15 months" with no spend language. Unknown input (no
// pageContent, e.g. unit tests) is treated as present so callers without it keep
// their prior behavior.
function pageShowsSignupOffer(pageContent) {
  if (pageContent == null) return true;
  // "after you use your new Card to make $X" is Amex's Marriott offer wording —
  // the plain (?:you )?(make) alternative misses it because of the intervening
  // "use your new Card to".
  const spendRe = /\bafter (?:you )?(?:spend|spending|make|making)\b|\bafter you use your new card\b|\bafter \$\s?[\d,]+/gi;
  const windowRe = /\bfirst\s+(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s+(?:months?|days?)\b|\baccount opening\b|\bcard membership\b|\bopening your account\b/i;
  let m;
  while ((m = spendRe.exec(pageContent)) !== null) {
    const start = Math.max(0, m.index - 150);
    const end = Math.min(pageContent.length, m.index + m[0].length + 150);
    if (windowRe.test(pageContent.slice(start, end))) return true;
  }
  return false;
}

// True when a plain fetch returned the offer copy with its dollar amounts left
// blank: "Earn $ cash back bonus after spending $ on purchases in the first
// months of account opening". The numbers are filled in client-side, so the
// sentence is all there except the part that matters. pageShowsSignupOffer()
// accepts it (spend verb + "account opening"), which skipped the browser
// re-fetch, and the extractor had nothing to read. Citi Double Cash went
// unverified that way from 2026-12-07 (issue #2461).
//
// Anchored to offer wording ("earn $", "after you spend $") rather than any
// bare "$", because calculators print "$ $2,200" and "earn $ 396" with spacing
// that is not a blank. The lookahead allows whitespace before the digit for the
// same reason: Citi also prints "after $ 500".
function offerAmountsBlank(pageContent) {
  if (pageContent == null) return false;
  return /\b(?:earn|after (?:you )?(?:spend|spending|make|making))\s+\$(?!\s*\d)/i.test(pageContent);
}

function detectChanges(card, extracted, now = new Date(), suppressions = [], pageContent = null) {
  if (!extracted) return [];

  const current = card.data;
  const changes = [];
  const ignoreFields = new Set(current.check_ignore || []);

  // annual_fee
  if (extracted.annual_fee !== null && extracted.annual_fee !== undefined) {
    const cur = current.annual_fee ?? null;

    // Defensive: cards with a first-year fee waiver (annual_fee_intro) render the
    // ongoing fee client-side, so the stripped page text frequently shows only the
    // waived "$0 first year" figure. The extractor then returns that waiver value
    // as the annual fee, proposing a phantom drop from the ongoing fee to the
    // intro value (Citi AAdvantage: ongoing $99, extracted 0 = the 12-month
    // waiver — rejected on #1413/#1416/#1426/#1434). When the extracted value
    // equals the card's known annual_fee_intro waiver value and differs from the
    // ongoing fee, it's the waiver misread, not a real fee change — skip it.
    const introWaiver = current.annual_fee_intro?.value;
    const isIntroWaiverMisread =
      introWaiver !== null && introWaiver !== undefined &&
      extracted.annual_fee === introWaiver &&
      cur !== introWaiver;
    if (isIntroWaiverMisread) {
      console.log(
        `  Ignoring annual_fee change ${cur} → ${extracted.annual_fee}: matches the first-year annual_fee_intro waiver ($${introWaiver}), not the ongoing fee`
      );
    }

    if (
      cur !== null &&
      extracted.annual_fee !== cur &&
      !isIntroWaiverMisread &&
      !ignoreFields.has('annual_fee')
    ) {
      changes.push({ field: 'annual_fee', old_value: cur, new_value: extracted.annual_fee });
    }
  }

  // signup_bonus ADDITION — the card stores no signup_bonus block at all and the
  // live page advertises a welcome offer. Handled on its own path because every
  // guard in the update block below compares against a stored value that does not
  // exist here.
  //
  // Until now the diff required `current.signup_bonus`, so a card that had never
  // carried an offer could never gain one: a genuinely new SUB stayed invisible on
  // every run, not just one. Three cards were sitting in that blind spot when this
  // was found (Marriott Bonvoy Bold's 60,000-point offer, Chase Freedom Student's
  // $25 autopay credit, Bilt Blue's $100 Bilt Cash). Same false-negative class as
  // the signup_bonus.type that went undiffed until #1711 — a check that cannot
  // report a field is worse than one that reports it noisily, because the silence
  // looks identical to "nothing changed".
  //
  // The APR block below keeps its equivalent gate deliberately: intro-APR wording
  // is easy to misparse, so inventing an offer there is a live risk. A welcome
  // offer is stated plainly on the page, and two conditions keep this honest:
  //   - the page must actually render a welcome-offer BODY (pageShowsSignupOffer),
  //     so a JS-gated page that returned placeholders cannot manufacture a block;
  //   - the extracted value must be a positive number. Per the YAML convention a
  //     card with no public offer omits signup_bonus entirely, and a gated offer is
  //     value: 0 on a card that ALREADY stores the block (#1579) — neither of those
  //     is an addition, so a null or 0 here means "still no offer".
  //
  // KNOWN BLIND SPOT: pageShowsSignupOffer keys on spend language ("after you spend
  // $X") anchored to a new-account window, so a welcome offer with NO spend
  // requirement is invisible to it — Chase Freedom Rise's "$25 for enrolling in
  // automatic payments in the first 3 months" reads as no offer at all. Loosening
  // the gate is not the fix: it is the same function the tier guards rely on, and
  // the header-label alternatives it deliberately rejects (Amex ships "Welcome
  // Offer" above a "Loading" body, #1590) would make it lie in the other direction.
  // Spend-free welcome offers stay a manual catch. Freedom Rise's $25 is already
  // stored as a one_time benefit, which is the other reasonable home for them.
  if (extracted.signup_bonus && !current.signup_bonus) {
    const sb = extracted.signup_bonus;
    if (sb.timeframe_months != null) {
      sb.timeframe_months = normalizeTimeframeMonths(sb.timeframe_months);
    }
    const type = normalizeBonusType(sb.type);

    if (
      typeof sb.value === 'number' &&
      sb.value > 0 &&
      type != null &&
      pageShowsSignupOffer(pageContent) &&
      !ignoreFields.has('signup_bonus')
    ) {
      // An authorized-user bonus becomes the templated note, matching the update
      // path; otherwise fall back to the extractor's own bonus_note.
      const note =
        sb.authorized_user_bonus != null
          ? `Plus ${sb.authorized_user_bonus.toLocaleString()} bonus ${type} for adding an authorized user`
          : sb.bonus_note;

      const additions = [
        ['value', sb.value],
        ['type', type],
        ['spend_requirement', sb.spend_requirement],
        ['timeframe_months', sb.timeframe_months],
        ['note', note],
      ];
      for (const [key, value] of additions) {
        const field = `signup_bonus.${key}`;
        if (value === null || value === undefined || ignoreFields.has(field)) continue;
        changes.push({ field, old_value: null, new_value: value });
      }
    }
  }

  // signup_bonus subfields — only compare if the card already has a signup_bonus
  if (extracted.signup_bonus && current.signup_bonus) {
    const sb = extracted.signup_bonus;
    const cur = current.signup_bonus;

    // Convert a days-as-months misread before any comparison (see helper above).
    if (sb.timeframe_months != null) {
      sb.timeframe_months = normalizeTimeframeMonths(sb.timeframe_months);
    }

    // Defensive: when the extractor reports both a value change and an
    // authorized_user_bonus, and the value delta is exactly the AU bonus, the
    // page's headline is bundling the AU bonus into the displayed total (e.g.
    // Chase's United Gateway shows "40,000 bonus miles" = 30k base + 10k AU).
    // Skip the value change — the AU split is already captured in
    // signup_bonus.note.
    const skipValueAsBundledAU =
      sb.value != null &&
      cur.value != null &&
      sb.authorized_user_bonus != null &&
      sb.authorized_user_bonus > 0 &&
      sb.value - cur.value === sb.authorized_user_bonus;

    if (skipValueAsBundledAU) {
      console.log(
        `  Ignoring value change ${cur.value} → ${sb.value}: matches base + authorized_user_bonus (${sb.authorized_user_bonus})`
      );
    }

    // Defensive: points-redeemed-as-cash cards (e.g. Fidelity Rewards Visa: "15,000
    // points = $150 deposited into your Fidelity account") show both a points count
    // and a dollar figure for the SAME offer. The extractor has a recurring habit
    // of returning the points count as the new value, which would imply a 100x cash
    // SUB jump. When the card's existing type is cash/cashback and the proposed
    // value is ≥10x the current value, treat it as a points/cash confusion and
    // skip. This pattern has been reverted at least twice (commits 65aecd16,
    // c35d52cb) before this guard landed.
    const cashType = cur.type === 'cash' || cur.type === 'cashback';
    const skipValueAsPointsConfusion =
      cashType &&
      sb.value != null &&
      cur.value != null &&
      cur.value > 0 &&
      sb.value >= cur.value * 10;

    if (skipValueAsPointsConfusion) {
      console.log(
        `  Ignoring value change ${cur.value} → ${sb.value}: likely points-redeemed-as-cash misparse (current type=${cur.type}, ratio ${(sb.value / cur.value).toFixed(0)}x)`
      );
    }

    // Defensive: tiered welcome offers under the headline-max convention
    // (e.g. Amex Delta Gold: value=90,000 with note "Earn 70,000 ... plus
    // additional 20,000"). YAML stores the MAX in value/spend_requirement/
    // timeframe_months and the tier breakdown in note. The extractor misparses
    // these in two recurring ways, both of which we suppress:
    //
    //   1. TIER COLLAPSE — returns only the FIRST/BASE tier (e.g. 70,000),
    //      which looks like a phantom value downgrade (proposed value < cur).
    //   2. OVERLAPPING-SPEND DOUBLE-COUNT — sums tier spend steps that overlap
    //      in time, inflating spend_requirement above the stored max. The
    //      World of Hyatt offer is the canonical case: "30,000 points after
    //      $3,000 in 3 months, plus up to 30,000 more by earning 2x on up to
    //      $15,000 in the first 6 months." The $3,000 step is *nested inside*
    //      the $15,000 / 6-month window, so the true total to max the bonus is
    //      $15,000 — but the extractor adds $3,000 + $15,000 = $18,000 and
    //      re-proposes spend_requirement 15000 → 18000 every run (rejected on
    //      #1365, #1376).
    //
    // We detect a tiered note via the "additional N" / "N additional" phrasing
    // OR the equivalent "more N" / "N more" phrasing (Chase uses "30,000 more
    // Bonus Points"), with up to 4 filler words (e.g. "bonus", a brand name
    // like "Marriott Bonvoy bonus") between the count and the unit. When the
    // note is tiered, we skip the whole signup_bonus block for the run if the
    // proposed value drops below the stored max (tier collapse) OR the proposed
    // spend_requirement rises above it (overlapping-window double-count).
    // Note: pre-2026-06-04 the convention was inverted (floor-as-value) and
    // this guard skipped value INCREASES instead. See PR #1358 / memory
    // feedback_tiered_sub_convention for the convention change.
    //
    // Both suppressions trust the stored note to describe the LIVE offer. When
    // an issuer replaces a tiered offer with a smaller flat one, that trust is
    // misplaced and the guard silently swallows a real change on every run
    // (Capital One Venture Business: tiered 75k+75k retired, replaced by a flat
    // 100,000 / $10,000 / 3 months — suppressed because 100000 < 150000). Two
    // narrowings keep the guard honest:
    //
    //   a. An expired "Offer ends" date in the note disarms it entirely.
    //   b. Tier collapse requires the proposed value to actually EQUAL one of
    //      the tier amounts the note names. A base-tier misparse returns a
    //      number that is written in the note (70,000 / 30,000 / 75,000); a
    //      replacement offer returns one that isn't.
    //   c. The LIVE PAGE OVERRULES THE NOTE. (a) and (b) are still note-derived,
    //      so they can't see a replacement offer that carries no end date and
    //      happens to land on a named tier — e.g. Hyatt's tiered 30k+30k
    //      collapsing to a flat 30,000 is, by value alone, indistinguishable
    //      from the base-tier misparse this guard exists to suppress. Only the
    //      page can settle it, so the extractor reports offer_is_tiered for the
    //      offer as advertised today. When it says false, the stored breakdown
    //      describes a dead offer: surface the change and retire the note.
    //      When it can't tell (null), fall back to the note heuristics.
    //
    // Ordering matters: a suppression that fires forever is invisible, so every
    // skip is recorded in `suppressions` and reported at the end of the run.
    const noteText = cur.note || '';
    // Tier reasoning reads the note WITHOUT its add-an-employee-card / AU
    // clauses: those are extra components, not spend tiers, and their "N
    // additional miles" phrasing otherwise reads as a tier breakdown.
    // noteOfferHasExpired keeps the full text — the "Offer ends" date can sit
    // anywhere in the note, including inside a stripped clause.
    const tierNoteText = stripAddCardBonusClauses(noteText);
    const tieredAdditionalMatch =
      tierNoteText.match(/(\d[\d,]*)\s+(?:additional|more)\s+(?:\w+\s+){0,4}(?:points|miles|nights|free\s+night)/i) ||
      tierNoteText.match(/(?:additional|more)\s+(\d[\d,]*)\s+(?:\w+\s+){0,4}(?:points|miles|nights|free\s+night)/i);
    // offer_is_tiered:false is only trustworthy when the page actually rendered
    // the welcome offer. On JS-gated pages the extractor echoes the stored value
    // and defaults offer_is_tiered:false; treating that as "flat" would disarm the
    // tier guards below AND delete a live tiered note (the 4 Amex cards on #1598).
    // Require a rendered offer before believing the offer went flat.
    const pageSaysFlat = sb.offer_is_tiered === false && pageShowsSignupOffer(pageContent);
    const noteDescribesTiered =
      !!tieredAdditionalMatch && !noteOfferHasExpired(noteText, now) && !pageSaysFlat;

    const tierCollapse =
      noteDescribesTiered &&
      sb.value != null &&
      cur.value != null &&
      sb.value < cur.value &&
      // Same stripped text: an add-a-card amount must not count as a tier the
      // proposed value is allowed to land on.
      tierAmountsInNote(tierNoteText).includes(sb.value);

    const spendOvercount =
      noteDescribesTiered &&
      sb.spend_requirement != null &&
      cur.spend_requirement != null &&
      sb.spend_requirement > cur.spend_requirement;

    // A bonus DECREASE on a session-targeted host is unfalsifiable from the
    // fetched text alone: the page really did say the smaller number to this
    // client. Hold the stored value and make a human confirm in a clean browser
    // rather than writing a possibly-targeted downgrade into production.
    //
    // Unlike the tier guards this one cannot self-disarm — the evidence it would
    // need is not in the page. That is a deliberate trade: the suppression is
    // reported at the end of every run, so a genuine Amex reduction shows up as
    // a standing line item to apply by hand, whereas a silent downgrade reaches
    // the live site and only gets caught if somebody happens to look.
    const offerVariantDowngrade =
      isSessionTargetedOfferHost(checkUrlFor(card)) &&
      sb.value != null &&
      cur.value != null &&
      sb.value < cur.value;

    const skipAsTieredBonus = tierCollapse || spendOvercount || offerVariantDowngrade;

    if (offerVariantDowngrade) {
      const reason =
        `proposed value ${cur.value} → ${sb.value} is a DECREASE on a host that serves ` +
        `session-targeted offers — the fetch may have been shown a smaller variant than ` +
        `the public one. Verify in a clean/incognito browser and apply by hand if real.`;
      console.log(`  Ignoring signup_bonus changes: ${reason}`);
      suppressions.push({
        card_name: current.name,
        guard: 'offer-variant-downgrade',
        reason,
        url: checkUrlFor(card),
      });
    } else if (skipAsTieredBonus) {
      const reason = tierCollapse
        ? `proposed value ${cur.value} → ${sb.value} looks like a base-tier-only misparse`
        : `proposed spend_requirement ${cur.spend_requirement} → ${sb.spend_requirement} looks like an overlapping-window double-count`;
      console.log(
        `  Ignoring signup_bonus changes: current note describes a tiered offer (${tieredAdditionalMatch[1]}) — ${reason}`
      );
      suppressions.push({
        card_name: current.name,
        guard: tierCollapse ? 'tier-collapse' : 'spend-overcount',
        reason,
        // Recorded so a human can tell a stable, correct suppression from one
        // that has quietly outlived the offer it was written for.
        page_says_tiered: sb.offer_is_tiered ?? 'unknown',
        note: noteText,
      });
    }

    for (const key of ['value', 'spend_requirement', 'timeframe_months']) {
      if (skipAsTieredBonus) continue;
      if (key === 'value' && (skipValueAsBundledAU || skipValueAsPointsConfusion)) continue;
      if (sb[key] !== null && sb[key] !== undefined && cur[key] !== undefined) {
        const field = `signup_bonus.${key}`;
        if (sb[key] !== cur[key] && !ignoreFields.has(field)) {
          changes.push({
            field,
            old_value: cur[key],
            new_value: sb[key],
          });
        }
      }
    }

    // signup_bonus.type — the unit the bonus is denominated in. Left undiffed
    // until now, silently: a bonus converting from cashback to points, or from
    // free nights to points, never surfaced in a check PR. That silence was
    // half-deliberate (a naive diff proposes cash → cashback on all 36 cash-back
    // cards, forever, because the prompt's enum and the YAML convention spell
    // the same unit differently) but it was never written down, and it
    // suppressed real changes along with the phantom ones. normalizeBonusType
    // collapses the cash/cashback pair so only genuine unit switches survive.
    //
    // Unit switches are not hypothetical — Marriott Bonvoy Boundless moved from
    // free nights to points, and card-wire carries a purpose-built guard for
    // that exact transition (apps/api/src/handlers/update-cards-github.js).
    //
    // The unit is load-bearing in three places downstream, which is what made
    // the silence expensive: card_wire stamps every signup_bonus_value row with
    // it and refuses to diff across units (so a stale type lets it compare
    // "3" free nights against "125,000" points as a numeric jump), /compare
    // reads cash/cashback as dollars and everything else as points, and
    // cardDisplayUtils suppresses the dollar estimate for free_nights.
    //
    // Guards, mirroring the rest of this block:
    //   - the page must actually render an offer, so a JS-gated page can't flip
    //     a card's unit off an echoed or guessed currency (same gate as
    //     pageSaysFlat above)
    //   - a concrete extracted value is required, as further evidence the
    //     extractor read a real offer instead of inferring a currency from the
    //     card's branding
    //   - a run suppressed as tiered skips type too: if the offer parse isn't
    //     trusted enough to move value, it isn't trusted to rewrite the unit
    //
    // Known ambiguity: the Avios trio (British Airways / Iberia / Aer Lingus)
    // stores "miles" while the issuer pages say "Avios", so the extractor can
    // land on either side of points/miles. That surfaces as a reviewable row in
    // the PR, not an auto-merge; add `signup_bonus.type` to a card's
    // check_ignore if one proves recurring.
    const proposedType = normalizeBonusType(sb.type);
    if (
      !skipAsTieredBonus &&
      proposedType !== null &&
      sb.value != null &&
      cur.type != null &&
      proposedType !== normalizeBonusType(cur.type) &&
      pageShowsSignupOffer(pageContent) &&
      !ignoreFields.has('signup_bonus.type')
    ) {
      changes.push({
        field: 'signup_bonus.type',
        old_value: cur.type,
        // Canonical spelling, so an extractor "cashback" never lands in YAML
        // beside the 36 cards that say "cash".
        new_value: proposedType,
      });
    }

    // Authorized user bonus → generate templated note if detected and card has none.
    // Takes priority over bonus_note when both are present — templated text is more
    // predictable than the extractor's free-form description.
    if (sb.authorized_user_bonus != null && !cur.note) {
      const bonusType = cur.type || 'points';
      const note = `Plus ${sb.authorized_user_bonus.toLocaleString()} bonus ${bonusType} for adding an authorized user`;
      changes.push({
        field: 'signup_bonus.note',
        old_value: null,
        new_value: note,
      });
    } else if (sb.bonus_note) {
      // Only propose a note change when signup_bonus.value also changed in
      // this run. Applies to both adding a new note and updating an existing
      // one. Without this gate the extractor reliably manufactures boilerplate notes
      // on cards whose SUB hasn't moved — "Welcome offers vary…", "$N cash
      // redemption value", or text lifted from a benefit on the same page
      // (e.g. Fidelity's Global Entry credit) — and each one becomes a
      // recurring PR proposal even though the prompt forbids it. A missed
      // legitimate note edit is cheap; the false-positive churn is not.
      const valueChanged = changes.some(c => c.field === 'signup_bonus.value');

      if (!cur.note && valueChanged) {
        changes.push({
          field: 'signup_bonus.note',
          old_value: null,
          new_value: sb.bonus_note,
        });
      } else if (cur.note && cur.note !== sb.bonus_note && valueChanged) {
        changes.push({
          field: 'signup_bonus.note',
          old_value: cur.note,
          new_value: sb.bonus_note,
        });
      }
    }

    // Retire a tier breakdown the live page no longer advertises. Without this
    // the note outlives the offer it describes and re-arms the guard against
    // the NEXT change (the Venture Business note had to be deleted by hand).
    // Only fires when nothing above already proposed a note — the extractor's
    // own bonus_note, when it supplies one, is the better replacement.
    const noteAlreadyProposed = changes.some(c => c.field === 'signup_bonus.note');
    if (
      pageSaysFlat &&
      !!tieredAdditionalMatch &&
      !noteAlreadyProposed &&
      !ignoreFields.has('signup_bonus.note')
    ) {
      changes.push({ field: 'signup_bonus.note', old_value: cur.note, new_value: null });
    }
  }

  // Intro APR period length (months). Only diff a card that ALREADY stores an
  // intro months value for that line — so we never invent an intro offer for a
  // card without one, and never overwrite a real number with a null returned
  // for page wording the extractor can't parse. The regular APR
  // (apr.regular.min/max) is intentionally not compared here: it drifts with
  // the prime rate and would generate constant false-positive PRs.
  if (extracted.apr && current.apr) {
    const introFields = [
      { group: 'purchase_intro', extracted: extracted.apr.purchase_intro_months },
      { group: 'balance_transfer_intro', extracted: extracted.apr.balance_transfer_intro_months },
    ];
    for (const f of introFields) {
      const field = `apr.${f.group}.months`;
      const curVal = current.apr[f.group]?.months;
      if (
        f.extracted !== null && f.extracted !== undefined &&
        curVal !== null && curVal !== undefined &&
        f.extracted !== curVal &&
        !ignoreFields.has(field)
      ) {
        changes.push({ field, old_value: curVal, new_value: f.extracted });
      }
    }
  }

  return changes;
}

// ─── Apply YAML changes ───────────────────────────────────────────────────────

function applyChanges(allChanges, allCards) {
  const cardMap = new Map(allCards.map(c => [c.slug, c]));
  const applied = [];

  for (const { slug, card_name, apply_link, changes } of allChanges) {
    const card = cardMap.get(slug);
    if (!card) {
      console.warn(`Warning: Card not found for slug "${slug}"`);
      continue;
    }

    let yamlText = fs.readFileSync(card.filepath, 'utf8');
    // Parse once for block-level updates
    const parsedData = yaml.load(yamlText);
    let modified = false;

    for (const change of changes) {
      const { field, new_value } = change;

      if (field === 'annual_fee') {
        yamlText = replaceYamlField(yamlText, field, new_value);
        modified = true;
      } else if (field.startsWith('signup_bonus.')) {
        const subfield = field.split('.')[1];
        if (!parsedData.signup_bonus) parsedData.signup_bonus = {};
        // new_value null means "retire this subfield" (a stale tier breakdown).
        // Drop the key rather than dumping `note: null` into the YAML.
        if (new_value === null) delete parsedData.signup_bonus[subfield];
        else parsedData.signup_bonus[subfield] = new_value;
        yamlText = replaceYamlBlock(yamlText, 'signup_bonus', parsedData.signup_bonus);
        modified = true;
      } else if (field.startsWith('apr.')) {
        // apr.<group>.<key>, e.g. apr.purchase_intro.months — re-dump the whole
        // apr block so the untouched lines (rate, regular range) are preserved.
        const [, group, key] = field.split('.');
        if (!parsedData.apr) parsedData.apr = {};
        if (!parsedData.apr[group]) parsedData.apr[group] = {};
        parsedData.apr[group][key] = new_value;
        yamlText = replaceYamlBlock(yamlText, 'apr', parsedData.apr);
        modified = true;
      }

      const oldStr = JSON.stringify(change.old_value);
      const newStr = JSON.stringify(change.new_value);
      console.log(`  "${card_name}": ${field} ${oldStr} → ${newStr}`);
    }

    if (modified) {
      fs.writeFileSync(card.filepath, yamlText);
      applied.push({ slug, card_name, apply_link, changes });
    }
  }

  return applied;
}

// Suppressed changes are the script's blind spot: a guard that swallows the same
// proposal on every run looks exactly like a card whose terms never move. Print
// them, and when running under Actions push them to the job summary too — a run
// that finds no changes opens no PR, so stdout would be the only trace and it
// ages out with the logs. `page_says_tiered` is the column to read: `true` means
// the live page corroborates the stored tier breakdown and the suppression is
// sound; `unknown` means the extractor couldn't tell and the skip rests on the
// note alone, which is the case worth spot-checking. (`false` can't appear —
// it disarms the guard rather than suppressing.)
function reportSuppressions(suppressions) {
  if (suppressions.length === 0) return;

  console.log(`\n🔇 Suppressed ${suppressions.length} proposed change(s) as likely misparses:`);
  for (const s of suppressions) {
    console.log(`  - ${s.card_name} [${s.guard}] ${s.reason}`);
    console.log(`      page_says_tiered=${s.page_says_tiered}`);
  }
  console.log('');

  const stepSummary = process.env.GITHUB_STEP_SUMMARY;
  if (!stepSummary) return;

  const rows = suppressions
    .map(s => `| ${s.card_name} | ${s.guard} | ${s.page_says_tiered} | ${s.reason} |`)
    .join('\n');
  const md = [
    '## Suppressed changes',
    '',
    'These proposals were withheld as likely extraction misparses. `page_says_tiered = true`',
    'means the live page still advertises the stored tier breakdown, so the skip is sound.',
    '`unknown` means the extractor could not tell and the skip rests on the stored note alone —',
    'worth spot-checking against the issuer page.',
    '',
    '| Card | Guard | page_says_tiered | Reason |',
    '| --- | --- | --- | --- |',
    rows,
    '',
  ].join('\n');
  try {
    fs.appendFileSync(stepSummary, md);
  } catch (err) {
    console.warn(`  Could not write job summary: ${err.message}`);
  }
}

// ─── PR summary ───────────────────────────────────────────────────────────────

function generateSummary(applied) {
  if (applied.length === 0) return '';

  const today = new Date().toISOString().slice(0, 10);

  let md = `## Card Page Check — ${today}\n\n`;
  md += 'Detected by fetching official apply pages and extracting card terms with an LLM.\n';
  md += '**Verify each change against the source page before merging.**\n\n';

  md += '### Term Changes\n\n';
  md += '| Card | Field | Current | Detected | Source |\n';
  md += '|------|-------|---------|----------|--------|\n';
  for (const card of applied) {
    for (const ch of card.changes) {
      const oldStr = ch.old_value !== null ? String(ch.old_value) : '—';
      const newStr = ch.new_value !== null ? String(ch.new_value) : '—';
      md += `| ${card.card_name} | ${ch.field} | ${oldStr} | ${newStr} | [apply page](${card.apply_link}) |\n`;
    }
  }
  md += '\n';

  md += '### How to Review\n';
  md += '1. Click each source link and verify the detected value on the issuer\'s page\n';
  md += '2. Remove any YAML changes that look incorrect before merging\n';
  md += '3. Run `npm run build:cards` to validate\n\n';
  md += '---\n*Automated PR — review carefully before merging.*\n';

  return md;
}

// ─── Fetched-text audit logging ───────────────────────────────────────────────

// Dump the exact page text handed to the extractor plus its parsed output,
// wrapped in greppable delimiters. Lets a reviewer audit a change after the fact —
// search a run log for "FETCHED-TEXT <card>" to see whether the offer figure was
// even present in what the model saw, vs. present-but-misread. This is the gap
// that made Delta Gold Business's 60000→0 impossible to diagnose from logs alone
// (we only logged the char count, not the content). Called for every changed card;
// set LOG_FETCHED_TEXT=all to also dump unchanged cards (catches silent
// non-checks, e.g. Amex pages that fetch chrome but no client-rendered offer).
function logFetchedText(name, url, usedBrowser, pageContent, extracted) {
  console.log(`  >>>>> FETCHED-TEXT ${name} | ${url} | via ${usedBrowser ? 'browser' : 'simple-fetch'} | ${pageContent.length} chars`);
  console.log(`  >>>>> EXTRACTED-JSON ${name}: ${JSON.stringify(extracted)}`);
  console.log(pageContent);
  console.log(`  <<<<< FETCHED-TEXT-END ${name}`);
}

// ─── Main ─────────────────────────────────────────────────────────────────────

// ─── Consecutive-skip state ──────────────────────────────────────────────────

function parseSkipState(raw) {
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed.cards === 'object' && parsed.cards ? parsed.cards : null;
  } catch {
    return null;
  }
}

/**
 * Pick which copy of the counters to fold this run into.
 *
 * The copy on main wins whenever it is readable. Both publish paths (the
 * workflow's "Persist skip-tracking state" step and
 * scripts/check-card-pages-publish.sh) commit this file straight to main through
 * the contents API and never into the local branch, and the local script then
 * `git checkout --`s its copy back to HEAD so the uncommitted data/cards/ edits
 * survive for the PR step. So the local file is a run's *output*, reverted the
 * moment it is pushed — reading it back as a run's *input* means a second run in
 * the same working tree starts from pre-first-run state and PUTs an update that
 * erases everything the first run recorded.
 *
 * Observed 2026-08-09: a full run verified 122 cards, then a CARD_SLUG-scoped
 * recovery run over 44 of them pushed state again; main ended up with 43 cards
 * at that day's last_ok and 123 still three days stale. Only last_ok was lost
 * (consecutive_skips stayed 0 either way, so nothing was falsely flagged), but
 * the file misreports verification recency, and chaining runs in CI would make
 * it routine.
 *
 * Missing or corrupt state on both sides is not fatal — every card just starts
 * at zero and the alarm re-arms after SKIP_ALERT_THRESHOLD runs.
 */
function resolveSkipState(mainRaw, localRaw) {
  return parseSkipState(mainRaw) || parseSkipState(localRaw) || {};
}

// The pushed copy, read straight out of the remote-tracking ref. Returns null on
// any failure — no network, no origin, file not on main yet (first ever run) —
// which falls the caller back to the local file.
function readSkipStateFromMain(cwd = REPO_ROOT) {
  const run = (args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    run(['fetch', '-q', 'origin', 'main']);
    return run(['show', `origin/main:${STATE_FILE_REPO_PATH}`]);
  } catch {
    return null;
  }
}

function readSkipStateLocal() {
  try {
    return fs.readFileSync(STATE_FILE, 'utf8');
  } catch {
    return null;
  }
}

function loadSkipState() {
  const mainRaw = readSkipStateFromMain();
  if (parseSkipState(mainRaw)) {
    console.log(`Skip-tracking state read from origin/main:${STATE_FILE_REPO_PATH}`);
  } else {
    console.log(`Skip-tracking state read from the local ${STATE_FILE_REPO_PATH} (main copy unavailable)`);
  }
  return resolveSkipState(mainRaw, readSkipStateLocal());
}

function writeSkipState(cards, checkedAt) {
  const sorted = {};
  for (const slug of Object.keys(cards).sort()) sorted[slug] = cards[slug];
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify({ updated_at: checkedAt, cards: sorted }, null, 2) + '\n');
}

/**
 * Fold this run's outcomes into the persisted counters.
 *
 * A partial run (CARD_SLUG=…) must not touch cards it never looked at, and must
 * not prune them — otherwise one single-card run would wipe every other card's
 * accumulated history and silently disarm the alarm.
 */
function updateSkipState(prev, { checkedSlugs, skippedCards, checkedAt, isPartialRun, browserFirst = new Map() }) {
  const next = { ...prev };
  const skippedBySlug = new Map(skippedCards.map(s => [s.slug, s]));

  for (const slug of checkedSlugs) {
    const skip = skippedBySlug.get(slug);
    if (!skip) {
      // browser_first present only when this run's content came via the
      // browser — a card whose simple fetch sufficed drops any stale flag.
      const bf = browserFirst.get(slug);
      next[slug] = {
        consecutive_skips: 0,
        last_ok: checkedAt,
        ...(bf ? { browser_first: bf } : {}),
      };
      continue;
    }
    const previous = prev[slug] || {};
    next[slug] = {
      consecutive_skips: (previous.consecutive_skips || 0) + 1,
      last_ok: previous.last_ok || null,
      last_skip: checkedAt,
      last_reason: skip.reason,
      // Permanent, deliberate skips (see knownBlockedReason) count but never alarm.
      known_block: Boolean(skip.knownBlock),
      // A skip proves nothing about how the page renders — keep what we knew.
      ...(previous.browser_first ? { browser_first: previous.browser_first } : {}),
    };
  }

  if (isPartialRun) return next;

  // Full run: drop cards that no longer exist so a renamed slug can't alarm forever.
  for (const slug of Object.keys(next)) {
    if (!checkedSlugs.has(slug)) delete next[slug];
  }
  return next;
}

function staleCardsFrom(state) {
  return Object.entries(state)
    .filter(([, s]) => !s.known_block && (s.consecutive_skips || 0) >= SKIP_ALERT_THRESHOLD)
    .map(([slug, s]) => ({ slug, ...s }))
    .sort((a, b) => b.consecutive_skips - a.consecutive_skips);
}

function writeStaleReport(stale, cardsBySlug) {
  const lines = [
    `## ⚠️ ${stale.length} card(s) not verified in ${SKIP_ALERT_THRESHOLD}+ consecutive runs`,
    '',
    'These cards were skipped, not checked. Their published terms have gone unverified',
    'for at least ' + SKIP_ALERT_THRESHOLD + ' runs — a dead apply URL or a blocked fetch looks identical',
    'to "no changes" in this job, so treat each row as possibly-stale data, not as passing.',
    '',
    '| Card | Consecutive skips | Last verified | Latest reason |',
    '|------|-------------------|---------------|---------------|',
  ];
  for (const s of stale) {
    const card = cardsBySlug.get(s.slug);
    const name = card ? card.data.name : s.slug;
    const url = card ? checkUrlFor(card) : null;
    const label = url ? `[${name}](${url})` : name;
    lines.push(`| ${label} | ${s.consecutive_skips} | ${s.last_ok || 'never'} | ${s.last_reason || 'unknown'} |`);
  }
  lines.push('', '_Fix the URL, add the host to `knownBlockedReason()`, or set `accepting_applications: false`._');
  const report = lines.join('\n') + '\n';
  fs.writeFileSync(STALE_REPORT_FILE, report);
  return report;
}

async function main() {
  console.log('=== Check Card Pages ===\n');

  if (!['all', 'fetch', 'finish'].includes(PHASE)) {
    console.error(`Error: --phase must be 'all', 'fetch' or 'finish' (got '${PHASE}')`);
    process.exit(1);
  }

  // Only the single pass talks to OpenAI. The fetch/finish split does its
  // inference in the calling session, so it must not demand a key.
  if (PHASE === 'all' && !process.env.OPENAI_API_KEY) {
    console.error('Error: OPENAI_API_KEY environment variable is required');
    process.exit(1);
  }

  console.log(`Phase: ${PHASE}\n`);
  if (PHASE === 'finish') return finishPhase();

  const slugFilter = process.env.CARD_SLUG || null;

  console.log('Loading cards...');
  const allCards = loadAllCards();
  // Prior runs' per-card knowledge: which cards need the browser (see
  // BROWSER_FIRST_TTL_MS) and when each was last verified. Loaded before the
  // check list is built because last_ok decides the order cards are checked in.
  const prevState = loadSkipState();
  const cardsToCheck = orderCardsByStaleness(
    filterCardsForCheck(allCards, slugFilter),
    prevState
  );

  if (cardsToCheck.length === 0) {
    console.log('No active cards with apply_link found. Exiting.');
    return;
  }

  console.log(`Checking ${cardsToCheck.length} card(s):`);
  cardsToCheck.forEach(c => console.log(`  - ${c.data.name} (${checkUrlFor(c)})`));
  console.log('');

  const allChanges = [];
  const skippedCards = [];
  const allSuppressions = [];
  const fetchedSlugs = [];

  if (PHASE === 'fetch') {
    // Wipe rather than merge: a stale prompt left from a previous night would be
    // answered as if it were current, silently verifying a card against page
    // content that is a day old.
    fs.rmSync(WORK_DIR, { recursive: true, force: true });
    fs.mkdirSync(PROMPTS_DIR, { recursive: true });
    fs.mkdirSync(PAGES_DIR, { recursive: true });
  }

  // Every path that abandons a card must land here. A skip that isn't recorded is
  // worse than a loud failure: it silently shrinks the verified set while the run
  // still reports success.
  const recordSkip = (card, reason, opts = {}) =>
    skippedCards.push({
      slug: card.slug,
      name: card.data.name,
      url: checkUrlFor(card),
      reason,
      knownBlock: resolveKnownBlock(checkUrlFor(card), opts),
    });

  const budget = createTimeBudget(SCRIPT_TIMEOUT_MS);

  // `browserFirstBySlug` collects the flags to persist for THIS run — a
  // still-valid flag is carried forward with its original date so it eventually
  // expires and re-probes. (prevState itself is loaded above, before the check
  // list is ordered.)
  const browserFirstBySlug = new Map();

  // Last time each hostname was actually hit; enforces FETCH_DELAY_MS per host.
  const lastHostHit = new Map();
  const hostOf = (url) => {
    try { return new URL(url).hostname; } catch { return url; }
  };

  // Fetch page. A card flagged browser_first goes straight to Playwright: its
  // simple fetch is known to return placeholder/blocked content, and extracting
  // that placeholder costs a full OpenAI call that always comes back empty. If
  // the browser fails, this is an honest skip (it feeds the stale alarm) rather
  // than a fall-back to content we already know can't be trusted — a placeholder
  // page reading as "no changes" is exactly the false-verified case the browser
  // retry path exists to prevent.
  const fetchCardPage = async (apply_link, browserFirstValid) => {
    // A browser_first flag on a browser-blocked host would send the card
    // straight to a fetch that cannot succeed, turning a checkable card into a
    // guaranteed skip. Stale flags outlive the entry that invalidates them, so
    // honour the block over the flag.
    if (browserFirstValid && !browserBlockedReason(apply_link)) {
      console.log('  Known browser-dependent page — skipping simple fetch');
      const content = await fetchWithBrowser(apply_link);
      return content ? { content, usedBrowser: true } : null;
    }
    return fetchPageContent(apply_link);
  };

  // FETCH_PHASE: write the prompt out and stop — the caller does the extraction.
  // The single pass decides whether a page needs re-fetching with the browser by
  // looking at what the extractor returned (needsBrowserRetry), which is
  // unavailable here because nothing has been extracted yet. pageShowsSignupOffer
  // is the deterministic stand-in: a simple-fetch page with no offer language
  // anywhere in it is the same JS-rendered placeholder case the retry exists to
  // catch. Re-fetching on that signal keeps the self-heal without needing a
  // second extract/fetch round trip — at the cost of a wasted browser fetch on
  // cards that genuinely have no welcome offer, which is time, not accuracy.
  //
  // Shared with the network-error retry pass so a retried card produces exactly
  // the artifacts it would have produced on the first attempt.
  // `apply_link` is passed in rather than recomputed from checkUrlFor(card):
  // the iframe self-heal may have re-pointed it at a freshly-derived URL after
  // the stored page_check_url 404'd, and the prompt must name the URL the
  // content actually came from. Recomputing here would silently label healed
  // content with the dead URL.
  const writeFetchArtifacts = async (card, { apply_link, pageContent, usedBrowser, browserFirstValid, prevBrowserFirst }) => {
    const { name, bank } = card.data;

    if (!usedBrowser && (!pageShowsSignupOffer(pageContent) || offerAmountsBlank(pageContent))) {
      console.log(offerAmountsBlank(pageContent)
        ? '  Offer amounts blank in simple fetch — re-fetching with browser'
        : '  No offer language in simple fetch — re-fetching with browser');
      const browserContent = await fetchWithBrowser(apply_link);
      lastHostHit.set(hostOf(apply_link), Date.now());
      if (browserContent) {
        pageContent = browserContent;
        usedBrowser = true;
      }
    }

    fs.writeFileSync(
      path.join(PROMPTS_DIR, `${card.slug}.txt`),
      buildExtractionPrompt(name, bank, apply_link, pageContent, card.data.signup_bonus, card.slug, card.data.previous_names)
    );
    fs.writeFileSync(path.join(PAGES_DIR, `${card.slug}.txt`), pageContent);

    if (usedBrowser) {
      browserFirstBySlug.set(
        card.slug,
        browserFirstValid ? prevBrowserFirst : new Date().toISOString()
      );
    }
    fetchedSlugs.push(card.slug);
    console.log('  Prompt written');
  };

  for (const [i, card] of cardsToCheck.entries()) {
    if (budget.expired()) {
      // Record the cards we never reached. Without this the loop just breaks and
      // they vanish — absent from both the checked set and the end-of-run skip
      // summary, so a truncated run is indistinguishable from a clean one.
      const unreached = cardsToCheck.slice(i);
      const mins = SCRIPT_TIMEOUT_MS / 60000;
      console.warn(`\nScript timeout reached (${mins} min) — stopping early; ${unreached.length} card(s) never checked.`);
      for (const c of unreached) {
        // knownBlock is deliberately not passed: running out of clock is not a
        // verdict on the host, so recordSkip derives it from the URL. See
        // resolveKnownBlock.
        recordSkip(c, `script timeout (${mins} min) reached before this card was checked`);
      }
      break;
    }

    const { name, bank } = card.data;
    // `let`, not `const`: the iframe self-heal below may re-point this at a
    // freshly-derived URL when a stored page_check_url has rotated to a 404.
    let apply_link = checkUrlFor(card);
    // Label the URL by which field actually supplied it — checkUrlFor may skip a
    // bot-walled special_apply_link, so keying the tag off its mere presence lies.
    const urlSource =
      apply_link === card.data.page_check_url ? ' (page_check_url)'
      : apply_link === card.data.special_apply_link ? ' (special_apply_link)'
      : '';
    console.log(`Checking: ${name}`);
    console.log(`  URL: ${apply_link}${urlSource}`);

    const blockedReason = knownBlockedReason(apply_link);
    if (blockedReason) {
      console.log(`  Skipped (known bot-block — manual maintenance): ${blockedReason}\n`);
      recordSkip(card, `known block: ${blockedReason}`, { knownBlock: true });
      continue;
    }

    // Per-host politeness gate (outside withTimeout so waiting here can never
    // eat into the card's own 60s budget).
    const host = hostOf(apply_link);
    const hostWaitMs = (lastHostHit.get(host) || 0) + FETCH_DELAY_MS - Date.now();
    if (hostWaitMs > 0) await new Promise(r => setTimeout(r, hostWaitMs));

    const prevBrowserFirst = prevState[card.slug]?.browser_first;
    const browserFirstValid = Boolean(
      prevBrowserFirst && Date.now() - Date.parse(prevBrowserFirst) < BROWSER_FIRST_TTL_MS
    );

    try {
      await withTimeout((async () => {
        // `let`, not `const`: the iframe self-heal below reassigns this when it
        // recovers a card whose stored page_check_url has rotated to a 404.
        let fetchResult = await fetchCardPage(apply_link, browserFirstValid);
        lastHostHit.set(host, Date.now());

        // Iframe self-heal: the primary fetch failed (typically a 404 from a
        // rotated page_check_url slug, or an issuer page that renders its terms
        // in a cross-origin iframe). Before skipping, load the card's own
        // apply_link and re-derive the current content-iframe URL, then fetch
        // that. Only runs on failure, so a card that was going to skip either
        // recovers or skips as before — it can never regress a healthy card.
        if (!fetchResult && card.data.apply_link && card.data.apply_link !== apply_link) {
          console.log(`  Primary fetch failed (${lastFetchError || 'no content'}) — re-deriving content iframe from apply_link`);
          const iframeUrl = await resolveContentIframe(card.data.apply_link);
          lastHostHit.set(hostOf(card.data.apply_link), Date.now());
          if (iframeUrl && iframeUrl !== apply_link) {
            console.log(`  Found content iframe: ${iframeUrl}`);
            const healedContent = await fetchWithBrowser(iframeUrl);
            lastHostHit.set(hostOf(iframeUrl), Date.now());
            if (healedContent) {
              fetchResult = { content: healedContent, usedBrowser: true };
              if (iframeUrl !== card.data.page_check_url) {
                console.log(`  NOTE: page_check_url is stale — update the YAML to: ${iframeUrl}`);
              }
              apply_link = iframeUrl; // downstream prompt/extraction use the healed URL
            }
          }
        }

        if (!fetchResult) {
          console.log('  Skipped (could not fetch page)\n');
          recordSkip(card, lastFetchError || 'could not fetch page');
          return;
        }
        let { content: pageContent, usedBrowser } = fetchResult;
        console.log(`  Fetched ${pageContent.length} chars`);

        // FETCH_PHASE stops here — see writeFetchArtifacts.
        if (PHASE === 'fetch') {
          await writeFetchArtifacts(card, { apply_link, pageContent, usedBrowser, browserFirstValid, prevBrowserFirst });
          return;
        }

        // Extract the card's current terms from the fetched page
        let extracted;
        try {
          extracted = await extractCardTerms(name, bank, apply_link, pageContent, card.data.signup_bonus);
        } catch (err) {
          console.warn(`  Extraction error: ${err.message} — skipping\n`);
          recordSkip(card, `extraction error: ${err.message}`);
          return;
        }

        // Self-heal: simple-fetch HTML can be 200 OK but missing JS-rendered
        // bonus values (e.g. citi.com, Amex business pages). The extractor then
        // returns nulls — or a 0 for a "Loading" placeholder — which the
        // detector reads as "no changes" or, worse, as a real SUB going to
        // zero. Retry once with the browser.
        if (!usedBrowser && needsBrowserRetry(extracted, card.data.signup_bonus)) {
          console.log('  Extraction returned no signup-bonus signal — retrying with browser');
          const browserContent = await fetchWithBrowser(apply_link);
          lastHostHit.set(host, Date.now());
          if (browserContent) {
            pageContent = browserContent;
            usedBrowser = true;
            try {
              extracted = await extractCardTerms(name, bank, apply_link, pageContent, card.data.signup_bonus);
            } catch (err) {
              console.warn(`  Retry extraction error: ${err.message} — skipping\n`);
              recordSkip(card, `retry extraction error: ${err.message}`);
              return;
            }
          }
        }

        if (!extracted) {
          console.log('  No data extracted — skipping\n');
          recordSkip(card, 'no data extracted from page');
          return;
        }

        // The page needed the browser this run, so flag it for next run. A
        // still-valid flag keeps its ORIGINAL date — refreshing it on every
        // browser-first use would make the TTL unreachable, since the flag
        // itself guarantees the browser gets used.
        if (usedBrowser) {
          browserFirstBySlug.set(
            card.slug,
            browserFirstValid ? prevBrowserFirst : new Date().toISOString()
          );
        }

        // Compare against YAML
        const changes = detectChanges(card, extracted, new Date(), allSuppressions, pageContent);
        if (changes.length > 0) {
          console.log(`  ${changes.length} change(s) detected`);
          // Every detected change becomes a PR row a human must verify against
          // the source page — log what the extractor saw + returned so it's auditable
          // later without a re-run.
          logFetchedText(name, apply_link, usedBrowser, pageContent, extracted);
          allChanges.push({ slug: card.slug, card_name: name, apply_link, changes });
        } else {
          console.log('  No changes');
          if (process.env.LOG_FETCHED_TEXT === 'all') {
            logFetchedText(name, apply_link, usedBrowser, pageContent, extracted);
          }
        }
      })(), PER_CARD_TIMEOUT_MS, name);
    } catch (err) {
      console.warn(`  ${err.message} — skipping\n`);
      recordSkip(card, err.message);
      // A timeout can fire mid-request, after the host was already hit.
      lastHostHit.set(host, Date.now());
    }

    console.log('');
  }

  // Second chance for cards the network dropped under us, before any of this is
  // written down. A transient disconnect is indistinguishable in the state file
  // from a page that is genuinely gone — both land in skippedCards, and from
  // there both read as "not verified" for as long as they persist. But only one
  // of the two is recoverable inside the same run.
  //
  // Sizing: on 2026-07-21 a local link drop skipped 87 of 148 cards in a single
  // pass. Every one of them would have entered the stale alarm as though its
  // issuer page had broken, and the re-run that recovered them was manual.
  //
  // Fetch phase only. The single pass would also have to re-run extraction to
  // retry a card, and that path is the API-key-dependent one; the fetch phase's
  // work is pure I/O, so reopening it is cheap and side-effect-free.
  if (PHASE === 'fetch' && NETWORK_RETRY_BACKOFFS_MS.length > 0) {
    const cardBySlug = new Map(cardsToCheck.map(c => [c.slug, c]));

    for (const [round, settleMs] of NETWORK_RETRY_BACKOFFS_MS.entries()) {
      const pending = skippedCards.filter(s => !s.knownBlock && isTransientNetworkError(s.reason));
      if (pending.length === 0) break;

      if (settleMs > budget.remainingMs()) {
        console.warn(
          `\n⚠️  ${pending.length} network-error skip(s) left unretried — script deadline reached.`
        );
        break;
      }

      console.log(
        `\n=== Network-error retry ${round + 1}/${NETWORK_RETRY_BACKOFFS_MS.length}: ` +
        `${pending.length} card(s) ===`
      );
      console.log(`Waiting ${Math.round(settleMs / 1000)}s for connectivity to settle...`);
      await new Promise(r => setTimeout(r, settleMs));

      for (const entry of pending) {
        if (budget.expired()) {
          console.warn('Script timeout reached — abandoning the remaining retries.');
          break;
        }

        const card = cardBySlug.get(entry.slug);
        // A slug with no card can't happen today (pending is built from skips
        // this run recorded), but retrying a card we can't re-resolve would
        // write a prompt under a slug nothing reads back.
        if (!card) continue;

        const apply_link = checkUrlFor(card);
        const host = hostOf(apply_link);
        console.log(`Retrying: ${card.data.name}`);
        console.log(`  URL: ${apply_link}`);

        const hostWaitMs = (lastHostHit.get(host) || 0) + FETCH_DELAY_MS - Date.now();
        if (hostWaitMs > 0) await new Promise(r => setTimeout(r, hostWaitMs));

        const prevBrowserFirst = prevState[card.slug]?.browser_first;
        const browserFirstValid = Boolean(
          prevBrowserFirst && Date.now() - Date.parse(prevBrowserFirst) < BROWSER_FIRST_TTL_MS
        );

        try {
          await withTimeout((async () => {
            const fetchResult = await fetchCardPage(apply_link, browserFirstValid);
            lastHostHit.set(host, Date.now());
            if (!fetchResult) {
              // Keep the card skipped, but carry the newest reason forward: a
              // disconnect that resolves into "HTTP 404" on retry is a real
              // finding, and overwriting says so.
              entry.reason = lastFetchError || entry.reason;
              console.log('  Still failing — leaving skipped\n');
              return;
            }
            await writeFetchArtifacts(card, {
              apply_link,
              pageContent: fetchResult.content,
              usedBrowser: fetchResult.usedBrowser,
              browserFirstValid,
              prevBrowserFirst,
            });
            // Recovered: drop it from the skip list so the run reports it as
            // checked and the stale counter for this card resets.
            const at = skippedCards.indexOf(entry);
            if (at !== -1) skippedCards.splice(at, 1);
            console.log('');
          })(), PER_CARD_TIMEOUT_MS, card.data.name);
        } catch (err) {
          entry.reason = err.message;
          console.warn(`  ${err.message} — leaving skipped\n`);
          lastHostHit.set(host, Date.now());
        }
      }
    }
  }

  // FETCH_PHASE ends here. Deliberately does NOT touch the skip counters or the
  // stale report: nothing has been verified yet, and a card whose prompt was
  // written but never answered is a skip that only `finish` can see. Recording
  // success here would let an abandoned run (session closed mid-extraction)
  // advance the counters as though every card had been checked.
  if (PHASE === 'fetch') {
    fs.writeFileSync(FETCH_STATE_FILE, JSON.stringify({
      fetched_at: new Date().toISOString(),
      slug_filter: slugFilter,
      fetched: fetchedSlugs,
      skipped: skippedCards,
      browser_first: Object.fromEntries(browserFirstBySlug),
    }, null, 2));

    await closeBrowser();
    console.log(`\nWrote ${fetchedSlugs.length} prompt(s) to ${path.relative(process.cwd(), PROMPTS_DIR)}`);
    console.log(`Skipped ${skippedCards.length} card(s) before extraction.`);
    console.log('\nNext: answer each prompt and write {"<slug>": {...}} to');
    console.log(`  ${path.relative(process.cwd(), EXTRACTIONS_FILE)}`);
    console.log('then run: node scripts/check-card-pages.js --phase=finish');
    console.log('\n=== Fetch phase complete ===');
    return;
  }

  return finalize({
    allCards, cardsToCheck, skippedCards, allChanges, allSuppressions,
    slugFilter, prevState, browserFirstBySlug,
  });
}
// ─── Finish phase ────────────────────────────────────────────────────────────
// Reads back the extractions the calling session produced and runs them through
// exactly the same detectChanges/applyChanges path the single pass uses. The
// model's only contribution is the JSON; every judgement about what counts as a
// change, what gets suppressed and what reaches a human still lives here.
async function finishPhase() {
  if (!fs.existsSync(FETCH_STATE_FILE)) {
    console.error(`Error: ${path.relative(process.cwd(), FETCH_STATE_FILE)} not found — run --phase=fetch first.`);
    process.exit(1);
  }
  if (!fs.existsSync(EXTRACTIONS_FILE)) {
    console.error(`Error: ${path.relative(process.cwd(), EXTRACTIONS_FILE)} not found — nothing to finish.`);
    process.exit(1);
  }

  const fetchState = JSON.parse(fs.readFileSync(FETCH_STATE_FILE, 'utf8'));
  let extractions;
  try {
    extractions = JSON.parse(fs.readFileSync(EXTRACTIONS_FILE, 'utf8'));
  } catch (err) {
    console.error(`Error: extractions.json is not valid JSON — ${err.message}`);
    process.exit(1);
  }

  const allCards = loadAllCards();
  const cardsBySlug = new Map(allCards.map(c => [c.slug, c]));
  const cardsToCheck = filterCardsForCheck(allCards, fetchState.slug_filter || null);

  const allChanges = [];
  const allSuppressions = [];
  // Skips recorded during fetch (dead URL, bot-block, timeout) carry straight
  // through — those cards were never verified, and which phase noticed is
  // irrelevant to the counter.
  const skippedCards = [...(fetchState.skipped || [])];

  const now = new Date();
  for (const slug of fetchState.fetched || []) {
    const card = cardsBySlug.get(slug);
    if (!card) continue;  // card deleted between phases

    const extracted = extractions[slug];
    // A prompt that was written but came back missing, null, or non-object is a
    // card that did NOT get verified. It must land in skippedCards, not be
    // quietly treated as "no changes" — that equivalence is the exact failure
    // this script's skip accounting exists to prevent.
    if (!extracted || typeof extracted !== 'object') {
      console.warn(`  ${card.data.name}: no extraction returned — skipping`);
      skippedCards.push({
        slug,
        name: card.data.name,
        url: checkUrlFor(card),
        reason: 'no extraction returned for this card',
        knownBlock: false,
      });
      continue;
    }

    const pageFile = path.join(PAGES_DIR, `${slug}.txt`);
    const pageContent = fs.existsSync(pageFile) ? fs.readFileSync(pageFile, 'utf8') : null;

    const changes = detectChanges(card, extracted, now, allSuppressions, pageContent);
    if (changes.length > 0) {
      console.log(`${card.data.name}: ${changes.length} change(s) detected`);
      logFetchedText(card.data.name, checkUrlFor(card), true, pageContent || '', extracted);
      allChanges.push({
        slug,
        card_name: card.data.name,
        apply_link: checkUrlFor(card),
        changes,
      });
    }
  }

  return finalize({
    allCards,
    cardsToCheck,
    skippedCards,
    allChanges,
    allSuppressions,
    slugFilter: fetchState.slug_filter || null,
    prevState: loadSkipState(),
    browserFirstBySlug: new Map(Object.entries(fetchState.browser_first || {})),
  });
}

// ─── Shared finalization ─────────────────────────────────────────────────────
// Everything after the per-card loop: skip reporting, counter persistence, the
// stale alarm, YAML application and the PR summary. Factored out because the
// single pass and the finish phase must do this identically — if they drift,
// one of them silently stops advancing the skip counters that are the only
// guard against a card rotting unverified.
async function finalize({ allCards, cardsToCheck, skippedCards, allChanges, allSuppressions, slugFilter, prevState, browserFirstBySlug }) {
  if (skippedCards.length > 0) {
    console.log(`\n⚠️  Skipped ${skippedCards.length} card(s) (NOT checked this run — not the same as unchanged):`);
    for (const s of skippedCards) {
      console.log(`  - ${s.name}: ${s.reason}\n      ${s.url}`);
    }
    console.log('');
  }

  // Fold this run into the persisted counters before any early return below —
  // a run that found changes still needs to record which cards it never verified.
  const checkedAt = new Date().toISOString();
  const checkedSlugs = new Set(cardsToCheck.map(c => c.slug));
  const nextState = updateSkipState(prevState, {
    checkedSlugs,
    skippedCards,
    checkedAt,
    isPartialRun: Boolean(slugFilter),
    browserFirst: browserFirstBySlug,
  });
  writeSkipState(nextState, checkedAt);

  const verified = checkedSlugs.size - skippedCards.length;
  console.log(`Verified ${verified}/${checkedSlugs.size} card(s) against their live page this run.`);

  // A card whose page collapsed to a hub is very likely pulled/paused, and that
  // is worth a human's eyes THIS run — not after SKIP_ALERT_THRESHOLD runs of a
  // counter that reads like a flaky fetch. Surface it prominently and distinctly,
  // decoupled from the stale alarm, with the exact remediation.
  const possiblyPulled = skippedCards.filter(
    s => typeof s.reason === 'string' && s.reason.includes(PULLED_TO_HUB_MARKER)
  );
  if (possiblyPulled.length > 0) {
    console.warn(
      `\n🚫 ${possiblyPulled.length} card(s) may have been PULLED or PAUSED (page ${PULLED_TO_HUB_MARKER} this run):`
    );
    for (const s of possiblyPulled) {
      console.warn(`  - ${s.name}: ${s.reason}\n      ${s.url}`);
    }
    console.warn('  → Verify the live page; if the card is gone, set accepting_applications: false so it drops out of the check.\n');
  }

  const stale = staleCardsFrom(nextState);
  if (fs.existsSync(STALE_REPORT_FILE)) fs.unlinkSync(STALE_REPORT_FILE);
  if (stale.length > 0) {
    const cardsBySlug = new Map(allCards.map(c => [c.slug, c]));
    console.warn('\n' + writeStaleReport(stale, cardsBySlug));
  }

  reportSuppressions(allSuppressions);

  // NB: a stale-card alarm must not fail this script. The workflow still has to
  // commit the state file, open the changes PR, and post to Slack — all of which
  // are skipped if this step exits non-zero. The workflow's final step reads
  // STALE_REPORT_FILE and fails the build there instead.
  if (allChanges.length === 0) {
    console.log('No changes detected. Exiting.');
    if (fs.existsSync(SUMMARY_FILE)) fs.unlinkSync(SUMMARY_FILE);
    await closeBrowser();
    return;
  }

  console.log(`\nApplying ${allChanges.length} card update(s)...`);
  const applied = applyChanges(allChanges, allCards);
  console.log(`\nApplied changes to ${applied.length} card(s)`);

  const summary = generateSummary(applied);
  if (summary) {
    fs.writeFileSync(SUMMARY_FILE, summary);
    console.log(`\nPR summary written to ${SUMMARY_FILE}`);
  }

  await closeBrowser();
  console.log('\n=== Complete ===');
}

if (require.main === module) {
  main().catch(async (err) => {
    console.error('Fatal error:', err);
    await closeBrowser();
    process.exit(1);
  });
}

module.exports = {
  detectChanges,
  applyChanges,
  needsBrowserRetry,
  normalizeBonusType,
  pageShowsSignupOffer,
  offerAmountsBlank,
  updateSkipState,
  resolveKnownBlock,
  createTimeBudget,
  orderCardsByStaleness,
  resolveSkipState,
  readSkipStateFromMain,
  staleCardsFrom,
  isTransientNetworkError,
  botInterstitialReason,
  needsRealChrome,
  fetchPageContent,
  closeBrowser,
  redirectedToAncestor,
  PULLED_TO_HUB_MARKER,
  SKIP_ALERT_THRESHOLD,
};
