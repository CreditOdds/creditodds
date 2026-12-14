// Comprehensive admin handler
const yup = require("yup");
const mysql = require("../db");
const { logAuditAction } = require("../lib/audit-log");
const { validateReferralLink } = require("../lib/validate-referral-link");
const {
  loadSubmitterContexts,
  loadCardStatsMap,
  flagsForRecord,
  summarizeSubmitter,
} = require("../lib/record-risk");

// Fallback admin user IDs (Firebase UIDs) - used if custom claims not set
// archived_reason stamped on a referral the admin rejected. The profile page
// keys off the `rejected:` prefix, so keep the prefix if this ever changes.
const REFERRAL_REJECTED_REASON = 'rejected: admin';

const FALLBACK_ADMIN_IDS = ['zXOyHmGl7HStyAqEdLsgXLA5inS2'];

// Structured codes for the issuer-cited reason on a denial. Kept in sync with
// REASON_DENIED_CODES in apps/api/src/handlers/user-records.js and the
// REASON_DENIED_OPTIONS list on the client so admin manual entry captures the
// same denial reasons as the public submit-record form.
const REASON_DENIED_CODES = [
  "too_many_inquiries",
  "too_many_recent_accounts",
  "length_of_credit_too_short",
  "too_few_accounts",
  "credit_score_too_low",
  "high_utilization",
  "too_much_credit_with_issuer",
  "no_issuer_relationship",
  "income_too_low",
  "recent_delinquency",
  "bankruptcy_or_public_record",
  "other",
  "not_specified",
];

// Check if user is admin via custom claim or fallback list
function isAdmin(event) {
  const userId = event.requestContext?.authorizer?.sub;
  const adminClaim = event.requestContext?.authorizer?.admin;

  // Check custom claim first (preferred method)
  if (adminClaim === 'true') {
    return true;
  }

  // Fallback to hardcoded list
  return FALLBACK_ADMIN_IDS.includes(userId);
}

const responseHeaders = {
  // Authenticated, user-specific responses: never cache at browser or any
  // shared edge (CloudFront/proxy). Belt-and-suspenders for routing the API
  // through a CDN without leaking one user's data to another.
  "Cache-Control": "no-store",
  "Access-Control-Allow-Headers":
    "Content-Type,X-Amz-Date,X-Amz-Security-Token,x-api-key,Authorization,Origin,Host,X-Requested-With,Accept,Access-Control-Allow-Methods,Access-Control-Allow-Origin,Access-Control-Allow-Headers",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "DELETE,GET,HEAD,OPTIONS,PATCH,POST,PUT",
  "X-Requested-With": "*",
};

// Admin action logging uses the shared `logAuditAction` helper (imported above).

// ============ STATS HANDLER ============
exports.AdminStatsHandler = async (event) => {
  console.info("AdminStats received:", event.httpMethod, event.path);

  // Handle OPTIONS preflight BEFORE auth check (no auth headers on preflight)
  if (event.httpMethod === "OPTIONS") {
    return { statusCode: 200, headers: responseHeaders, body: JSON.stringify({ statusText: "OK" }) };
  }

  if (!isAdmin(event)) {
    return {
      statusCode: 403,
      headers: responseHeaders,
      body: JSON.stringify({ error: "Forbidden: Admin access required" }),
    };
  }

  if (event.httpMethod !== "GET") {
    return { statusCode: 405, headers: responseHeaders, body: JSON.stringify({ error: "Method not allowed" }) };
  }

  try {
    const [
      recordsCount,
      referralsCount,
      uniqueSubmitters,
      pendingReferrals,
      heldRecords,
      recordsToday,
      recordsThisWeek,
      topCards
    ] = await Promise.all([
      mysql.query("SELECT COUNT(*) as count FROM records"),
      mysql.query("SELECT COUNT(*) as count FROM referrals"),
      mysql.query("SELECT COUNT(DISTINCT submitter_id) as count FROM records"),
      // Pending = still awaiting a decision. Archived rows (rejected, or
      // archived some other way) are decided, so they leave the queue.
      mysql.query("SELECT COUNT(*) as count FROM referrals WHERE admin_approved = 0 AND archived_at IS NULL"),
      mysql.query("SELECT COUNT(*) as count FROM records WHERE admin_review = 0 AND active = 1"),
      mysql.query("SELECT COUNT(*) as count FROM records WHERE DATE(submit_datetime) = CURDATE()"),
      mysql.query("SELECT COUNT(*) as count FROM records WHERE submit_datetime >= DATE_SUB(CURDATE(), INTERVAL 7 DAY)"),
      mysql.query(`
        SELECT c.card_name, COUNT(r.record_id) as count
        FROM records r
        JOIN cards c ON r.card_id = c.card_id
        GROUP BY r.card_id, c.card_name
        ORDER BY count DESC
        LIMIT 10
      `)
    ]);

    await mysql.end();

    return {
      statusCode: 200,
      headers: responseHeaders,
      body: JSON.stringify({
        total_records: recordsCount[0].count,
        total_referrals: referralsCount[0].count,
        total_users: uniqueSubmitters[0].count,
        pending_referrals: pendingReferrals[0].count,
        held_records: heldRecords[0].count,
        records_today: recordsToday[0].count,
        records_this_week: recordsThisWeek[0].count,
        top_cards: topCards
      }),
    };
  } catch (error) {
    console.error("Error fetching stats:", error);
    return {
      statusCode: 500,
      headers: responseHeaders,
      body: JSON.stringify({ error: `Failed to fetch stats: ${error.message}` }),
    };
  }
};

