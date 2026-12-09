// Tests for the social "wait until the page is live" gate.
//
// Run: `node scripts/lib/wait-for-live.test.js`. Exits non-zero on failure.
// Uses an injected fetch and a fake clock, so it makes no network calls.

const assert = require('node:assert/strict');
const { waitForLive, checkLive, isGatedUrl, normalizePath } = require('./wait-for-live');

const NEWS = 'https://creditodds.com/news/some-item?utm_source=twitter&utm_medium=social';

function res(status, url) {
  return { status, url, body: null };
}

async function run() {
  // --- helpers
  assert.equal(isGatedUrl(NEWS), true);
  assert.equal(isGatedUrl('https://www.creditodds.com/card/x'), true);
  assert.equal(isGatedUrl('https://example.com/news/x'), false);
  assert.equal(isGatedUrl('not a url'), false);
  assert.equal(normalizePath('/news/x/'), '/news/x');
  assert.equal(normalizePath('/'), '/');

  // --- checkLive: probe keeps the utm params and adds a cache-buster
  let seen;
  const live = await checkLive(NEWS, {
    nowMs: 123,
    fetchImpl: async (u, init) => { seen = { u, init }; return res(200, u); },
  });
  assert.equal(live.live, true);
  const probe = new URL(seen.u);
  assert.equal(probe.searchParams.get('_'), '123');
  assert.equal(probe.searchParams.get('utm_source'), 'twitter');
  assert.equal(seen.init.redirect, 'follow');

  // A missing page on Amplify: 301 to the trailing slash, then 404. With
  // redirects followed the final status is 404, which is NOT live.
  const missing = await checkLive(NEWS, {
    fetchImpl: async () => res(404, 'https://creditodds.com/news/some-item/?_=1'),
  });
  assert.equal(missing.live, false);
  assert.match(missing.detail, /404/);

  // A trailing-slash 200 is the same page.
  const slash = await checkLive(NEWS, {
    fetchImpl: async () => res(200, 'https://creditodds.com/news/some-item/?_=1'),
  });
  assert.equal(slash.live, true);

  // A 200 reached by redirecting to some other page is not our page.
  const hub = await checkLive(NEWS, {
    fetchImpl: async () => res(200, 'https://creditodds.com/news'),
  });
  assert.equal(hub.live, false);
  assert.match(hub.detail, /landed on \/news/);

  // Network errors are "not yet", never a throw.
  const netErr = await checkLive(NEWS, { fetchImpl: async () => { throw new Error('ECONNRESET'); } });
  assert.equal(netErr.live, false);
  assert.match(netErr.detail, /ECONNRESET/);

  // --- waitForLive with a fake clock
  function clock() {
    let t = 0;
    return { now: () => t, sleep: async ms => { t += ms; } };
  }
  const quiet = () => {};

  // Goes live on the third poll.
  {
    const c = clock();
    let calls = 0;
    const out = await waitForLive([NEWS], {
      timeoutMs: 10 * 60 * 1000, intervalMs: 30 * 1000, log: quiet, ...c,
      fetchImpl: async u => { calls++; return calls >= 3 ? res(200, u) : res(404, u); },
    });
    assert.deepEqual(out, { ok: true, pending: [] });
    assert.equal(calls, 3);
    assert.equal(c.now(), 60 * 1000);
  }

  // Never goes live: gives up at the timeout with the URL still pending.
  {
    const c = clock();
    let calls = 0;
    const out = await waitForLive([NEWS], {
      timeoutMs: 5 * 60 * 1000, intervalMs: 30 * 1000, log: quiet, ...c,
      fetchImpl: async u => { calls++; return res(404, u); },
    });
    assert.equal(out.ok, false);
    assert.deepEqual(out.pending, [NEWS]);
    assert.ok(c.now() <= 5 * 60 * 1000, 'must not sleep past the deadline');
    assert.equal(calls, 11); // t = 0, 30, ..., 300s
  }

  // All-or-nothing: one live page does not let the run through.
  {
    const c = clock();
    const other = 'https://creditodds.com/card/new-card?utm_source=twitter';
    const out = await waitForLive([NEWS, other], {
      timeoutMs: 60 * 1000, intervalMs: 30 * 1000, log: quiet, ...c,
      fetchImpl: async u => (u.includes('/card/') ? res(200, u) : res(404, u)),
    });
    assert.equal(out.ok, false);
    assert.deepEqual(out.pending, [NEWS]);
  }

  // Non-creditodds links and an empty list pass immediately, no fetch at all.
  {
    const out = await waitForLive(['https://example.com/x'], {
      log: quiet, fetchImpl: async () => { throw new Error('should not fetch'); },
    });
    assert.deepEqual(out, { ok: true, pending: [] });
    assert.deepEqual(await waitForLive([], { log: quiet }), { ok: true, pending: [] });
  }

  console.log('wait-for-live: all tests passed');
}

run().catch(err => {
  console.error(err);
  process.exit(1);
});
