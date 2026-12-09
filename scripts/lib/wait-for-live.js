/**
 * Gate social posts on the linked page actually being live.
 *
 * Why this exists: the social posting service publishes a queued post within
 * about a minute, but a brand-new news/card/article page only exists once the
 * Amplify rebuild finishes, which takes 12 to 15 minutes and can sit behind
 * another build. On 2026-12-09 the `chase-sapphire-vista-rumor` tweet went out
 * at ~15:56 UTC and its link 404'd until Amplify job 1951 finished at ~16:13.
 * Queued posts publish unread and cannot be edited, so the only safe fix is to
 * not queue until the page answers 200.
 *
 * Liveness rules (all learned from the live site):
 *   - An unknown path does NOT answer 404 directly. Amplify first 301s it to
 *     the trailing-slash form, which then 404s. So redirects are followed and
 *     only a FINAL 200 counts; "not a 404" would pass a page that is missing.
 *   - The final URL must still be the same page (path compared without the
 *     trailing slash). A 200 reached by redirecting somewhere else, such as a
 *     hub page, is not the page we are about to link to.
 *   - The probe is the exact link being posted (utm params included) plus a
 *     `_=<timestamp>` cache-buster. CloudFront does not cache the 404s
 *     ("Error from cloudfront" on every repeat), so polling cannot keep a 404
 *     warm, but the buster keeps a stale edge copy from answering for us.
 *   - Network errors and per-request timeouts mean "not live yet", never fatal.
 *
 * Only creditodds.com links are gated. Anything else is not ours to deploy.
 */

const DEFAULT_TIMEOUT_MIN = 45;
const DEFAULT_INTERVAL_SEC = 30;
const REQUEST_TIMEOUT_MS = 15000;
const GATED_HOSTS = new Set(['creditodds.com', 'www.creditodds.com']);

function isGatedUrl(url) {
  try {
    return GATED_HOSTS.has(new URL(url).hostname);
  } catch {
    return false;
  }
}

function normalizePath(pathname) {
  const trimmed = pathname.replace(/\/+$/, '');
  return trimmed === '' ? '/' : trimmed;
}

function probeUrl(url, nowMs) {
  const u = new URL(url);
  u.searchParams.set('_', String(nowMs));
  return u.toString();
}

/**
 * One probe. Resolves { live, detail } and never throws.
 */
async function checkLive(url, { fetchImpl = fetch, nowMs = Date.now() } = {}) {
  const target = new URL(url);
  let res;
  try {
    res = await fetchImpl(probeUrl(url, nowMs), {
      method: 'GET',
      redirect: 'follow',
      headers: { 'User-Agent': 'creditodds-ci-live-check' },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    return { live: false, detail: `request failed (${err.message})` };
  }

  // The body is not needed; release the connection.
  try { await res.body?.cancel(); } catch { /* ignore */ }

  if (res.status !== 200) {
    return { live: false, detail: `HTTP ${res.status}` };
  }

  let finalPath = target.pathname;
  if (res.url) {
    try { finalPath = new URL(res.url).pathname; } catch { /* keep target */ }
  }
  if (normalizePath(finalPath) !== normalizePath(target.pathname)) {
    return { live: false, detail: `HTTP 200 but landed on ${finalPath}` };
  }
  return { live: true, detail: 'HTTP 200' };
}

function readEnvNumber(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Poll every gated URL until all answer 200, or the timeout passes.
 * All-or-nothing on purpose: callers queue nothing unless everything is live,
 * so a timed-out run can be re-run without double-posting the items that
 * happened to be ready.
 *
 * Resolves { ok, pending } where pending lists the URLs still not live.
 */
async function waitForLive(urls, opts = {}) {
  const {
    timeoutMs = readEnvNumber('SOCIAL_LIVE_TIMEOUT_MIN', DEFAULT_TIMEOUT_MIN) * 60 * 1000,
    intervalMs = readEnvNumber('SOCIAL_LIVE_INTERVAL_SEC', DEFAULT_INTERVAL_SEC) * 1000,
    fetchImpl = fetch,
    now = () => Date.now(),
    sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
    log = console.log,
  } = opts;

  let pending = [...new Set(urls.filter(isGatedUrl))];
  if (pending.length === 0) return { ok: true, pending: [] };

  const start = now();
  const deadline = start + timeoutMs;
  log(`Waiting for ${pending.length} page(s) to go live before queueing (timeout ${timeoutMs >= 60000 ? `${Math.round(timeoutMs / 60000)} min` : `${Math.round(timeoutMs / 1000)}s`}):`);
  for (const url of pending) log(`  ${url}`);

  for (;;) {
    const results = await Promise.all(
      pending.map(async url => ({ url, ...(await checkLive(url, { fetchImpl, nowMs: now() })) }))
    );
    const elapsedSec = Math.round((now() - start) / 1000);
    for (const r of results) {
      if (r.live) log(`  Live after ${elapsedSec}s: ${r.url}`);
    }
    pending = results.filter(r => !r.live).map(r => r.url);
    if (pending.length === 0) return { ok: true, pending: [] };

    if (now() + intervalMs > deadline) {
      for (const r of results.filter(x => !x.live)) log(`  Still not live (${r.detail}): ${r.url}`);
      return { ok: false, pending };
    }
    log(`  ${pending.length} not live yet (${results.find(r => !r.live).detail}), ${elapsedSec}s elapsed. Checking again in ${Math.round(intervalMs / 1000)}s.`);
    await sleep(intervalMs);
  }
}

/**
 * Loud failure for a timed-out wait: an ::error:: annotation on the run plus a
 * step summary that says how to requeue. Nothing was queued, so re-running
 * cannot double-post.
 */
function reportNotLive(pending, { requeueHint } = {}) {
  const fs = require('fs');
  const lines = [
    `Not queued: ${pending.length} page(s) never returned HTTP 200, so no social post was sent.`,
    ...pending.map(url => `  ${url}`),
    'The site deploy (Amplify) is slow or failed. Check the Amplify console for app d172gkg36enjcy.',
  ];
  if (requeueHint) lines.push(requeueHint);
  for (const line of lines) console.error(line);

  if (process.env.GITHUB_ACTIONS) {
    const msg = `Social post not queued: ${pending.join(', ')} never returned HTTP 200. ${requeueHint || ''}`.trim();
    console.log(`::error title=Page not live::${msg.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')}`);
  }
  const target = process.env.GITHUB_STEP_SUMMARY;
  if (target) {
    try {
      fs.appendFileSync(target, [
        '### Social post held: page not live',
        '',
        'The linked page(s) never returned HTTP 200 before the timeout, so nothing was queued:',
        '',
        ...pending.map(url => `- ${url}`),
        '',
        'Check the Amplify build for app `d172gkg36enjcy`.' + (requeueHint ? ` ${requeueHint}` : ''),
        '',
      ].join('\n'));
    } catch { /* a summary is a nicety */ }
  }
}

module.exports = { waitForLive, checkLive, reportNotLive, isGatedUrl, normalizePath, probeUrl };