// ============ RECORDS HANDLER ============
exports.AdminRecordsHandler = async (event) => {
  console.info("AdminRecords received:", event.httpMethod, event.path);

  // Handle OPTIONS preflight BEFORE auth check
  if (event.httpMethod === "OPTIONS") {
    return { statusCode: 200, headers: responseHeaders, body: JSON.stringify({ statusText: "OK" }) };
  }

  if (!isAdmin(event)) {
    return {
      statusCode: 403,
      headers: responseHeaders,
      body: JSON.stringify({ error: "Forbidden: Admin access required" }),
    };
  }

  const userId = event.requestContext?.authorizer?.sub;

  switch (event.httpMethod) {
    case "GET":
      try {
        const limit = parseInt(event.queryStringParameters?.limit) || 100;
        const offset = parseInt(event.queryStringParameters?.offset) || 0;
        const cardIdFilter = event.queryStringParameters?.card_id;
        const heldOnly = event.queryStringParameters?.held === 'true';

        const conditions = [];
        const queryParams = [];

        if (cardIdFilter) {
          conditions.push('r.card_id = ?');
          queryParams.push(parseInt(cardIdFilter));
        }
        // Held = stored but kept out of public stats by the silent risk
        // check in user-records (see src/lib/record-risk.js).
        if (heldOnly) {
          conditions.push('r.admin_review = 0 AND r.active = 1');
        }
        const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

        // Every stored field, always. This used to be conditional on a card
        // filter, which meant the admin Data Points tab could not show a
        // record's full contents until you had drilled into one card — the
        // unfiltered list simply never received them. Same row count either
        // way, so the extra columns cost one wider result set, not more rows.
        const extraFields = `, r.credit_score_source, r.starting_credit_limit, r.bank_customer,
             r.reason_denied, r.reason_denied_code, r.total_open_cards,
             r.inquiries_3, r.inquiries_12, r.inquiries_24, r.admin_review`;

        const results = await mysql.query(`
          SELECT
            r.record_id,
            r.card_id,
            r.credit_score,
            r.listed_income,
            r.length_credit,
            r.result,
            r.submit_datetime,
            r.date_applied,
            r.submitter_id,
            r.submitter_ip_address,
            c.card_name,
            c.card_image_link,
            c.bank
            ${extraFields}
          FROM records r
          JOIN cards c ON r.card_id = c.card_id
          ${whereClause}
          ORDER BY r.submit_datetime DESC
          LIMIT ? OFFSET ?
        `, [...queryParams, limit, offset]);

        const countResult = await mysql.query(
          `SELECT COUNT(*) as total FROM records r ${whereClause}`,
          queryParams
        );

        // Risk flags per row, judged against each submitter's full history.
        // Best effort: a failure here must not blank the Data Points tab.
        try {
          const [contexts, cardStats] = await Promise.all([
            loadSubmitterContexts(mysql, results.map((r) => r.submitter_id)),
            loadCardStatsMap(mysql, results.map((r) => r.card_id)),
          ]);
          for (const row of results) {
            const ctx = contexts.get(row.submitter_id);
            if (!ctx) continue;
            row.risk_flags = flagsForRecord(row, ctx, cardStats.get(row.card_id) || null).flags;
          }
        } catch (riskError) {
          console.error("Error scoring records for admin view:", riskError);
        }
        await mysql.end();

        return {
          statusCode: 200,
          headers: responseHeaders,
          body: JSON.stringify({
            records: results,
            total: countResult[0].total,
            limit,
            offset
          }),
        };
      } catch (error) {
        console.error("Error fetching records:", error);
        return {
          statusCode: 500,
          headers: responseHeaders,
          body: JSON.stringify({ error: `Failed to fetch records: ${error.message}` }),
        };
      }

    case "PUT":
      try {
        const body = typeof event.body === 'string' ? JSON.parse(event.body) : event.body;
        const { record_id, ...updateData } = body;

        if (!record_id) {
          return {
            statusCode: 400,
            headers: responseHeaders,
            body: JSON.stringify({ error: "record_id is required" }),
          };
        }

        // Fetch current record for audit log
        const currentRecord = await mysql.query("SELECT * FROM records WHERE record_id = ?", [record_id]);
        if (currentRecord.length === 0) {
          return {
            statusCode: 404,
            headers: responseHeaders,
            body: JSON.stringify({ error: "Record not found" }),
          };
        }

        const updateSchema = yup.object().shape({
          credit_score: yup.number().integer().min(300).max(850),
          credit_score_source: yup.number().integer().min(0).max(4),
          result: yup.boolean(),
          // .nullable() because income is optional on a record and the edit
          // modal always sends every field, so a record with no income posts
          // listed_income: null. Without this, yup coerces null to NaN and
          // rejects the whole update — which made every income-less record
          // uneditable, and surfaced only as a blocking alert() in the admin UI
          // (72 of 133 imported Reddit data points were affected).
          listed_income: yup.number().integer().min(0).max(1000000).nullable(),
          length_credit: yup.number().integer().min(0).max(100).nullable(),
          starting_credit_limit: yup.number().integer().min(0).max(1000000).nullable(),
          reason_denied: yup.string().max(254).nullable(),
          reason_denied_code: yup.string().oneOf([...REASON_DENIED_CODES, null]).nullable(),
          total_open_cards: yup.number().integer().min(0).max(500).nullable(),
          date_applied: yup.date(),
          bank_customer: yup.boolean(),
          inquiries_3: yup.number().integer().min(0).max(50).nullable(),
          inquiries_12: yup.number().integer().min(0).max(50).nullable(),
          inquiries_24: yup.number().integer().min(0).max(50).nullable(),
          // 1 = published, 0 = held out of public stats (awaiting a
          // decision), 2 = rejected: kept out of public stats for good, but
          // still stored, still on the submitter's own profile (silent, like
          // a hold) and still counted against the account by record-risk.
          admin_review: yup.number().integer().oneOf([0, 1, 2]),
        });

        const validated = await updateSchema.validate(updateData, { stripUnknown: true });

        // Clear irrelevant fields based on result
        if (validated.result !== undefined) {
          if (validated.result) {
            validated.reason_denied = null;
            validated.reason_denied_code = null;
          } else {
            validated.starting_credit_limit = null;
          }
        }

        // Build SET clause from validated fields
        const setFields = {};
        for (const [key, value] of Object.entries(validated)) {
          if (value !== undefined) {
            setFields[key] = key === 'date_applied' ? new Date(value) : value;
          }
        }

        if (Object.keys(setFields).length === 0) {
          return {
            statusCode: 400,
            headers: responseHeaders,
            body: JSON.stringify({ error: "No valid fields to update" }),
          };
        }

        await mysql.query("UPDATE records SET ? WHERE record_id = ?", [setFields, record_id]);
        await logAuditAction(userId, setFields.admin_review === 2 ? 'REJECT' : 'UPDATE', 'record', record_id, {
          before: currentRecord[0],
          after: setFields,
        });
        await mysql.end();

        return {
          statusCode: 200,
          headers: responseHeaders,
          body: JSON.stringify({ message: "Record updated", record_id }),
        };
      } catch (error) {
        console.error("Error updating record:", error);
        return {
          statusCode: 500,
          headers: responseHeaders,
          body: JSON.stringify({ error: `Failed to update record: ${error.message}` }),
        };
      }

    case "POST":
      try {
        const body = typeof event.body === 'string' ? JSON.parse(event.body) : event.body;
        const { submitter_name, ...recordData } = body;

        if (!submitter_name || typeof submitter_name !== 'string' || !submitter_name.trim()) {
          return {
            statusCode: 400,
            headers: responseHeaders,
            body: JSON.stringify({ error: "submitter_name is required" }),
          };
        }

        const recordSchema = yup.object().shape({
          card_id: yup.number().integer().required(),
          credit_score: yup.number().integer().min(300).max(850).required(),
          credit_score_source: yup.number().integer().min(0).max(4).required(),
          result: yup.boolean().required(),
          listed_income: yup.number().integer().min(0).max(1000000).required(),
          length_credit: yup.number().integer().min(0).max(100).nullable(),
          starting_credit_limit: yup.number().integer().min(0).max(1000000).nullable(),
          reason_denied: yup.string().max(254).nullable(),
          reason_denied_code: yup.string().oneOf([...REASON_DENIED_CODES, null]).nullable(),
          total_open_cards: yup.number().integer().min(0).max(500).nullable(),
          date_applied: yup.date().required(),
          bank_customer: yup.boolean().required(),
          inquiries_3: yup.number().integer().min(0).max(50).nullable(),
          inquiries_12: yup.number().integer().min(0).max(50).nullable(),
          inquiries_24: yup.number().integer().min(0).max(50).nullable(),
        });

        const value = await recordSchema.validate(recordData);

        // Clear irrelevant fields based on result
        if (value.result) {
          value.reason_denied = null;
          value.reason_denied_code = null;
        } else {
          value.starting_credit_limit = null;
        }

        const insertResult = await mysql.query("INSERT INTO records SET ?", {
          card_id: value.card_id,
          result: value.result,
          credit_score: value.credit_score,
          credit_score_source: value.credit_score_source,
          listed_income: value.listed_income,
          date_applied: new Date(value.date_applied),
          length_credit: value.length_credit,
          starting_credit_limit: value.starting_credit_limit,
          submitter_id: `admin:${userId}`,
          submitter_ip_address: null,
          submit_datetime: new Date(),
          bank_customer: value.bank_customer,
          reason_denied: value.reason_denied,
          reason_denied_code: value.reason_denied_code ?? null,
          total_open_cards: value.total_open_cards ?? null,
          inquiries_3: value.inquiries_3,
          inquiries_12: value.inquiries_12,
          inquiries_24: value.inquiries_24,
          admin_review: 1,
        });

        await logAuditAction(userId, 'ADMIN_CREATE', 'record', insertResult.insertId, {
          ...value,
          submitter_name: submitter_name.trim(),
        });
        await mysql.end();

        return {
          statusCode: 200,
          headers: responseHeaders,
          body: JSON.stringify({
            message: "Record created",
            record_id: insertResult.insertId,
          }),
        };
      } catch (error) {
        console.error("Error creating admin record:", error);
        return {
          statusCode: 500,
          headers: responseHeaders,
          body: JSON.stringify({ error: `Failed to create record: ${error.message}` }),
        };
      }

    case "DELETE":
      try {
        const recordId = event.queryStringParameters?.record_id;
        if (!recordId) {
          return {
            statusCode: 400,
            headers: responseHeaders,
            body: JSON.stringify({ error: "record_id is required" }),
          };
        }

        // Get record details for audit log
        const record = await mysql.query("SELECT * FROM records WHERE record_id = ?", [recordId]);
        if (record.length === 0) {
          return {
            statusCode: 404,
            headers: responseHeaders,
            body: JSON.stringify({ error: "Record not found" }),
          };
        }

        await mysql.query("DELETE FROM records WHERE record_id = ?", [recordId]);
        await logAuditAction(userId, 'DELETE', 'record', parseInt(recordId), record[0]);
        await mysql.end();

        return {
          statusCode: 200,
          headers: responseHeaders,
          body: JSON.stringify({ message: "Record deleted", record_id: recordId }),
        };
      } catch (error) {
        console.error("Error deleting record:", error);
        return {
          statusCode: 500,
          headers: responseHeaders,
          body: JSON.stringify({ error: `Failed to delete record: ${error.message}` }),
        };
      }

    default:
      return {
        statusCode: 405,
        headers: responseHeaders,
        body: JSON.stringify({ error: `Method ${event.httpMethod} not allowed` }),
      };
  }
};

