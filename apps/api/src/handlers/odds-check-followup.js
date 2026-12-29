// Daily sender for the one-time odds-check follow-up email.
//
// Who gets it: a signed-in user who checked their odds between MIN_AGE_DAYS
// and MAX_AGE_DAYS ago and has not submitted a data point since that check.
// Each user is emailed at most ONCE, EVER (followup_emails primary key), and
// the email names the cards they clicked Apply on when we know them.
//
// Deliberately conservative, because this is the only email we send that
// asks for something:
//   - OFF by default. The schedule no-ops unless ODDS_FOLLOWUP_ENABLED=true
//     (stack param OddsCheckFollowupEnabled).
//   - Anyone unsubscribed from the newsletter is permanently skipped.
//   - Anyone who used a stop link (any follow-up kind) is never selected.
//   - Unverified, disabled, or email-less accounts are skipped.
//   - Any lookup failure (Firebase, Brevo) skips the user for this run
//     instead of guessing; they are simply re-evaluated tomorrow.
//   - The send-log row is claimed BEFORE the Brevo call, so a crash or a
//     Lambda retry can lose an email but never send a second one. A failed
//     send is recorded and NOT retried.
//   - MAX_PER_RUN caps a single run.
//
// Manual invocations (never from the schedule):
//   { "dryRun": true }            -> report who WOULD be emailed. No sends,
//                                    no writes. Works while disabled.
//   { "testTo": "you@x.com" }     -> send one sample to that address only
//                                    (add "variant": "single" | "many" |
//                                    "generic"). No writes.

const crypto = require("crypto");
const mysql = require("../db");
const brevo = require("../lib/brevo");
const { initFirebase } = require("../lib/firebase-init");
const { fetchCardsFromCDN } = require("../lib/cards-cdn");
const { buildEmail } = require("../lib/odds-check-followup-email");

const KIND = "odds_check";
const MAX_CARDS = 3;

