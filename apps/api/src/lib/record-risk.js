// Silent risk scoring for user-submitted data points (records).
//
// Why this exists: a submitter can fabricate records to unlock or pad
// referral links. If we told them "this looks fake", they would read the
// public card stats and resubmit numbers that blend in. So the decision here
// is never shown to the submitter. A flagged record is stored exactly like
// any other (same API response, still listed on their own profile) but with
// admin_review = 0, which keeps it out of every public surface (card stats,
// graphs, card-records, recent-records) until an admin releases it.
//
// The signals deliberately lean on things the public stats page does not
// reveal: how one submitter's rows relate to each other, timing, and account
// history. A single per-field plausibility verdict would be learnable.
//
// The decision is per account and sticky: once a submitter has a held record,
// their next ones are held too, until an admin releases or deletes them.
//
// admin_review values: 1 = published, 0 = held (awaiting a decision),
// 2 = rejected by an admin (never published). A rejected record keeps the
// account sticky exactly like a held one: rejecting must never make the
// submitter's next record easier to publish than holding did.

const HOLD_THRESHOLD = 3;

// Records submitted this close together count as one burst.
const BURST_WINDOW_MS = 30 * 60 * 1000;
const BURST_MIN_RECORDS = 3;

// A submitter whose first activity is this recent is "new".
const NEW_SUBMITTER_MS = 24 * 60 * 60 * 1000;

// Two of one submitter's applications this close together in date_applied
// should not show credit scores this far apart.
const SWING_WINDOW_MS = 183 * 24 * 60 * 60 * 1000;
const SWING_MIN_POINTS = 150;

// An approval this far below the card's approved median is implausible.
const BELOW_MEDIAN_POINTS = 150;
const MEDIAN_MIN_SAMPLES = 10;
// Without a usable median, an unsecured approval below this is implausible.
const ABSOLUTE_LOW_APPROVAL = 500;

// The FICO floor is 300; scores this low essentially do not occur.
const SCORE_FLOOR = 350;

// Identical income + starting limit + history on approvals at this many
// different issuers looks templated.
const CLONE_MIN_BANKS = 3;

// When a record gets held, the submitter's other records from this window
// are pulled back too: they came from the same session of activity.
const RETRO_HOLD_MS = 72 * 60 * 60 * 1000;

// Only recent holds make an account sticky, so an ancient unreviewed row
// does not condemn a returning user forever.
const STICKY_HOLD_MS = 90 * 24 * 60 * 60 * 1000;

const SIGNALS = {
  prior_hold: { weight: 3, label: "Submitter already has held or rejected records" },
  score_floor: { weight: 3, label: "Credit score at the 300 floor" },
  low_score_approval: { weight: 2, label: "Approval far below this card's typical score" },
  score_swing: { weight: 2, label: "Scores swing 150+ points within 6 months" },
  cloned_profile: { weight: 1, label: "Same income, limit and history at 3+ issuers" },
  burst: { weight: 1, label: "3+ records within 30 minutes" },
  new_submitter: { weight: 1, label: "First activity in the last 24 hours" },
};

