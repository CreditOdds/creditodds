// Tests for the article/news view counter's bot filter and per-visitor daily
// dedupe (src/handlers/content-view.js). The DB is mocked: we only check
// which statements run, so the dedupe insert gates the count increment.

jest.mock("../src/db", () => ({ query: jest.fn(), end: jest.fn() }));
const mysql = require("../src/db");
const { ContentViewHandler, isCountableUserAgent } = require("../src/handlers/content-view");

const CHROME =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";

function post({ ua = CHROME, ip = "198.51.100.7", key = "some-news" } = {}) {
  return {
    httpMethod: "POST",
    path: "/content-view",
    headers: { "User-Agent": ua, "X-Forwarded-For": `${ip}, 10.0.0.1` },
    requestContext: { identity: { sourceIp: "10.0.0.1" } },
    body: JSON.stringify({ content_type: "news", content_key: key }),
  };
}

const counted = () =>
  mysql.query.mock.calls.some(([sql]) => sql.includes("INSERT INTO content_view_counts"));

beforeEach(() => {
  jest.resetAllMocks();
  process.env.IP_HASH_PEPPER = "test-pepper";
  delete process.env.ORIGIN_VERIFY_SECRET;
  jest.spyOn(Math, "random").mockReturnValue(0.5); // never prune in tests
  jest.spyOn(console, "info").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => jest.restoreAllMocks());

describe("isCountableUserAgent", () => {
  test.each([
    [CHROME, true],
    ["Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1", true],
    [`"${CHROME}"`, false], // quote-wrapped UA from the Tor headless scraper
    ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.0.0 Safari/537.36", false],
    ["Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)", false],
    ["Mozilla/5.0 (Windows NT 10.0) Chrome/145.0.0.0 (compatible; meta-webindexer/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler))", false],
    ["curl/8.4.0", false],
    ["python-requests/2.32.3", false],
    ["", false],
  ])("%s -> %s", (ua, expected) => {
    expect(isCountableUserAgent(ua)).toBe(expected);
  });
});

describe("POST /content-view", () => {
  test("first view from a visitor today is counted", async () => {
    mysql.query.mockResolvedValueOnce({ affectedRows: 1 }).mockResolvedValueOnce({});
    const res = await ContentViewHandler(post());
    expect(res.statusCode).toBe(200);
    expect(mysql.query.mock.calls[0][0]).toContain("INSERT IGNORE INTO content_view_dedupe");
    // ip hash is a sha256 hex string, never the raw IP
    expect(mysql.query.mock.calls[0][1][2]).toMatch(/^[0-9a-f]{64}$/);
    expect(counted()).toBe(true);
  });

  test("repeat view from the same visitor today is not counted", async () => {
    mysql.query.mockResolvedValueOnce({ affectedRows: 0 });
    const res = await ContentViewHandler(post());
    expect(res.statusCode).toBe(200);
    expect(counted()).toBe(false);
    expect(mysql.end).toHaveBeenCalled();
  });

  test("bot and non-browser user agents skip the DB entirely", async () => {
    const res = await ContentViewHandler(post({ ua: `"${CHROME}"` }));
    expect(res.statusCode).toBe(200);
    expect(mysql.query).not.toHaveBeenCalled();
  });

  test("fails open when the dedupe table is missing", async () => {
    const err = Object.assign(new Error("Table doesn't exist"), { code: "ER_NO_SUCH_TABLE" });
    mysql.query.mockRejectedValueOnce(err).mockResolvedValueOnce({});
    const res = await ContentViewHandler(post());
    expect(res.statusCode).toBe(200);
    expect(counted()).toBe(true);
  });

  test("counts without dedupe when no pepper is configured", async () => {
    delete process.env.IP_HASH_PEPPER;
    mysql.query.mockResolvedValueOnce({});
    await ContentViewHandler(post());
    expect(mysql.query).toHaveBeenCalledTimes(1);
    expect(counted()).toBe(true);
  });
});