function intEnv(name, fallback) {
  const n = parseInt(process.env[name] || "", 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// Issuers can take a couple of weeks to decide, so wait before asking.
const minAgeDays = () => intEnv("ODDS_FOLLOWUP_MIN_AGE_DAYS", 21);
// Never reach back further than this: an email about an odds check from a
// year ago reads as spam. Also bounds the first run's backlog.
const maxAgeDays = () => intEnv("ODDS_FOLLOWUP_MAX_AGE_DAYS", 180);
const maxPerRun = () => intEnv("ODDS_FOLLOWUP_MAX_PER_RUN", 20);
// Optional floor (YYYY-MM-DD, stack param OddsCheckFollowupNotBefore): odds
// checks made before this date are never followed up. Lets the feature start
// with people who checked after the privacy policy mentioned this email,
// instead of the backlog. Empty means no floor beyond maxAgeDays.
const notBefore = () => {
  const raw = (process.env.ODDS_FOLLOWUP_NOT_BEFORE || "").trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : "1970-01-02";
};

function isEnabled() {
  return process.env.ODDS_FOLLOWUP_ENABLED === "true";
}

function canSend() {
  return brevo.canSendTransactional() && Boolean(process.env.FIREBASE_SERVICE_ACCOUNT_B64);
}

function maskEmail(email) {
  const [local, domain] = String(email).split("@");
  return `${local.slice(0, 1)}***@${domain || ""}`;
}

// Users with an odds check in the window that no later data point follows,
// and who have neither been handled for this kind nor opted out of
// follow-ups. approval_searches uses INSERT IGNORE on a unique
// (user, score, income, length) key, so created_at is the FIRST time a given
// profile was searched. Re-running an identical search does not move it, so
// someone who repeats an old search yesterday still looks three weeks old
// and can be emailed today. Accepted: they did check that long ago, and the
// once-ever rule still holds.
async function getCandidates() {
  return mysql.query(
    `
    SELECT s.user_id, MAX(s.created_at) AS last_search
    FROM approval_searches s
    WHERE NOT EXISTS (
        SELECT 1 FROM followup_emails f
        WHERE f.user_id = s.user_id
          AND (f.kind = ? OR f.opted_out_at IS NOT NULL)
      )
      AND NOT EXISTS (
        SELECT 1 FROM records r
        WHERE r.submitter_id = s.user_id
          AND r.submit_datetime >= s.created_at
      )
    GROUP BY s.user_id
    HAVING last_search <= NOW() - INTERVAL ? DAY
       AND last_search >= NOW() - INTERVAL ? DAY
       AND last_search >= ?
    ORDER BY last_search ASC
    LIMIT 500
    `,
    [KIND, minAgeDays(), maxAgeDays(), notBefore()],
  );
}

// Cards this user clicked Apply on (signed in) inside the lookback window,
// most recent click first, minus any card they have already told us about:
// a submitted data point, or an answer to the on-site "how did it go?"
// prompt. A 'pending' answer stays in, since that is exactly the person
// whose result has probably arrived by now.
async function getClickedCards(userId) {
  return mysql.query(
    `
    SELECT c.card_name, c.card_image_link, MAX(k.created_at) AS last_click
    FROM card_apply_clicks k
    JOIN cards c ON c.card_id = k.card_id
    WHERE k.user_id = ?
      AND k.created_at >= NOW() - INTERVAL ? DAY
      AND NOT EXISTS (
        SELECT 1 FROM records r
        WHERE r.submitter_id = k.user_id AND r.card_id = k.card_id
      )
      AND NOT EXISTS (
        SELECT 1 FROM apply_outcomes o
        WHERE o.user_id = k.user_id AND o.card_id = k.card_id
          AND o.outcome <> 'pending'
      )
    GROUP BY c.card_id, c.card_name, c.card_image_link
    ORDER BY last_click DESC
    LIMIT ?
    `,
    [userId, maxAgeDays(), MAX_CARDS],
  );
}

// card_name -> slug from the public catalog. Returns an empty map on any
// failure: the email then falls back to the generic ask, which is always
// correct, rather than linking to a page we could not confirm exists.
async function getSlugMap() {
  try {
    const cards = (await fetchCardsFromCDN()) || [];
    const map = new Map();
    for (const c of cards) {
      const name = c.card_name || c.name;
      if (name && c.slug) map.set(name, c.slug);
    }
    return map;
  } catch (err) {
    console.error("odds-check-followup: cards.json fetch failed:", err.message);
    return new Map();
  }
}

async function cardsFor(userId, slugMap) {
  const rows = await getClickedCards(userId);
  return rows
    .map((r) => ({
      card_name: r.card_name,
      card_image_link: r.card_image_link,
      slug: slugMap.get(r.card_name),
    }))
    .filter((c) => c.slug);
}

// Decide what to do with one candidate WITHOUT side effects.
//   { action: "send", email, cards }
//   { action: "skip", reason }   permanent: record it, never re-evaluate
//   { action: "defer", reason }  transient: leave untouched, retry next run
async function evaluate(userId, slugMap) {
  let user;
  try {
    user = await initFirebase().getUser(userId);
  } catch (err) {
    if (err.code === "auth/user-not-found") return { action: "skip", reason: "account deleted" };
    console.error(`odds-check-followup: getUser(${userId}) failed:`, err.message);
    return { action: "defer", reason: "firebase lookup failed" };
  }
  if (user.disabled) return { action: "skip", reason: "account disabled" };
  if (!user.email) return { action: "skip", reason: "no email on account" };
  if (!user.emailVerified) return { action: "defer", reason: "email not verified" };

  let contact;
  try {
    contact = await brevo.getContact(user.email);
  } catch (err) {
    console.error(`odds-check-followup: Brevo lookup for uid ${userId} failed:`, err.message);
    return { action: "defer", reason: "brevo lookup failed" };
  }
  if (contact && contact.emailBlacklisted) {
    return { action: "skip", reason: "unsubscribed from newsletter" };
  }

  const cards = await cardsFor(userId, slugMap);
  return { action: "send", email: user.email, cards };
}

async function recordSkip(userId, reason) {
  await mysql.query(
    `INSERT IGNORE INTO followup_emails (user_id, kind, token, status, detail)
     VALUES (?, ?, ?, 'skipped', ?)`,
    [userId, KIND, crypto.randomBytes(24).toString("hex"), reason],
  );
}

// Claim, then send. Returns true only when an email actually went out.
async function claimAndSend(userId, email, cards, checkedAt) {
  const token = crypto.randomBytes(24).toString("hex");
  const claim = await mysql.query(
    `INSERT IGNORE INTO followup_emails (user_id, kind, token, status)
     VALUES (?, ?, ?, 'claimed')`,
    [userId, KIND, token],
  );
  // Someone else (a concurrent or retried run) already owns this user.
  if (!claim || claim.affectedRows !== 1) return false;

  const { subject, textContent, htmlContent } = buildEmail({ cards, token, checkedAt });
  try {
    await brevo.sendTransactionalEmail({ to: email, subject, textContent, htmlContent });
  } catch (err) {
    console.error(`odds-check-followup: send to uid ${userId} failed:`, err.message);
    await mysql.query(
      "UPDATE followup_emails SET status = 'failed', detail = ? WHERE user_id = ? AND kind = ?",
      [String(err.message).slice(0, 255), userId, KIND],
    );
    return false;
  }
  await mysql.query(
    "UPDATE followup_emails SET status = 'sent', sent_at = NOW(), detail = ? WHERE user_id = ? AND kind = ?",
    [cards.length ? cards.map((c) => c.slug).join(",").slice(0, 255) : "generic", userId, KIND],
  );
  return true;
}

const SAMPLE_CARDS = [
  { card_name: "Chase Sapphire Preferred", slug: "chase-sapphire-preferred", card_image_link: null },
  { card_name: "Capital One Venture X", slug: "capital-one-venture-x", card_image_link: null },
];

async function sendTest(to, variant) {
  if (!brevo.canSendTransactional()) return { ok: false, error: "Brevo sender not configured" };
  const cards =
    variant === "generic" ? [] : variant === "many" ? SAMPLE_CARDS : SAMPLE_CARDS.slice(0, 1);
  // Not a real token: the stop link in a test email opts nobody out.
  const { subject, textContent, htmlContent } = buildEmail({
    cards,
    token: "0".repeat(48),
    checkedAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
  });
  await brevo.sendTransactionalEmail({
    to,
    subject: `[TEST] ${subject}`,
    textContent,
    htmlContent,
  });
  return { ok: true, testTo: to, variant: variant || "single" };
}

exports.OddsCheckFollowupHandler = async (event = {}) => {
  // EventBridge schedule events carry `source: "aws.events"` and none of the
  // manual keys, so a scheduled run can never land in a manual mode.
  const dryRun = event.dryRun === true;
  const testTo = typeof event.testTo === "string" ? event.testTo.trim() : "";

  try {
    if (testTo) return await sendTest(testTo, event.variant);

    if (!dryRun && !isEnabled()) {
      console.info("odds-check-followup: disabled (ODDS_FOLLOWUP_ENABLED != true), nothing sent");
      return { enabled: false, sent: 0 };
    }
    if (!canSend()) {
      console.info("odds-check-followup: Brevo sender or Firebase service account missing");
      return { enabled: isEnabled(), sent: 0, error: "not configured" };
    }

    const candidates = await getCandidates();
    const slugMap = await getSlugMap();
    const cap = maxPerRun();
    const out = {
      enabled: isEnabled(),
      dryRun,
      candidates: candidates.length,
      sent: 0,
      skipped: {},
      deferred: {},
      wouldSend: [],
    };
    const bump = (bucket, reason) => {
      bucket[reason] = (bucket[reason] || 0) + 1;
    };

    for (const { user_id: userId, last_search: lastSearch } of candidates) {
      if (!dryRun && out.sent >= cap) break;
      if (dryRun && out.wouldSend.length >= cap) break;

      const verdict = await evaluate(userId, slugMap);
      if (verdict.action === "defer") {
        bump(out.deferred, verdict.reason);
        continue;
      }
      if (verdict.action === "skip") {
        bump(out.skipped, verdict.reason);
        if (!dryRun) await recordSkip(userId, verdict.reason);
        continue;
      }
      if (dryRun) {
        out.wouldSend.push({
          email: maskEmail(verdict.email),
          last_search: lastSearch,
          cards: verdict.cards.map((c) => c.card_name),
        });
        continue;
      }
      if (await claimAndSend(userId, verdict.email, verdict.cards, lastSearch)) out.sent += 1;
      else bump(out.skipped, "claim lost or send failed");
    }

    if (!dryRun) delete out.wouldSend;
    console.info("odds-check-followup:", JSON.stringify(out));
    return out;
  } finally {
    await mysql.end();
  }
};