function toMs(value) {
  if (value === null || value === undefined) return null;
  const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function isApproved(record) {
  return record.result === true || record.result === 1 || record.result === "1";
}

function isSecuredCard(cardName) {
  return /secured/i.test(cardName || "");
}

/**
 * Score one record against the rest of its submitter's history.
 *
 * @param {object} candidate  the record being judged (needs credit_score,
 *   result, date_applied, submit_datetime; bank, card_name, listed_income,
 *   starting_credit_limit, length_credit when known)
 * @param {object[]} others   the submitter's other active records
 * @param {object} ctx
 *   - firstSeenAt: earliest activity by this submitter (record, referral or
 *     wallet card), or null if none before the candidate
 *   - recentHeldCount: the submitter's held or rejected records from the sticky window,
 *     excluding the candidate
 *   - cardStats: { approved_median_credit_score, approved_count } for the
 *     candidate's card, or null
 * @returns {{ score: number, hold: boolean, flags: {code,label,weight}[] }}
 */
function assessRecord(candidate, others = [], ctx = {}) {
  const codes = new Set();
  const at = toMs(candidate.submit_datetime) ?? Date.now();
  const score = Number(candidate.credit_score);

  if (ctx.recentHeldCount > 0) codes.add("prior_hold");

  if (Number.isFinite(score) && score <= SCORE_FLOOR) codes.add("score_floor");

  if (isApproved(candidate) && Number.isFinite(score)) {
    const median = Number(ctx.cardStats?.approved_median_credit_score);
    const samples = Number(ctx.cardStats?.approved_count);
    if (Number.isFinite(median) && median > 0 && samples >= MEDIAN_MIN_SAMPLES) {
      if (score < median - BELOW_MEDIAN_POINTS) codes.add("low_score_approval");
    } else if (score < ABSOLUTE_LOW_APPROVAL && !isSecuredCard(candidate.card_name)) {
      codes.add("low_score_approval");
    }
  }

  const appliedAt = toMs(candidate.date_applied);
  if (appliedAt !== null && Number.isFinite(score)) {
    for (const r of others) {
      const otherApplied = toMs(r.date_applied);
      const otherScore = Number(r.credit_score);
      if (otherApplied === null || !Number.isFinite(otherScore)) continue;
      if (Math.abs(otherApplied - appliedAt) <= SWING_WINDOW_MS &&
          Math.abs(otherScore - score) >= SWING_MIN_POINTS) {
        codes.add("score_swing");
        break;
      }
    }
  }

  if (isApproved(candidate) && candidate.starting_credit_limit != null &&
      candidate.listed_income != null && candidate.length_credit != null) {
    const banks = new Set([candidate.bank || `card:${candidate.card_id}`]);
    for (const r of others) {
      if (!isApproved(r)) continue;
      if (Number(r.listed_income) === Number(candidate.listed_income) &&
          Number(r.starting_credit_limit) === Number(candidate.starting_credit_limit) &&
          Number(r.length_credit) === Number(candidate.length_credit)) {
        banks.add(r.bank || `card:${r.card_id}`);
      }
    }
    if (banks.size >= CLONE_MIN_BANKS) codes.add("cloned_profile");
  }

  let inWindow = 1;
  for (const r of others) {
    const t = toMs(r.submit_datetime);
    if (t !== null && t <= at && at - t <= BURST_WINDOW_MS) inWindow++;
  }
  if (inWindow >= BURST_MIN_RECORDS) codes.add("burst");

  const firstSeen = toMs(ctx.firstSeenAt);
  if (firstSeen === null || at - firstSeen <= NEW_SUBMITTER_MS) codes.add("new_submitter");

  const flags = [...codes].map((code) => ({ code, ...SIGNALS[code] }));
  const total = flags.reduce((sum, f) => sum + f.weight, 0);
  return { score: total, hold: total >= HOLD_THRESHOLD, flags };
}

// ---------------------------------------------------------------------------
// DB helpers. `db` is the serverless-mysql instance from ../db.

const RECORD_COLUMNS = `r.record_id, r.card_id, r.credit_score, r.result, r.listed_income,
  r.starting_credit_limit, r.length_credit, r.date_applied, r.submit_datetime,
  r.admin_review, c.card_name, c.bank`;

/**
 * Load everything assessRecord needs for a set of submitters in three
 * queries. Returns Map<submitterId, { records, firstSeenAt }>, where records
 * are the submitter's active records (held and published).
 */
async function loadSubmitterContexts(db, submitterIds) {
  const ids = [...new Set(submitterIds.filter(Boolean))];
  const out = new Map(ids.map((id) => [id, { records: [], firstSeenAt: null }]));
  if (ids.length === 0) return out;

  // Three plain queries merged here rather than one UNION: the id columns
  // live in different tables and a collation mismatch between them would
  // make a UNION fail, which assessSubmission would swallow (fail open).
  const [records, referralFirst, walletFirst] = await Promise.all([
    db.query(
      `SELECT r.submitter_id, ${RECORD_COLUMNS}
       FROM records r JOIN cards c ON c.card_id = r.card_id
       WHERE r.submitter_id IN (?) AND r.active = 1`,
      [ids]
    ),
    db.query(
      `SELECT submitter_id AS id, MIN(submit_datetime) AS t FROM referrals
       WHERE submitter_id IN (?) GROUP BY submitter_id`,
      [ids]
    ),
    db.query(
      `SELECT user_id AS id, MIN(created_at) AS t FROM user_cards
       WHERE user_id IN (?) GROUP BY user_id`,
      [ids]
    ),
  ]);

  const noteSeen = (id, t) => {
    const ctx = out.get(id);
    const ms = toMs(t);
    if (!ctx || ms === null) return;
    if (ctx.firstSeenAt === null || ms < toMs(ctx.firstSeenAt)) ctx.firstSeenAt = new Date(ms);
  };
  for (const r of records) {
    out.get(r.submitter_id)?.records.push(r);
    noteSeen(r.submitter_id, r.submit_datetime);
  }
  for (const row of referralFirst) noteSeen(row.id, row.t);
  for (const row of walletFirst) noteSeen(row.id, row.t);
  return out;
}

function countRecentHeld(records, excludeRecordId, now = Date.now()) {
  return records.filter((r) =>
    r.record_id !== excludeRecordId &&
    Number(r.admin_review) !== 1 &&
    now - (toMs(r.submit_datetime) ?? 0) <= STICKY_HOLD_MS
  ).length;
}

async function loadCardStats(db, cardId) {
  const rows = await db.query(
    "SELECT approved_median_credit_score, approved_count FROM card_stats WHERE card_id = ?",
    [cardId]
  );
  return rows[0] || null;
}

/**
 * Judge a record that is about to be written (or was just edited) by
 * `submitterId`. `candidate` carries the submitted fields plus card_id;
 * card_name/bank are filled from the cards table here. Pass
 * `excludeRecordId` when re-judging an existing record.
 *
 * Fails open: any error is logged and the record is not held, so a scoring
 * bug can never block a legitimate submission.
 */
async function assessSubmission(db, submitterId, candidate, { excludeRecordId = null } = {}) {
  try {
    const now = Date.now();
    const [contexts, cardStats, cardRows] = await Promise.all([
      loadSubmitterContexts(db, [submitterId]),
      loadCardStats(db, candidate.card_id),
      db.query("SELECT card_name, bank FROM cards WHERE card_id = ?", [candidate.card_id]),
    ]);
    const ctx = contexts.get(submitterId);
    const others = ctx.records.filter((r) => r.record_id !== excludeRecordId);
    const full = {
      ...candidate,
      card_name: cardRows[0]?.card_name,
      bank: cardRows[0]?.bank,
      submit_datetime: candidate.submit_datetime || new Date(now),
    };
    return assessRecord(full, others, {
      firstSeenAt: ctx.firstSeenAt,
      recentHeldCount: countRecentHeld(ctx.records, excludeRecordId, now),
      cardStats,
    });
  } catch (error) {
    console.error("record-risk: assessment failed, not holding:", error);
    return { score: 0, hold: false, flags: [] };
  }
}

/**
 * When a record is held, also hold the submitter's other published records
 * from the last RETRO_HOLD_MS: the earliest record of a fake batch often
 * looks fine on its own and only the later ones trip the signals.
 */
async function holdRecentRecords(db, submitterId) {
  try {
    await db.query(
      `UPDATE records SET admin_review = 0
       WHERE submitter_id = ? AND active = 1 AND admin_review = 1
         AND submit_datetime >= ?`,
      [submitterId, new Date(Date.now() - RETRO_HOLD_MS)]
    );
  } catch (error) {
    console.error("record-risk: retro hold failed:", error);
  }
}

/**
 * Account-level summary for the admin referral queue: how long the
 * submitter has been around, how many records they have, how many are
 * held, and the union of flags across their records.
 */
function summarizeSubmitter(ctx, cardStatsById = new Map()) {
  const flagCodes = new Set();
  for (const r of ctx.records) {
    const { flags } = flagsForRecord(r, ctx, cardStatsById.get(r.card_id) || null);
    for (const f of flags) flagCodes.add(f.code);
  }
  return {
    first_seen_at: ctx.firstSeenAt,
    record_count: ctx.records.length,
    held_count: ctx.records.filter((r) => Number(r.admin_review) === 0).length,
    rejected_count: ctx.records.filter((r) => Number(r.admin_review) === 2).length,
    flags: [...flagCodes].map((code) => ({ code, ...SIGNALS[code] })),
  };
}

// For read-time scoring, "new submitter" should be judged as of the record's
// own submission: was anything else seen at least a day before it?
function earlierFirstSeen(firstSeenAt, earlierRecords, record) {
  const own = toMs(record.submit_datetime);
  const candidates = [toMs(firstSeenAt), ...earlierRecords.map((r) => toMs(r.submit_datetime))]
    .filter((t) => t !== null && (own === null || t < own));
  return candidates.length ? new Date(Math.min(...candidates)) : null;
}

/**
 * Per-record flags for the admin Data Points list, judged as of each
 * record's own submission time.
 */
function flagsForRecord(record, ctx, cardStats) {
  const others = ctx.records.filter((o) => o.record_id !== record.record_id);
  const earlier = others.filter((o) => (toMs(o.submit_datetime) ?? 0) <= (toMs(record.submit_datetime) ?? 0));
  return assessRecord(record, others, {
    firstSeenAt: earlierFirstSeen(ctx.firstSeenAt, earlier, record),
    recentHeldCount: 0,
    cardStats,
  });
}

async function loadCardStatsMap(db, cardIds) {
  const ids = [...new Set(cardIds.filter((id) => id != null))];
  if (ids.length === 0) return new Map();
  const rows = await db.query(
    "SELECT card_id, approved_median_credit_score, approved_count FROM card_stats WHERE card_id IN (?)",
    [ids]
  );
  return new Map(rows.map((r) => [r.card_id, r]));
}

module.exports = {
  HOLD_THRESHOLD,
  SIGNALS,
  assessRecord,
  assessSubmission,
  holdRecentRecords,
  loadSubmitterContexts,
  loadCardStatsMap,
  summarizeSubmitter,
  flagsForRecord,
};