// ============ REFERRALS HANDLER ============
exports.AdminReferralsHandler = async (event) => {
  console.info("AdminReferrals received:", event.httpMethod, event.path);

  // Handle OPTIONS preflight BEFORE auth check
  if (event.httpMethod === "OPTIONS") {
    return { statusCode: 200, headers: responseHeaders, body: JSON.stringify({ statusText: "OK" }) };
  }

  if (!isAdmin(event)) {
    return {
      statusCode: 403,
      headers: responseHeaders,
      body: JSON.stringify({ error: "Forbidden: Admin access required" }),
    };
  }

  const userId = event.requestContext?.authorizer?.sub;

  switch (event.httpMethod) {
    case "GET":
      try {
        const limit = parseInt(event.queryStringParameters?.limit) || 100;
        const offset = parseInt(event.queryStringParameters?.offset) || 0;
        const pendingOnly = event.queryStringParameters?.pending === 'true';

        let whereClause = pendingOnly ? "WHERE r.admin_approved = 0 AND r.archived_at IS NULL" : "";

        const results = await mysql.query(`
          SELECT
            r.referral_id,
            r.card_id,
            r.referral_link,
            r.submitter_id,
            r.submit_datetime,
            r.admin_approved,
            r.archived_at,
            r.archived_reason,
            r.last_validated_at,
            r.validation_status,
            r.validation_consecutive_failures,
            c.card_name,
            c.card_image_link,
            c.bank,
            c.card_referral_link,
            COALESCE(stats.impressions, 0) as impressions,
            COALESCE(stats.clicks, 0) as clicks,
            COALESCE(stats.unique_clicks, 0) as unique_clicks
          FROM referrals r
          JOIN cards c ON r.card_id = c.card_id
          LEFT JOIN (
            SELECT referral_id,
              SUM(CASE WHEN event_type = 'impression' THEN 1 ELSE 0 END) as impressions,
              SUM(CASE WHEN event_type = 'click' THEN 1 ELSE 0 END) as clicks,
              COUNT(DISTINCT CASE WHEN event_type = 'click'
                THEN COALESCE(user_id, ip_hash) END) as unique_clicks
            FROM referral_stats
            GROUP BY referral_id
          ) stats ON r.referral_id = stats.referral_id
          ${whereClause}
          ORDER BY (r.admin_approved = 0 AND r.archived_at IS NULL) DESC, r.submit_datetime DESC
          LIMIT ? OFFSET ?
        `, [limit, offset]);

        const countQuery = pendingOnly
          ? "SELECT COUNT(*) as total FROM referrals WHERE admin_approved = 0 AND archived_at IS NULL"
          : "SELECT COUNT(*) as total FROM referrals";
        const countResult = await mysql.query(countQuery);

        // Context for the approve/reject decision: how long the submitter has
        // been around, their records, how many are held, and any risk flags.
        // Best effort, like the records list.
        try {
          const contexts = await loadSubmitterContexts(mysql, results.map((r) => r.submitter_id));
          const allRecords = [...contexts.values()].flatMap((c) => c.records);
          const cardStats = await loadCardStatsMap(mysql, allRecords.map((r) => r.card_id));
          const summaries = new Map();
          for (const [id, ctx] of contexts) summaries.set(id, summarizeSubmitter(ctx, cardStats));
          for (const row of results) {
            row.submitter_risk = summaries.get(row.submitter_id) || null;
          }
        } catch (riskError) {
          console.error("Error scoring referral submitters:", riskError);
        }
        await mysql.end();

        return {
          statusCode: 200,
          headers: responseHeaders,
          body: JSON.stringify({
            referrals: results,
            total: countResult[0].total,
            limit,
            offset
          }),
        };
      } catch (error) {
        console.error("Error fetching referrals:", error);
        return {
          statusCode: 500,
          headers: responseHeaders,
          body: JSON.stringify({ error: `Failed to fetch referrals: ${error.message}` }),
        };
      }

    case "PUT":
      try {
        const body = JSON.parse(event.body);
        const { referral_id, approved, referral_link, archived, rejected } = body;

        if (!referral_id) {
          return {
            statusCode: 400,
            headers: responseHeaders,
            body: JSON.stringify({ error: "referral_id is required" }),
          };
        }

        // Validate the link whenever an admin edits/sets it (same guard as the
        // user-facing submit path). Skip when no link is being changed.
        if (referral_link !== undefined && referral_link !== null && referral_link !== "") {
          const linkError = validateReferralLink(referral_link);
          if (linkError) {
            return {
              statusCode: 400,
              headers: responseHeaders,
              body: JSON.stringify({ error: linkError }),
            };
          }
        }

        // Get referral details for audit log
        const referral = await mysql.query("SELECT * FROM referrals WHERE referral_id = ?", [referral_id]);
        if (referral.length === 0) {
          return {
            statusCode: 404,
            headers: responseHeaders,
            body: JSON.stringify({ error: "Referral not found" }),
          };
        }

        // Reject: the decided "no" for a referral, instead of deleting it.
        // Unapproved + archived with a `rejected:` reason, so it never serves
        // on a card page, leaves the pending queue, and keeps its row (and
        // click history) for the audit trail. The submitter is not told; the
        // link just drops out of their active list. Restore (archived: false)
        // is the undo: it clears the reason and puts the link back to pending.
        if (rejected === true) {
          await mysql.query(
            `UPDATE referrals
             SET admin_approved = 0,
                 archived_at = ?,
                 archived_reason = ?
             WHERE referral_id = ?`,
            [new Date(), REFERRAL_REJECTED_REASON, referral_id]
          );
          await logAuditAction(userId, 'REJECT', 'referral', referral_id, referral[0]);
          await mysql.end();
          return {
            statusCode: 200,
            headers: responseHeaders,
            body: JSON.stringify({ message: "Referral rejected", referral_id }),
          };
        }

        // Handle archive/unarchive
        if (archived !== undefined) {
          if (archived) {
            await mysql.query(
              "UPDATE referrals SET archived_at = ? WHERE referral_id = ?",
              [new Date(), referral_id]
            );
          } else {
            // Restore wipes the validator's state along with the archive.
            // Leaving validation_consecutive_failures at the threshold would
            // let a single later miss re-archive the link and re-email its
            // owner. last_validated_at = NULL puts the link at the front of
            // the next validation batch, so it is re-checked right away.
            await mysql.query(
              `UPDATE referrals
               SET archived_at = NULL,
                   archived_reason = NULL,
                   validation_status = NULL,
                   validation_consecutive_failures = 0,
                   last_validated_at = NULL
               WHERE referral_id = ?`,
              [referral_id]
            );
          }
          await logAuditAction(userId, archived ? 'ARCHIVE' : 'UNARCHIVE', 'referral', referral_id, referral[0]);
        }

        // Handle approval and link update
        if (approved !== undefined) {
          if (referral_link) {
            await mysql.query(
              "UPDATE referrals SET admin_approved = ?, referral_link = ? WHERE referral_id = ?",
              [approved ? 1 : 0, referral_link, referral_id]
            );
          } else {
            await mysql.query(
              "UPDATE referrals SET admin_approved = ? WHERE referral_id = ?",
              [approved ? 1 : 0, referral_id]
            );
          }
          const auditDetails = referral_link
            ? { ...referral[0], updated_referral_link: referral_link }
            : referral[0];
          await logAuditAction(userId, approved ? 'APPROVE' : 'UNAPPROVE', 'referral', referral_id, auditDetails);
        }
        await mysql.end();

        return {
          statusCode: 200,
          headers: responseHeaders,
          body: JSON.stringify({
            message: approved === undefined && archived !== undefined
              ? (archived ? "Referral archived" : "Referral restored")
              : (approved ? "Referral approved" : "Referral unapproved"),
            referral_id
          }),
        };
      } catch (error) {
        console.error("Error updating referral:", error);
        return {
          statusCode: 500,
          headers: responseHeaders,
          body: JSON.stringify({ error: `Failed to update referral: ${error.message}` }),
        };
      }

    case "DELETE":
      try {
        const referralId = event.queryStringParameters?.referral_id;
        if (!referralId) {
          return {
            statusCode: 400,
            headers: responseHeaders,
            body: JSON.stringify({ error: "referral_id is required" }),
          };
        }

        // Get referral details for audit log
        const referral = await mysql.query("SELECT * FROM referrals WHERE referral_id = ?", [referralId]);
        if (referral.length === 0) {
          return {
            statusCode: 404,
            headers: responseHeaders,
            body: JSON.stringify({ error: "Referral not found" }),
          };
        }

        await mysql.query("DELETE FROM referral_stats WHERE referral_id = ?", [referralId]);
        await mysql.query("DELETE FROM referrals WHERE referral_id = ?", [referralId]);
        await logAuditAction(userId, 'DELETE', 'referral', parseInt(referralId), referral[0]);
        await mysql.end();

        return {
          statusCode: 200,
          headers: responseHeaders,
          body: JSON.stringify({ message: "Referral deleted", referral_id: referralId }),
        };
      } catch (error) {
        console.error("Error deleting referral:", error);
        return {
          statusCode: 500,
          headers: responseHeaders,
          body: JSON.stringify({ error: `Failed to delete referral: ${error.message}` }),
        };
      }

    default:
      return {
        statusCode: 405,
        headers: responseHeaders,
        body: JSON.stringify({ error: `Method ${event.httpMethod} not allowed` }),
      };
  }
};

