// Comments API: public read shape, posting rules, author vs admin delete,
// admin moderation transitions.

jest.mock("../src/db", () => ({ query: jest.fn(), end: jest.fn() }));
jest.mock("../src/lib/audit-log", () => ({ logAuditAction: jest.fn() }));

const mysql = require("../src/db");
const { logAuditAction } = require("../src/lib/audit-log");
const { CommentsHandler, _internal } = require("../src/handlers/comments");
const { publicHandle } = require("../src/lib/public-handle");

const ADMIN_UID = "zXOyHmGl7HStyAqEdLsgXLA5inS2";

function evt({ method, resource, body, query, pathParameters, auth }) {
  return {
    httpMethod: method,
    resource,
    path: resource,
    body: body === undefined ? null : JSON.stringify(body),
    headers: {},
    queryStringParameters: query || null,
    pathParameters: pathParameters || null,
    requestContext: auth ? { authorizer: auth } : {},
  };
}

const user = (sub, extra = {}) => ({ sub, email_verified: "true", admin: "false", ...extra });

beforeEach(() => {
  mysql.query.mockReset();
  mysql.end.mockReset();
  logAuditAction.mockReset();
  jest.spyOn(console, "info").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe("publicHandle", () => {
  test("is stable, prefixed and does not contain the uid", () => {
    const h = publicHandle("abc123");
    expect(h).toMatch(/^user_[0-9a-f]{8}$/);
    expect(publicHandle("abc123")).toBe(h);
    expect(h).not.toContain("abc123");
    expect(publicHandle(null)).toBeNull();
  });
});

describe("helpers", () => {
  test("cleanBody trims, normalizes newlines and strips control chars", () => {
    expect(_internal.cleanBody("  hi\r\n\r\n\r\n\r\nthere\u0007  ")).toBe("hi\n\nthere");
    expect(_internal.cleanBody("   ")).toBeNull();
    expect(_internal.cleanBody(42)).toBeNull();
  });

  test("containsLink catches urls and bare domains, not ordinary text", () => {
    expect(_internal.containsLink("see https://x.y/z")).toBe(true);
    expect(_internal.containsLink("go to www.example")).toBe(true);
    expect(_internal.containsLink("use refer.amex.us/abc")).toBe(true);
    expect(_internal.containsLink("amzn.to/3xyz")).toBe(true);
    expect(_internal.containsLink("Got approved at 720 FICO, e.g. 5/24 is fine. U.S. only")).toBe(false);
  });
});

describe("GET /comments", () => {
  test("hides body and author of tombstones, never leaks the uid", async () => {
    mysql.query.mockResolvedValueOnce({}).mockResolvedValueOnce([
      { comment_id: 1, parent_id: null, user_id: "uid-a", author_is_admin: 0, body: "hello", status: "visible", created_at: new Date("2026-12-01T00:00:00Z"), avatar_seed: null },
      { comment_id: 2, parent_id: 1, user_id: "uid-b", author_is_admin: 0, body: "spam", status: "removed", created_at: new Date("2026-12-01T00:01:00Z"), avatar_seed: "seed-b" },
      { comment_id: 3, parent_id: 1, user_id: null, author_is_admin: 0, body: "orphan", status: "visible", created_at: new Date("2026-12-01T00:02:00Z"), avatar_seed: null },
      { comment_id: 4, parent_id: null, user_id: ADMIN_UID, author_is_admin: 1, body: "official", status: "visible", created_at: new Date("2026-12-01T00:03:00Z"), avatar_seed: "custom" },
    ]);
    const res = await CommentsHandler(evt({ method: "GET", resource: "/comments", query: { content_type: "article", content_key: "my-post" } }));
    expect(res.statusCode).toBe(200);
    expect(res.headers["Cache-Control"]).toMatch(/s-maxage=30/);
    expect(res.body).not.toContain("uid-a");
    expect(res.body).not.toContain(ADMIN_UID);
    const { comments } = JSON.parse(res.body);
    expect(comments[0].author).toEqual({ handle: publicHandle("uid-a"), avatar_seed: publicHandle("uid-a"), is_admin: false });
    expect(comments[1]).toMatchObject({ status: "removed", body: null, author: null, parent_id: 1 });
    expect(comments[2]).toMatchObject({ status: "visible", body: "orphan", author: null });
    expect(comments[3].author).toMatchObject({ avatar_seed: "custom", is_admin: true });
    expect(mysql.query.mock.calls[0][0]).toBe("SET NAMES utf8mb4");
    expect(mysql.query.mock.calls[1][0]).toMatch(/status <> 'pending'/);
  });

  test("serves news threads too", async () => {
    mysql.query.mockResolvedValueOnce({}).mockResolvedValueOnce([]);
    const res = await CommentsHandler(evt({ method: "GET", resource: "/comments", query: { content_type: "news", content_key: "ebay-world-elite-mastercard-launch" } }));
    expect(res.statusCode).toBe(200);
    expect(mysql.query.mock.calls[1][1].slice(0, 2)).toEqual(["news", "ebay-world-elite-mastercard-launch"]);
  });

  test("serves card threads too", async () => {
    mysql.query.mockResolvedValueOnce({}).mockResolvedValueOnce([]);
    const res = await CommentsHandler(evt({ method: "GET", resource: "/comments", query: { content_type: "card", content_key: "chase-sapphire-preferred" } }));
    expect(res.statusCode).toBe(200);
  });

  test("rejects unknown content types", async () => {
    const res = await CommentsHandler(evt({ method: "GET", resource: "/comments", query: { content_type: "store", content_key: "x" } }));
    expect(res.statusCode).toBe(400);
    expect(mysql.query.mock.calls.filter(([sql]) => /FROM comments/.test(sql))).toHaveLength(0);
  });
});

describe("POST /comments", () => {
  const post = (body, auth = user("uid-a")) =>
    CommentsHandler(evt({ method: "POST", resource: "/comments", body, auth }));

  function mockPostQueries({ parent, counts = { last_minute: 0, last_day: 0, duplicates: 0 } } = {}) {
    const inserts = [];
    mysql.query.mockImplementation(async (sql, params) => {
      if (sql === "SET NAMES utf8mb4") return {};
      if (/SELECT comment_id, content_type, content_key, status FROM comments/.test(sql)) return parent ? [parent] : [];
      if (/COUNT\(\*\) AS last_day/.test(sql)) return [counts];
      if (/INSERT INTO comments/.test(sql)) {
        inserts.push(params);
        return { insertId: 99 };
      }
      if (/FROM user_settings/.test(sql)) return [];
      throw new Error(`unexpected query: ${sql}`);
    });
    return inserts;
  }

  test("requires a verified email", async () => {
    const res = await post({ content_type: "article", content_key: "p", body: "hi" }, user("uid-a", { email_verified: "false" }));
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body).code).toBe("email_unverified");
  });

  test("posts a visible comment", async () => {
    const inserts = mockPostQueries();
    const res = await post({ content_type: "article", content_key: "p", body: " Nice write-up " });
    expect(res.statusCode).toBe(201);
    const out = JSON.parse(res.body);
    expect(out.held_for_review).toBe(false);
    expect(out.comment).toMatchObject({ id: 99, body: "Nice write-up", status: "visible" });
    expect(inserts[0]).toEqual(["article", "p", null, "uid-a", 0, "Nice write-up", "visible"]);
  });

  test("holds comments with links for review", async () => {
    const inserts = mockPostQueries();
    const res = await post({ content_type: "article", content_key: "p", body: "my link: refer.example.com/x" });
    expect(JSON.parse(res.body).held_for_review).toBe(true);
    expect(inserts[0][6]).toBe("pending");
  });

  test("admins skip the link hold and rate limits, and get the badge", async () => {
    const inserts = mockPostQueries();
    const res = await post({ content_type: "article", content_key: "p", body: "see https://creditodds.com" }, user(ADMIN_UID));
    expect(res.statusCode).toBe(201);
    expect(inserts[0][4]).toBe(1);
    expect(inserts[0][6]).toBe("visible");
    expect(mysql.query.mock.calls.some(([sql]) => /last_day/.test(sql))).toBe(false);
  });

  test("rate limits per minute and per day, rejects duplicates", async () => {
    mockPostQueries({ counts: { last_minute: 5, last_day: 5, duplicates: 0 } });
    expect((await post({ content_type: "article", content_key: "p", body: "a" })).statusCode).toBe(429);
    mockPostQueries({ counts: { last_minute: 0, last_day: 50, duplicates: 0 } });
    expect((await post({ content_type: "article", content_key: "p", body: "a" })).statusCode).toBe(429);
    mockPostQueries({ counts: { last_minute: 0, last_day: 1, duplicates: 1 } });
    expect((await post({ content_type: "article", content_key: "p", body: "a" })).statusCode).toBe(409);
  });

  test("rejects over-long and empty bodies", async () => {
    mockPostQueries();
    expect((await post({ content_type: "article", content_key: "p", body: "x".repeat(2001) })).statusCode).toBe(400);
    expect((await post({ content_type: "article", content_key: "p", body: "   " })).statusCode).toBe(400);
  });

  test("replies must target a visible comment on the same article", async () => {
    mockPostQueries({ parent: { comment_id: 5, content_type: "article", content_key: "other", status: "visible" } });
    expect((await post({ content_type: "article", content_key: "p", parent_id: 5, body: "r" })).statusCode).toBe(400);
    mockPostQueries({ parent: { comment_id: 5, content_type: "article", content_key: "p", status: "removed" } });
    expect((await post({ content_type: "article", content_key: "p", parent_id: 5, body: "r" })).statusCode).toBe(409);
    const inserts = mockPostQueries({ parent: { comment_id: 5, content_type: "article", content_key: "p", status: "visible" } });
    expect((await post({ content_type: "article", content_key: "p", parent_id: 5, body: "r" })).statusCode).toBe(201);
    expect(inserts[0][2]).toBe(5);
  });
});

