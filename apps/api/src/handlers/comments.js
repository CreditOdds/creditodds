// Comments on site content (articles, news and card pages).
//
// Routes (one Lambda, auth set per route in template.yml):
//   GET    /comments?content_type=article|news|card&content_key=<slug>   public, cached
//   POST   /comments                                            signed in
//   DELETE /comments/{id}                                       author or admin
//   GET    /admin/comments?status=pending|visible|removed|deleted|all   admin
//   PUT    /admin/comments  { comment_id, action }              admin
//
// Rows are soft-deleted only (see migrations/060_create_comments.sql for the
// status lifecycle). The public read never returns the body or author of a
// removed/deleted comment, and never returns a raw Firebase UID: authors are
// identified by the derived public handle.
const mysql = require("../db");
const { isAdmin } = require("../lib/admin-auth");
const { logAuditAction } = require("../lib/audit-log");
const { publicHandle } = require("../lib/public-handle");

// content_key is the article slug, news item id or card slug (all kebab-case).
const CONTENT_TYPES = ["article", "news", "card"];
const CONTENT_KEY_PATTERN = /^[a-z0-9][a-z0-9-]{0,190}$/;
const BODY_MAX = 2000;
const PER_MINUTE_LIMIT = 5;
const PER_DAY_LIMIT = 50;
const PUBLIC_READ_LIMIT = 2000;
const ADMIN_STATUSES = ["pending", "visible", "removed", "deleted"];

// Anything that looks like a link holds the comment for admin review: this is
// a referral-link site, so "use my link" spam is the expected abuse. Bare
// domains count too (refer.example.us, amzn.to/...), not just http(s) URLs.
const LINK_PATTERN =
  /(https?:\/\/|www\.)|\b[a-z0-9-]+(\.[a-z0-9-]+)*\.(com|net|org|io|co|us|me|ly|app|link|gl|info|biz|xyz|gg|to|page|site|online|ai|dev)\b/i;

const baseHeaders = {
  "Access-Control-Allow-Headers":
    "Content-Type,X-Amz-Date,X-Amz-Security-Token,x-api-key,Authorization,Origin,Host,X-Requested-With,Accept,Access-Control-Allow-Methods,Access-Control-Allow-Origin,Access-Control-Allow-Headers",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "DELETE,GET,HEAD,OPTIONS,PATCH,POST,PUT",
  "X-Requested-With": "*",
};
// Authenticated or mutating responses: never cached anywhere.
const privateHeaders = { ...baseHeaders, "Cache-Control": "no-store" };
// Public thread reads: CloudFront holds them briefly so bot traffic does not
// reach the DB on every page load. Signed-in viewers bypass with ?_=<ts>.
const publicReadHeaders = { ...baseHeaders, "Cache-Control": "public, max-age=0, s-maxage=30" };

function respond(statusCode, body, headers = privateHeaders) {
  return { statusCode, headers, body: JSON.stringify(body) };
}

function cleanBody(value) {
  if (typeof value !== "string") return null;
  const cleaned = value
    .replace(/\r\n?/g, "\n")
    // Drop control characters other than newline and tab.
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return cleaned.length > 0 ? cleaned : null;
}

function containsLink(text) {
  return LINK_PATTERN.test(text);
}