// ============ SEARCHES HANDLER ============
exports.AdminSearchesHandler = async (event) => {
  console.info("AdminSearches received:", event.httpMethod, event.path);

  if (event.httpMethod === "OPTIONS") {
    return { statusCode: 200, headers: responseHeaders, body: JSON.stringify({ statusText: "OK" }) };
  }

  if (!isAdmin(event)) {
    return {
      statusCode: 403,
      headers: responseHeaders,
      body: JSON.stringify({ error: "Forbidden: Admin access required" }),
    };
  }

  if (event.httpMethod !== "GET") {
    return { statusCode: 405, headers: responseHeaders, body: JSON.stringify({ error: "Method not allowed" }) };
  }

  try {
    const limit = parseInt(event.queryStringParameters?.limit) || 100;
    const offset = parseInt(event.queryStringParameters?.offset) || 0;

    const results = await mysql.query(`
      SELECT *
      FROM approval_searches
      ORDER BY created_at DESC
      LIMIT ? OFFSET ?
    `, [limit, offset]);

    const countResult = await mysql.query("SELECT COUNT(*) as total FROM approval_searches");
    await mysql.end();

    return {
      statusCode: 200,
      headers: responseHeaders,
      body: JSON.stringify({
        searches: results,
        total: countResult[0].total,
        limit,
        offset
      }),
    };
  } catch (error) {
    console.error("Error fetching searches:", error);
    return {
      statusCode: 500,
      headers: responseHeaders,
      body: JSON.stringify({ error: `Failed to fetch searches: ${error.message}` }),
    };
  }
};