describe("DELETE /comments/{id}", () => {
  const del = (id, auth) =>
    CommentsHandler(evt({ method: "DELETE", resource: "/comments/{id}", pathParameters: { id: String(id) }, auth }));

  function mockRow(row) {
    const updates = [];
    mysql.query.mockImplementation(async (sql, params) => {
      if (sql === "SET NAMES utf8mb4") return {};
      if (/SELECT comment_id, user_id, status FROM comments/.test(sql)) return row ? [row] : [];
      if (/UPDATE comments/.test(sql)) {
        updates.push({ sql, params });
        return { affectedRows: 1 };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
    return updates;
  }

  test("author deletes own comment as 'deleted', no audit", async () => {
    const updates = mockRow({ comment_id: 7, user_id: "uid-a", status: "visible" });
    const res = await del(7, user("uid-a"));
    expect(JSON.parse(res.body).status).toBe("deleted");
    expect(updates[0].sql).toMatch(/status = 'deleted'/);
    expect(logAuditAction).not.toHaveBeenCalled();
  });

  test("other users cannot delete", async () => {
    const updates = mockRow({ comment_id: 7, user_id: "uid-a", status: "visible" });
    expect((await del(7, user("uid-b"))).statusCode).toBe(403);
    expect(updates).toHaveLength(0);
  });

  test("admin removal marks 'removed' and is audited", async () => {
    const updates = mockRow({ comment_id: 7, user_id: "uid-a", status: "visible" });
    const res = await del(7, user("admin-x", { admin: "true" }));
    expect(JSON.parse(res.body).status).toBe("removed");
    expect(updates[0].sql).toMatch(/status = 'removed'/);
    expect(logAuditAction).toHaveBeenCalledWith("admin-x", "REMOVE", "comment", 7, expect.anything());
  });

  test("admin cannot turn an author-deleted comment into a restorable removal", async () => {
    const updates = mockRow({ comment_id: 9, user_id: "uid-a", status: "deleted" });
    const res = await del(9, user(ADMIN_UID));
    expect(JSON.parse(res.body).status).toBe("deleted");
    expect(updates).toHaveLength(0);
    expect(logAuditAction).not.toHaveBeenCalled();
  });

  test("admin can remove a deleted-account comment", async () => {
    mockRow({ comment_id: 8, user_id: null, status: "visible" });
    expect(JSON.parse((await del(8, user(ADMIN_UID))).body).status).toBe("removed");
  });
});

describe("/admin/comments", () => {
  test("non-admins are refused", async () => {
    const res = await CommentsHandler(evt({ method: "GET", resource: "/admin/comments", auth: user("uid-a") }));
    expect(res.statusCode).toBe(403);
  });

  test("lists with handle and pending count", async () => {
    mysql.query
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce([{ comment_id: 1, content_type: "article", content_key: "p", parent_id: null, user_id: "uid-a", author_is_admin: 0, body: "x", status: "pending", created_at: new Date(), moderated_at: null }])
      .mockResolvedValueOnce([{ total: 1 }])
      .mockResolvedValueOnce([{ total: 1 }]);
    const res = await CommentsHandler(evt({ method: "GET", resource: "/admin/comments", query: { status: "pending" }, auth: user(ADMIN_UID) }));
    const out = JSON.parse(res.body);
    expect(out.pending_count).toBe(1);
    expect(out.comments[0].handle).toBe(publicHandle("uid-a"));
  });

  test("moderation transitions are enforced", async () => {
    const put = (body) => CommentsHandler(evt({ method: "PUT", resource: "/admin/comments", body, auth: user(ADMIN_UID) }));
    mysql.query.mockImplementation(async (sql) => {
      if (sql === "SET NAMES utf8mb4") return {};
      if (/SELECT comment_id, status FROM comments/.test(sql)) return [{ comment_id: 3, status: "visible" }];
      return { affectedRows: 1 };
    });
    expect((await put({ comment_id: 3, action: "approve" })).statusCode).toBe(409);
    expect((await put({ comment_id: 3, action: "restore" })).statusCode).toBe(409);
    expect(JSON.parse((await put({ comment_id: 3, action: "remove" })).body).status).toBe("removed");
    expect((await put({ comment_id: 3, action: "nuke" })).statusCode).toBe(400);
  });

  test("author-deleted comments cannot be removed or restored", async () => {
    const put = (body) => CommentsHandler(evt({ method: "PUT", resource: "/admin/comments", body, auth: user(ADMIN_UID) }));
    mysql.query.mockImplementation(async (sql) => {
      if (sql === "SET NAMES utf8mb4") return {};
      if (/SELECT comment_id, status FROM comments/.test(sql)) return [{ comment_id: 4, status: "deleted" }];
      throw new Error(`unexpected query: ${sql}`);
    });
    expect((await put({ comment_id: 4, action: "remove" })).statusCode).toBe(409);
    expect((await put({ comment_id: 4, action: "restore" })).statusCode).toBe(409);
  });
});
