// Handler wiring for the silent record-risk hold and server-side referral
// eligibility. The scoring itself is covered in record-risk.test.js; these
// check that the verdict reaches the INSERT and that the response is the
// same whether or not a record is held.

jest.mock("../src/db", () => ({ query: jest.fn(), end: jest.fn() }));

const mysql = require("../src/db");
const { UserRecordsHandler } = require("../src/handlers/user-records");
const { UserReferralsHandler } = require("../src/handlers/user-referrals");

const SUB = "user-abc";
const YEAR_AGO = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000);

function event(method, body) {
  return {
    httpMethod: method,
    body: JSON.stringify(body),
    headers: {},
    queryStringParameters: null,
    requestContext: { authorizer: { sub: SUB }, identity: { sourceIp: "203.0.113.9" } },
  };
}

function recordBody(overrides = {}) {
  return {
    card_id: 2,
    credit_score: 720,
    credit_score_source: 0,
    result: true,
    listed_income: 90000,
    length_credit: 8,
    starting_credit_limit: 9000,
    date_applied: "2026-11-01",
    bank_customer: false,
    inquiries_3: 0,
    inquiries_12: 1,
    inquiries_24: 2,
    ...overrides,
  };
}

// Route each query by its SQL text; `walletFirstSeen` controls account age.
function routeQueries({ walletFirstSeen = null, inserted }) {
  mysql.query.mockImplementation(async (sql, params) => {
    if (/SELECT COUNT\(\*\) as count FROM records/.test(sql)) return [{ count: 0 }];
    if (/SELECT record_id FROM records/.test(sql)) return [];
    if (/FROM records r JOIN cards c/.test(sql)) return [];
    if (/FROM referrals\s+WHERE submitter_id IN/.test(sql)) return [];
    if (/FROM user_cards\s+WHERE user_id IN/.test(sql)) {
      return walletFirstSeen ? [{ id: SUB, t: walletFirstSeen }] : [];
    }
    if (/FROM card_stats/.test(sql)) return [{ approved_median_credit_score: 715, approved_count: 50 }];
    if (/SELECT card_name, bank FROM cards/.test(sql)) return [{ card_name: "Capital One SavorOne", bank: "Capital One" }];
    if (/UPDATE records SET admin_review = 0/.test(sql)) return { affectedRows: 0 };
    if (/INSERT INTO records/.test(sql)) {
      inserted.push(params);
      return { insertId: 99 };
    }
    throw new Error(`unexpected query: ${sql}`);
  });
}

beforeEach(() => {
  mysql.query.mockReset();
  mysql.end.mockReset();
  jest.spyOn(console, "info").mockImplementation(() => {});
  jest.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => jest.restoreAllMocks());

describe("UserRecordsHandler POST", () => {
  test("an established account's ordinary record publishes", async () => {
    const inserted = [];
    routeQueries({ walletFirstSeen: YEAR_AGO, inserted });
    const res = await UserRecordsHandler(event("POST", recordBody()));
    expect(res.statusCode).toBe(200);
    expect(inserted[0].admin_review).toBe(1);
  });

  test("a 300-score approval is stored held, with the same success response", async () => {
    const inserted = [];
    routeQueries({ walletFirstSeen: YEAR_AGO, inserted });
    const res = await UserRecordsHandler(event("POST", recordBody({ credit_score: 300 })));
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ insertId: 99 });
    expect(inserted[0].admin_review).toBe(0);
    expect(mysql.query.mock.calls.some(([sql]) => /UPDATE records SET admin_review = 0/.test(sql))).toBe(true);
  });

  test("a recently rejected record keeps the account's next record held", async () => {
    const inserted = [];
    routeQueries({ walletFirstSeen: YEAR_AGO, inserted });
    const base = mysql.query.getMockImplementation();
    mysql.query.mockImplementation(async (sql, params) => {
      if (/FROM records r JOIN cards c/.test(sql)) {
        return [{
          record_id: 7, submitter_id: SUB, card_id: 3, credit_score: 700, result: 1,
          listed_income: 50000, starting_credit_limit: 2000, length_credit: 4,
          date_applied: new Date(Date.now() - 20 * 24 * 60 * 60 * 1000),
          submit_datetime: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000),
          admin_review: 2, card_name: "Discover it Cash Back", bank: "Discover",
        }];
      }
      return base(sql, params);
    });
    const res = await UserRecordsHandler(event("POST", recordBody()));
    expect(res.statusCode).toBe(200);
    expect(inserted[0].admin_review).toBe(0);
  });

  test("a scoring failure fails open and publishes", async () => {
    const inserted = [];
    routeQueries({ walletFirstSeen: YEAR_AGO, inserted });
    const base = mysql.query.getMockImplementation();
    mysql.query.mockImplementation(async (sql, params) => {
      if (/FROM card_stats/.test(sql)) throw new Error("boom");
      return base(sql, params);
    });
    jest.spyOn(console, "error").mockImplementation(() => {});
    const res = await UserRecordsHandler(event("POST", recordBody({ credit_score: 300 })));
    expect(res.statusCode).toBe(200);
    expect(inserted[0].admin_review).toBe(1);
  });
});