// ============ USER LOOKUP HANDLER ============
exports.AdminUserLookupHandler = async (event) => {
  console.info("AdminUserLookup received:", event.httpMethod, event.path);

  if (event.httpMethod === "OPTIONS") {
    return { statusCode: 200, headers: responseHeaders, body: JSON.stringify({ statusText: "OK" }) };
  }

  if (!isAdmin(event)) {
    return {
      statusCode: 403,
      headers: responseHeaders,
      body: JSON.stringify({ error: "Forbidden: Admin access required" }),
    };
  }

  if (event.httpMethod !== "GET") {
    return { statusCode: 405, headers: responseHeaders, body: JSON.stringify({ error: "Method not allowed" }) };
  }

  const userId = event.queryStringParameters?.user_id;
  if (!userId) {
    return {
      statusCode: 400,
      headers: responseHeaders,
      body: JSON.stringify({ error: "user_id query parameter is required" }),
    };
  }

  try {
    const [records, searches, wallet, referrals] = await Promise.all([
      mysql.query(`
        SELECT r.*, c.card_name, c.card_image_link, c.bank
        FROM records r
        JOIN cards c ON r.card_id = c.card_id
        WHERE r.submitter_id = ?
        ORDER BY r.submit_datetime DESC
      `, [userId]),
      mysql.query(`
        SELECT * FROM approval_searches
        WHERE user_id = ?
        ORDER BY created_at DESC
      `, [userId]),
      mysql.query(`
        SELECT uc.*, c.card_name, c.card_image_link, c.bank
        FROM user_cards uc
        JOIN cards c ON uc.card_id = c.card_id
        WHERE uc.user_id = ?
        ORDER BY uc.created_at DESC
      `, [userId]),
      mysql.query(`
        SELECT r.*, c.card_name, c.card_image_link, c.bank,
          COALESCE(stats.impressions, 0) as impressions,
          COALESCE(stats.clicks, 0) as clicks,
          COALESCE(stats.unique_clicks, 0) as unique_clicks
        FROM referrals r
        JOIN cards c ON r.card_id = c.card_id
        LEFT JOIN (
          SELECT referral_id,
            SUM(CASE WHEN event_type = 'impression' THEN 1 ELSE 0 END) as impressions,
            SUM(CASE WHEN event_type = 'click' THEN 1 ELSE 0 END) as clicks,
            COUNT(DISTINCT CASE WHEN event_type = 'click'
              THEN COALESCE(user_id, ip_hash) END) as unique_clicks
          FROM referral_stats
          GROUP BY referral_id
        ) stats ON r.referral_id = stats.referral_id
        WHERE r.submitter_id = ?
        ORDER BY r.submit_datetime DESC
      `, [userId]),
    ]);

    await mysql.end();

    return {
      statusCode: 200,
      headers: responseHeaders,
      body: JSON.stringify({
        user_id: userId,
        records,
        searches,
        wallet,
        referrals
      }),
    };
  } catch (error) {
    console.error("Error looking up user:", error);
    return {
      statusCode: 500,
      headers: responseHeaders,
      body: JSON.stringify({ error: `Failed to look up user: ${error.message}` }),
    };
  }
};

