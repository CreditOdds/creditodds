// Admin "reject" for data points and referrals: the decided "no" that keeps
// the row instead of deleting it.

jest.mock("../src/db", () => ({ query: jest.fn(), end: jest.fn() }));
jest.mock("../src/lib/audit-log", () => ({ logAuditAction: jest.fn() }));

const mysql = require("../src/db");
const { logAuditAction } = require("../src/lib/audit-log");
const { AdminRecordsHandler, AdminReferralsHandler, AdminStatsHandler } = require("../src/handlers/admin");

function adminEvent(method, body, query = null) {
  return {
    httpMethod: method,
    body: body === undefined ? null : JSON.stringify(body),
    headers: {},
    queryStringParameters: query,
    requestContext: { authorizer: { sub: "admin-1", admin: "true" } },
  };
}

beforeEach(() => {
  mysql.query.mockReset();
  mysql.end.mockReset();
  logAuditAction.mockReset();
  jest.spyOn(console, "info").mockImplementation(() => {});
});

afterEach(() => jest.restoreAllMocks());

describe("AdminReferralsHandler PUT rejected", () => {
  test("unapproves and archives with a rejected: reason, logs REJECT", async () => {
    const updates = [];
    mysql.query.mockImplementation(async (sql, params) => {
      if (/SELECT \* FROM referrals WHERE referral_id/.test(sql)) return [{ referral_id: 5, admin_approved: 0 }];
      if (/UPDATE referrals/.test(sql)) {
        updates.push({ sql, params });
        return { affectedRows: 1 };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
    const res = await AdminReferralsHandler(adminEvent("PUT", { referral_id: 5, rejected: true }));
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).message).toBe("Referral rejected");
    expect(updates).toHaveLength(1);
    expect(updates[0].sql).toMatch(/admin_approved = 0/);
    expect(updates[0].params[1]).toMatch(/^rejected:/);
    expect(updates[0].params[2]).toBe(5);
    expect(logAuditAction).toHaveBeenCalledWith("admin-1", "REJECT", "referral", 5, expect.anything());
  });

  test("404s an unknown referral without writing", async () => {
    mysql.query.mockImplementation(async (sql) => {
      if (/SELECT \* FROM referrals WHERE referral_id/.test(sql)) return [];
      throw new Error(`unexpected query: ${sql}`);
    });
    const res = await AdminReferralsHandler(adminEvent("PUT", { referral_id: 9, rejected: true }));
    expect(res.statusCode).toBe(404);
  });

  test("pending filter and queue order leave archived (rejected) rows out", async () => {
    const sqls = [];
    mysql.query.mockImplementation(async (sql) => {
      sqls.push(sql);
      if (/COUNT\(\*\) as total/.test(sql)) return [{ total: 0 }];
      return [];
    });
    jest.spyOn(console, "error").mockImplementation(() => {});
    const res = await AdminReferralsHandler(adminEvent("GET", undefined, { pending: "true" }));
    expect(res.statusCode).toBe(200);
    expect(sqls[0]).toMatch(/r\.admin_approved = 0 AND r\.archived_at IS NULL/);
    expect(sqls[0]).toMatch(/ORDER BY \(r\.admin_approved = 0 AND r\.archived_at IS NULL\) DESC/);
    expect(sqls[1]).toMatch(/admin_approved = 0 AND archived_at IS NULL/);
  });
});

describe("AdminRecordsHandler PUT admin_review", () => {
  function route(updates) {
    mysql.query.mockImplementation(async (sql, params) => {
      if (/SELECT \* FROM records WHERE record_id/.test(sql)) return [{ record_id: 3, admin_review: 0 }];
      if (/UPDATE records SET \?/.test(sql)) {
        updates.push(params[0]);
        return { affectedRows: 1 };
      }
      throw new Error(`unexpected query: ${sql}`);
    });
  }

  test("accepts 2 (rejected) and logs REJECT", async () => {
    const updates = [];
    route(updates);
    const res = await AdminRecordsHandler(adminEvent("PUT", { record_id: 3, admin_review: 2 }));
    expect(res.statusCode).toBe(200);
    expect(updates[0]).toEqual({ admin_review: 2 });
    expect(logAuditAction).toHaveBeenCalledWith("admin-1", "REJECT", "record", 3, expect.anything());
  });

  test("a release is still logged as UPDATE", async () => {
    const updates = [];
    route(updates);
    const res = await AdminRecordsHandler(adminEvent("PUT", { record_id: 3, admin_review: 1 }));
    expect(res.statusCode).toBe(200);
    expect(logAuditAction).toHaveBeenCalledWith("admin-1", "UPDATE", "record", 3, expect.anything());
  });

  test("rejects values outside 0/1/2", async () => {
    const updates = [];
    route(updates);
    jest.spyOn(console, "error").mockImplementation(() => {});
    const res = await AdminRecordsHandler(adminEvent("PUT", { record_id: 3, admin_review: 3 }));
    expect(res.statusCode).not.toBe(200);
    expect(updates).toHaveLength(0);
  });
});

describe("AdminStatsHandler", () => {
  test("pending referral count excludes archived (rejected) rows", async () => {
    const sqls = [];
    mysql.query.mockImplementation(async (sql) => {
      sqls.push(sql);
      return /GROUP BY/.test(sql) ? [] : [{ count: 0 }];
    });
    const res = await AdminStatsHandler(adminEvent("GET"));
    expect(res.statusCode).toBe(200);
    expect(sqls.some((s) => /FROM referrals WHERE admin_approved = 0 AND archived_at IS NULL/.test(s))).toBe(true);
  });
});