function toIso(value) {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

// Public shape of one comment. Tombstones (removed/deleted) keep their place
// in the tree so replies stay attached, but carry no body and no author.
// A visible comment whose author deleted their account has author: null.
function serializePublic(row) {
  const tombstone = row.status === "removed" || row.status === "deleted";
  let author = null;
  if (!tombstone && row.user_id) {
    const handle = publicHandle(row.user_id);
    author = {
      handle,
      avatar_seed: row.avatar_seed || handle,
      is_admin: Boolean(row.author_is_admin),
    };
  }
  return {
    id: row.comment_id,
    parent_id: row.parent_id || null,
    status: row.status,
    body: tombstone ? null : row.body,
    author,
    created_at: toIso(row.created_at),
  };
}

function serializeAdmin(row) {
  const handle = row.user_id ? publicHandle(row.user_id) : null;
  return {
    id: row.comment_id,
    content_type: row.content_type,
    content_key: row.content_key,
    parent_id: row.parent_id || null,
    status: row.status,
    body: row.body,
    user_id: row.user_id || null,
    handle,
    is_admin: Boolean(row.author_is_admin),
    created_at: toIso(row.created_at),
    moderated_at: toIso(row.moderated_at),
  };
}

function parseJson(body) {
  try {
    return JSON.parse(body || "{}");
  } catch {
    return null;
  }
}

// ---------- GET /comments ----------
async function listForContent(event) {
  const q = event.queryStringParameters || {};
  const contentType = q.content_type;
  const contentKey = q.content_key;
  if (!CONTENT_TYPES.includes(contentType) || !CONTENT_KEY_PATTERN.test(contentKey || "")) {
    return respond(400, { error: "Invalid content_type or content_key" });
  }
  const rows = await mysql.query(
    `SELECT c.comment_id, c.parent_id, c.user_id, c.author_is_admin, c.body,
            c.status, c.created_at, us.avatar_seed
       FROM comments c
       LEFT JOIN user_settings us ON us.user_id = c.user_id
      WHERE c.content_type = ? AND c.content_key = ? AND c.status <> 'pending'
      ORDER BY c.created_at ASC, c.comment_id ASC
      LIMIT ?`,
    [contentType, contentKey, PUBLIC_READ_LIMIT]
  );
  return respond(200, { comments: rows.map(serializePublic) }, publicReadHeaders);
}

// ---------- POST /comments ----------
async function createComment(event) {
  const auth = event.requestContext?.authorizer || {};
  const userId = auth.sub;
  if (!userId) return respond(401, { error: "Unauthorized" });
  if (auth.email_verified !== "true") {
    return respond(403, { error: "Verify your email address to comment", code: "email_unverified" });
  }

  const payload = parseJson(event.body);
  if (!payload) return respond(400, { error: "Invalid JSON" });

  const contentType = payload.content_type;
  const contentKey = payload.content_key;
  if (!CONTENT_TYPES.includes(contentType) || !CONTENT_KEY_PATTERN.test(contentKey || "")) {
    return respond(400, { error: "Invalid content_type or content_key" });
  }

  const body = cleanBody(payload.body);
  if (!body) return respond(400, { error: "Comment cannot be empty" });
  if (body.length > BODY_MAX) {
    return respond(400, { error: `Comments are limited to ${BODY_MAX} characters` });
  }

  let parentId = null;
  if (payload.parent_id !== undefined && payload.parent_id !== null) {
    parentId = Number(payload.parent_id);
    if (!Number.isInteger(parentId) || parentId <= 0) {
      return respond(400, { error: "Invalid parent_id" });
    }
    const parents = await mysql.query(
      `SELECT comment_id, content_type, content_key, status FROM comments WHERE comment_id = ? LIMIT 1`,
      [parentId]
    );
    const parent = parents[0];
    if (!parent || parent.content_type !== contentType || parent.content_key !== contentKey) {
      return respond(400, { error: "Parent comment not found" });
    }
    if (parent.status !== "visible") {
      return respond(409, { error: "That comment can no longer be replied to" });
    }
  }

  const admin = isAdmin(event);

  if (!admin) {
    const [counts] = await mysql.query(
      `SELECT
         SUM(created_at > NOW() - INTERVAL 1 MINUTE) AS last_minute,
         COUNT(*) AS last_day,
         SUM(content_type = ? AND content_key = ? AND body = ?) AS duplicates
       FROM comments
       WHERE user_id = ? AND created_at > NOW() - INTERVAL 1 DAY`,
      [contentType, contentKey, body, userId]
    );
    if (Number(counts?.duplicates) > 0) {
      return respond(409, { error: "You already posted that comment" });
    }
    if (Number(counts?.last_minute) >= PER_MINUTE_LIMIT) {
      return respond(429, { error: "You're commenting too fast. Try again in a minute." });
    }
    if (Number(counts?.last_day) >= PER_DAY_LIMIT) {
      return respond(429, { error: "Daily comment limit reached. Try again tomorrow." });
    }
  }

  const status = !admin && containsLink(body) ? "pending" : "visible";

  const result = await mysql.query(
    `INSERT INTO comments (content_type, content_key, parent_id, user_id, author_is_admin, body, status)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [contentType, contentKey, parentId, userId, admin ? 1 : 0, body, status]
  );

  const settings = await mysql.query(
    `SELECT avatar_seed FROM user_settings WHERE user_id = ? LIMIT 1`,
    [userId]
  );

  const comment = serializePublic({
    comment_id: result.insertId,
    parent_id: parentId,
    user_id: userId,
    author_is_admin: admin ? 1 : 0,
    body,
    status,
    created_at: new Date(),
    avatar_seed: settings[0]?.avatar_seed || null,
  });
  return respond(201, { comment, held_for_review: status === "pending" });
}

// ---------- DELETE /comments/{id} ----------
async function deleteComment(event) {
  const userId = event.requestContext?.authorizer?.sub;
  if (!userId) return respond(401, { error: "Unauthorized" });

  const commentId = Number(event.pathParameters?.id);
  if (!Number.isInteger(commentId) || commentId <= 0) {
    return respond(400, { error: "Invalid comment id" });
  }

  const rows = await mysql.query(
    `SELECT comment_id, user_id, status FROM comments WHERE comment_id = ? LIMIT 1`,
    [commentId]
  );
  const row = rows[0];
  if (!row) return respond(404, { error: "Comment not found" });

  if (row.user_id && row.user_id === userId) {
    if (row.status === "deleted" || row.status === "removed") {
      return respond(200, { id: commentId, status: row.status });
    }
    await mysql.query(
      `UPDATE comments SET status = 'deleted', moderated_at = NOW(), moderated_by = ? WHERE comment_id = ?`,
      [userId, commentId]
    );
    return respond(200, { id: commentId, status: "deleted" });
  }

  if (!isAdmin(event)) return respond(403, { error: "You can only delete your own comments" });

  // A comment its author already deleted stays deleted: flipping it to
  // 'removed' would let a later admin "restore" republish it.
  if (row.status === "deleted") return respond(200, { id: commentId, status: "deleted" });

  if (row.status !== "removed") {
    await mysql.query(
      `UPDATE comments SET status = 'removed', moderated_at = NOW(), moderated_by = ? WHERE comment_id = ?`,
      [userId, commentId]
    );
    await logAuditAction(userId, "REMOVE", "comment", commentId, { previous_status: row.status });
  }
  return respond(200, { id: commentId, status: "removed" });
}

// ---------- GET /admin/comments ----------
async function adminList(event) {
  const q = event.queryStringParameters || {};
  const status = q.status || "all";
  if (status !== "all" && !ADMIN_STATUSES.includes(status)) {
    return respond(400, { error: "Invalid status" });
  }
  const limit = Math.min(Math.max(parseInt(q.limit, 10) || 50, 1), 200);
  const offset = Math.max(parseInt(q.offset, 10) || 0, 0);

  const where = status === "all" ? "" : "WHERE status = ?";
  const params = status === "all" ? [] : [status];
  const [rows, totals, pending] = await Promise.all([
    mysql.query(
      `SELECT comment_id, content_type, content_key, parent_id, user_id, author_is_admin,
              body, status, created_at, moderated_at
         FROM comments ${where}
        ORDER BY created_at DESC, comment_id DESC
        LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    ),
    mysql.query(`SELECT COUNT(*) AS total FROM comments ${where}`, params),
    mysql.query(`SELECT COUNT(*) AS total FROM comments WHERE status = 'pending'`),
  ]);
  return respond(200, {
    comments: rows.map(serializeAdmin),
    total: Number(totals[0]?.total || 0),
    pending_count: Number(pending[0]?.total || 0),
  });
}