// ============ GRAPHS HANDLER ============
exports.AdminGraphsHandler = async (event) => {
  console.info("AdminGraphs received:", event.httpMethod, event.path);

  if (event.httpMethod === "OPTIONS") {
    return { statusCode: 200, headers: responseHeaders, body: JSON.stringify({ statusText: "OK" }) };
  }

  if (!isAdmin(event)) {
    return {
      statusCode: 403,
      headers: responseHeaders,
      body: JSON.stringify({ error: "Forbidden: Admin access required" }),
    };
  }

  if (event.httpMethod !== "GET") {
    return { statusCode: 405, headers: responseHeaders, body: JSON.stringify({ error: "Method not allowed" }) };
  }

  try {
    const days = Math.min(parseInt(event.queryStringParameters?.days) || 30, 365);

    const [recordsDaily, searchesDaily, referralsDaily, dauDaily] = await Promise.all([
      mysql.query(`
        SELECT DATE(submit_datetime) as date, COUNT(*) as count
        FROM records
        WHERE submit_datetime >= DATE_SUB(CURDATE(), INTERVAL ? DAY)
        GROUP BY DATE(submit_datetime)
        ORDER BY date ASC
      `, [days]),
      mysql.query(`
        SELECT DATE(created_at) as date, COUNT(*) as count
        FROM approval_searches
        WHERE created_at >= DATE_SUB(CURDATE(), INTERVAL ? DAY)
        GROUP BY DATE(created_at)
        ORDER BY date ASC
      `, [days]),
      mysql.query(`
        SELECT DATE(submit_datetime) as date, COUNT(*) as count
        FROM referrals
        WHERE submit_datetime >= DATE_SUB(CURDATE(), INTERVAL ? DAY)
        GROUP BY DATE(submit_datetime)
        ORDER BY date ASC
      `, [days]),
      mysql.query(`
        SELECT date, SUM(unique_users) as count FROM (
          SELECT DATE(submit_datetime) as date, COUNT(DISTINCT submitter_id) as unique_users
          FROM records
          WHERE submit_datetime >= DATE_SUB(CURDATE(), INTERVAL ? DAY)
          GROUP BY DATE(submit_datetime)
          UNION ALL
          SELECT DATE(created_at) as date, COUNT(DISTINCT user_id) as unique_users
          FROM approval_searches
          WHERE created_at >= DATE_SUB(CURDATE(), INTERVAL ? DAY)
          GROUP BY DATE(created_at)
        ) combined
        GROUP BY date
        ORDER BY date ASC
      `, [days, days]),
    ]);

    await mysql.end();

    return {
      statusCode: 200,
      headers: responseHeaders,
      body: JSON.stringify({
        records_daily: recordsDaily,
        searches_daily: searchesDaily,
        referrals_daily: referralsDaily,
        dau_daily: dauDaily,
      }),
    };
  } catch (error) {
    console.error("Error fetching graphs:", error);
    return {
      statusCode: 500,
      headers: responseHeaders,
      body: JSON.stringify({ error: `Failed to fetch graphs: ${error.message}` }),
    };
  }
};