describe("UserReferralsHandler POST eligibility", () => {
  const body = { card_id: 2, referral_link: "https://i.capitalone.com/AbCdEf123" };

  test("rejects a card with no wallet entry and no record", async () => {
    mysql.query.mockImplementation(async (sql) => {
      if (/AS in_wallet/.test(sql)) return [{ in_wallet: 0, has_record: 0 }];
      throw new Error(`unexpected query: ${sql}`);
    });
    const res = await UserReferralsHandler(event("POST", body));
    expect(res.statusCode).toBe(400);
    expect(mysql.query.mock.calls.some(([sql]) => /INSERT INTO referrals/.test(sql))).toBe(false);
  });

  test("accepts a card that is in the wallet", async () => {
    mysql.query.mockImplementation(async (sql) => {
      if (/AS in_wallet/.test(sql)) return [{ in_wallet: 1, has_record: 0 }];
      if (/FROM referrals WHERE/.test(sql)) return [];
      if (/INSERT INTO referrals/.test(sql)) return { insertId: 7 };
      throw new Error(`unexpected query: ${sql}`);
    });
    const res = await UserReferralsHandler(event("POST", body));
    expect(res.statusCode).toBe(200);
  });
});

describe("UserRecordsHandler PATCH keeps the admin's verdict", () => {
  function patchEvent(body) {
    return { ...event("PATCH", body), queryStringParameters: { record_id: "41" } };
  }

  function routePatch(storedReview, updates) {
    routeQueries({ walletFirstSeen: YEAR_AGO, inserted: [] });
    const base = mysql.query.getMockImplementation();
    mysql.query.mockImplementation(async (sql, params) => {
      if (/SELECT card_id, admin_review FROM records/.test(sql)) return [{ card_id: 2, admin_review: storedReview }];
      if (/UPDATE records SET \? WHERE record_id/.test(sql)) {
        updates.push(params[0]);
        return { affectedRows: 1 };
      }
      return base(sql, params);
    });
  }

  test.each([
    ["rejected", 2],
    ["held", 0],
  ])("editing a %s record does not republish it", async (_label, stored) => {
    const updates = [];
    routePatch(stored, updates);
    const res = await UserRecordsHandler(patchEvent(recordBody()));
    expect(res.statusCode).toBe(200);
    expect(updates[0].admin_review).toBe(stored);
  });

  test("editing a published record with ordinary values keeps it published", async () => {
    const updates = [];
    routePatch(1, updates);
    const res = await UserRecordsHandler(patchEvent(recordBody()));
    expect(res.statusCode).toBe(200);
    expect(updates[0].admin_review).toBe(1);
  });
});

describe("UserReferralsHandler GET hides an admin rejection", () => {
  test("a rejected link comes back with no archived_reason", async () => {
    mysql.query.mockImplementation(async (sql) => {
      if (/FROM referrals r\s+JOIN cards c/.test(sql)) {
        return [
          { referral_id: 1, card_id: 2, archived_at: "2026-12-13", archived_reason: "rejected: admin" },
          { referral_id: 2, card_id: 3, archived_at: "2026-12-01", archived_reason: "auto: expired" },
        ];
      }
      if (/FROM referral_stats/.test(sql)) return [];
      throw new Error(`unexpected query: ${sql}`);
    });
    const res = await UserReferralsHandler({ ...event("GET"), body: null });
    expect(res.statusCode).toBe(200);
    const [submitted] = JSON.parse(res.body);
    expect(submitted[0].archived_reason).toBeNull();
    expect(submitted[1].archived_reason).toBe("auto: expired");
  });
});