// ---------- PUT /admin/comments ----------
// approve: pending -> visible; remove: pending/visible -> removed;
// restore: removed -> visible. Author-deleted comments are never touched, so
// an admin can't republish something its author took down.
const ADMIN_ACTIONS = {
  approve: { from: ["pending"], to: "visible", audit: "APPROVE" },
  remove: { from: ["pending", "visible"], to: "removed", audit: "REMOVE" },
  restore: { from: ["removed"], to: "visible", audit: "RESTORE" },
};

async function adminModerate(event) {
  const adminId = event.requestContext?.authorizer?.sub;
  const payload = parseJson(event.body);
  if (!payload) return respond(400, { error: "Invalid JSON" });

  const commentId = Number(payload.comment_id);
  const action = ADMIN_ACTIONS[payload.action];
  if (!Number.isInteger(commentId) || commentId <= 0 || !action) {
    return respond(400, { error: "comment_id and a valid action (approve, remove, restore) are required" });
  }

  const rows = await mysql.query(
    `SELECT comment_id, status FROM comments WHERE comment_id = ? LIMIT 1`,
    [commentId]
  );
  const row = rows[0];
  if (!row) return respond(404, { error: "Comment not found" });
  if (!action.from.includes(row.status)) {
    return respond(409, { error: `Cannot ${payload.action} a comment that is ${row.status}` });
  }

  await mysql.query(
    `UPDATE comments SET status = ?, moderated_at = NOW(), moderated_by = ? WHERE comment_id = ?`,
    [action.to, adminId, commentId]
  );
  await logAuditAction(adminId, action.audit, "comment", commentId, { previous_status: row.status });
  return respond(200, { id: commentId, status: action.to });
}

exports.CommentsHandler = async (event) => {
  console.info("comments:", event.httpMethod, event.resource || event.path);
  if (event.httpMethod === "OPTIONS") return respond(200, { statusText: "OK" });

  const resource = event.resource || event.path || "";
  try {
    // The mysql driver connects as 3-byte utf8 by default, which mangles or
    // rejects emoji. This Lambda's connections switch to utf8mb4.
    await mysql.query("SET NAMES utf8mb4");
    if (resource.startsWith("/admin/comments")) {
      if (!isAdmin(event)) return respond(403, { error: "Admin access required" });
      if (event.httpMethod === "GET") return await adminList(event);
      if (event.httpMethod === "PUT") return await adminModerate(event);
    } else if (resource === "/comments/{id}" || /^\/comments\/[^/]+$/.test(resource)) {
      if (event.httpMethod === "DELETE") return await deleteComment(event);
    } else if (resource === "/comments") {
      if (event.httpMethod === "GET") return await listForContent(event);
      if (event.httpMethod === "POST") return await createComment(event);
    }
    return respond(405, { error: "Method not allowed" });
  } catch (error) {
    console.error("comments handler error:", error);
    return respond(500, { error: "Something went wrong" });
  } finally {
    await mysql.end();
  }
};

// Exported for tests.
exports._internal = { cleanBody, containsLink, serializePublic };