// ============ AUDIT LOG HANDLER ============
exports.AdminAuditHandler = async (event) => {
  console.info("AdminAudit received:", event.httpMethod, event.path);

  // Handle OPTIONS preflight BEFORE auth check
  if (event.httpMethod === "OPTIONS") {
    return { statusCode: 200, headers: responseHeaders, body: JSON.stringify({ statusText: "OK" }) };
  }

  if (!isAdmin(event)) {
    return {
      statusCode: 403,
      headers: responseHeaders,
      body: JSON.stringify({ error: "Forbidden: Admin access required" }),
    };
  }

  if (event.httpMethod !== "GET") {
    return { statusCode: 405, headers: responseHeaders, body: JSON.stringify({ error: "Method not allowed" }) };
  }

  try {
    const limit = parseInt(event.queryStringParameters?.limit) || 100;
    const offset = parseInt(event.queryStringParameters?.offset) || 0;

    const results = await mysql.query(`
      SELECT a.*
      FROM audit_log a
      ORDER BY a.created_at DESC
      LIMIT ? OFFSET ?
    `, [limit, offset]);

    const countResult = await mysql.query("SELECT COUNT(*) as total FROM audit_log");
    await mysql.end();

    return {
      statusCode: 200,
      headers: responseHeaders,
      body: JSON.stringify({
        logs: results,
        total: countResult[0].total,
        limit,
        offset
      }),
    };
  } catch (error) {
    console.error("Error fetching audit log:", error);
    return {
      statusCode: 500,
      headers: responseHeaders,
      body: JSON.stringify({ error: `Failed to fetch audit log: ${error.message}` }),
    };
  }
};
