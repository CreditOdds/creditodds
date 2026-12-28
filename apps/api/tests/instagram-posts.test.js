jest.mock("../src/db", () => ({ query: jest.fn(), end: jest.fn() }));
const mysql = require("../src/db");
const { InstagramPostsHandler } = require("../src/handlers/instagram-posts");

const row = {
  link_url: "https://creditodds.com/articles/guide?utm_source=twitter",
  image: "https://d2rswc0dd0ndyt.cloudfront.net/social-images/abc-123.jpg",
  posted_at: "2026-12-28T21:30:00Z",
  instagram_text: "Private queue field",
};

beforeEach(() => jest.resetAllMocks());

test("uses the Instagram result and preserves posting order without exposing queue data", async () => {
  mysql.query.mockResolvedValue([{ ...row, link_url: "https://www.creditodds.com/news/update/" }, row]);
  const res = await InstagramPostsHandler({ httpMethod: "GET" });
  const [sql] = mysql.query.mock.calls[0];
  expect(sql).toMatch(/r.platform = 'instagram' AND r.status = 'success'/);
  expect(sql).toMatch(/ORDER BY r.attempted_at DESC, r.id DESC/);
  expect(sql).toContain("COALESCE(p.instagram_image_url, p.image_url)");
  expect(res.statusCode).toBe(200);
  expect(JSON.parse(res.body).posts).toEqual([
    { path: "/news/update", image: "abc-123.jpg", postedAt: row.posted_at },
    { path: "/articles/guide", image: "abc-123.jpg", postedAt: row.posted_at },
  ]);
  expect(mysql.end).toHaveBeenCalled();
});

test("never surfaces unrelated URLs, paths, or media", async () => {
  mysql.query.mockResolvedValue([
    { ...row, link_url: "https://creditodds.com.example.com/news/x" },
    { ...row, link_url: "https://creditodds.com/admin" },
    { ...row, link_url: "https://creditodds.com/articles/bad%2Fpath" },
    { ...row, link_url: "invalid" },
    { ...row, image: null },
    { ...row, image: "https://other.example/social-images/card.jpg" },
  ]);
  expect(JSON.parse((await InstagramPostsHandler({ httpMethod: "GET" })).body).posts).toEqual([]);
});

test("does not query on preflight or writes, and distinguishes an outage from an empty feed", async () => {
  expect((await InstagramPostsHandler({ httpMethod: "OPTIONS" })).statusCode).toBe(204);
  expect((await InstagramPostsHandler({ httpMethod: "POST" })).statusCode).toBe(405);
  expect(mysql.query).not.toHaveBeenCalled();
  const log = jest.spyOn(console, "error").mockImplementation(() => {});
  mysql.query.mockRejectedValue(new Error("private detail"));
  const res = await InstagramPostsHandler({ httpMethod: "GET" });
  log.mockRestore();
  expect(res.statusCode).toBe(503);
  expect(res.body).not.toContain("private detail");
  expect(res.headers["Cache-Control"]).toBe("no-store");
  expect(mysql.end).toHaveBeenCalled();
});
