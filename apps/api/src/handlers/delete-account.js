// Delete account handler - removes user data but keeps records (data points)
const mysql = require("../db");
const { initFirebase } = require('../lib/firebase-init');
const brevo = require('../lib/brevo');

// Shared init: uses FIREBASE_SERVICE_ACCOUNT_B64 when present, which is what
// makes the privileged deleteUser() call below actually succeed.
const admin = initFirebase();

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

exports.DeleteAccountHandler = async (event) => {
  console.info("DeleteAccount received:", event.httpMethod, event.path);

  if (event.httpMethod === "OPTIONS") {
    return {
      statusCode: 200,
      headers: responseHeaders,
      body: JSON.stringify({ statusText: "OK" }),
    };
  }

  if (event.httpMethod !== "DELETE") {
    return {
      statusCode: 405,
      headers: responseHeaders,
      body: JSON.stringify({ error: "Method not allowed" }),
    };
  }

  const userId = event.requestContext?.authorizer?.sub;
  if (!userId) {
    return {
      statusCode: 401,
      headers: responseHeaders,
      body: JSON.stringify({ error: "Unauthorized" }),
    };
  }

  try {
    // 1. Anonymize referrals (keep rows + referral_stats intact, remove user association)
    await mysql.query(
      "UPDATE referrals SET submitter_id = NULL WHERE submitter_id = ?",
      [userId]
    );

    // 2. Delete user's wallet entries
    await mysql.query(
      "DELETE FROM user_cards WHERE user_id = ?",
      [userId]
    );

    // 3. Anonymize records (keep data points but remove user association)
    await mysql.query(
      "UPDATE records SET submitter_id = NULL WHERE submitter_id = ?",
      [userId]
    );

    // 4. Anonymize comments: the text stays up (replies keep their context),
    // but the author shows as "Deleted user" once user_id is gone. Also clear
    // the UID from moderated_by (set when they deleted one of their own).
    // Tolerates the table not existing yet so account deletion never breaks
    // if this code ships before migration 060 runs.
    try {
      await mysql.query(
        "UPDATE comments SET user_id = NULL WHERE user_id = ?",
        [userId]
      );
      await mysql.query(
        "UPDATE comments SET moderated_by = NULL WHERE moderated_by = ?",
        [userId]
      );
    } catch (error) {
      if (error && error.code !== "ER_NO_SUCH_TABLE") throw error;
    }

    // 4b. Delete saved odds checks (credit score, income, credit history
    // tied to the uid). Nothing else reads them once the account is gone.
    await mysql.query(
      "DELETE FROM approval_searches WHERE user_id = ?",
      [userId]
    );

    // 4c. Delete the follow-up email send log. Tolerates the table not
    // existing yet so account deletion never breaks if this code ships
    // before its migration runs.
    try {
      await mysql.query(
        "DELETE FROM followup_emails WHERE user_id = ?",
        [userId]
      );
    } catch (error) {
      if (error && error.code !== "ER_NO_SUCH_TABLE") throw error;
    }

    await mysql.end();

    // 5. Delete Firebase user account
    try {
      await admin.deleteUser(userId);
      console.info(`Firebase user ${userId} deleted successfully`);
    } catch (firebaseError) {
      // Log but don't fail if Firebase deletion fails
      // The user's data is already cleaned up
      console.error("Firebase user deletion failed:", firebaseError.message);
    }

    // 6. Remove from the newsletter audience (best-effort; the daily
    // newsletter-sync prune also catches this if the call fails here)
    const email = event.requestContext?.authorizer?.email;
    if (email && brevo.isConfigured()) {
      try {
        await brevo.deleteContact(email);
        console.info(`Brevo contact removed for ${userId}`);
      } catch (brevoError) {
        console.error("Brevo contact deletion failed:", brevoError.message);
      }
    }

    return {
      statusCode: 200,
      headers: responseHeaders,
      body: JSON.stringify({
        message: "Account deleted successfully",
        deleted: {
          wallet_entries: "all",
          referrals_anonymized: "all",
          records_anonymized: "all"
        }
      }),
    };
  } catch (error) {
    console.error("Error deleting account:", error);
    return {
      statusCode: 500,
      headers: responseHeaders,
      body: JSON.stringify({ error: `Failed to delete account: ${error.message}` }),
    };
  }
};
