// POST /followup-optout { token } — the "Stop follow-up emails" link.
//
// Unauthenticated on purpose: the person clicking is usually not signed in.
// The token is the 192-bit random value stored on the user's followup_emails
// row and embedded in their email, so holding it is the proof. Setting
// opted_out_at on any row removes the user from every future follow-up kind
// (see the candidate query in odds-check-followup.js). It does NOT touch
// the Brevo newsletter subscription; that has its own unsubscribe link.
//
// POST only, and the page asks for a button press first, so a mail scanner
// that merely fetches links in an email cannot opt anyone out.
//
// Always answers 200 for a well-formed token whether or not it matched, so
// the endpoint cannot be used to probe which tokens exist.

const mysql = require("../db");

const responseHeaders = {
  "Cache-Control": "no-store",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Allow-Methods": "POST,OPTIONS",
};

function reply(statusCode, body) {
  return { statusCode, headers: responseHeaders, body: JSON.stringify(body) };
}

const TOKEN_RE = /^[a-f0-9]{48}$/;

exports.FollowupOptoutHandler = async (event) => {
  if (event.httpMethod === "OPTIONS") {
    return { statusCode: 200, headers: responseHeaders, body: "" };
  }
  if (event.httpMethod !== "POST") {
    return reply(405, { error: "Method not allowed" });
  }

  let token = "";
  try {
    token = String((event.body ? JSON.parse(event.body) : {}).token || "");
  } catch {
    return reply(400, { error: "Invalid JSON" });
  }
  if (!TOKEN_RE.test(token)) {
    return reply(400, { error: "Invalid link" });
  }

  try {
    await mysql.query(
      "UPDATE followup_emails SET opted_out_at = COALESCE(opted_out_at, NOW()) WHERE token = ?",
      [token],
    );
    return reply(200, { ok: true });
  } catch (err) {
    console.error("followup-optout failed:", err.message);
    return reply(500, { error: "Could not save your preference. Please try again." });
  } finally {
    await mysql.end();
  }
};
