// Track editorial (article + news) page views and return view counts.
// Mirrors card-view.js, but keys rows by content_type + content_key (string)
// since articles/news live in JSON, not the cards table.
const mysql = require("../db");
const { getClientIp, hashIp } = require("../click-identity");

const responseHeaders = {
  "Access-Control-Allow-Headers":
    "Content-Type,X-Amz-Date,X-Amz-Security-Token,x-api-key,Authorization,Origin,Host,X-Requested-With,Accept,Access-Control-Allow-Methods,Access-Control-Allow-Origin,Access-Control-Allow-Headers",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "DELETE,GET,HEAD,OPTIONS,PATCH,POST,PUT",
  "X-Requested-With": "*",
};

const VALID_TYPES = ["article", "news"];

// Every mainstream browser's User-Agent starts with "Mozilla/5.0 (". Anything
// else is a script, a library default, or a misconfigured headless client.
// The 2026-12 bot audit found a Tor-routed headless Chrome sending its UA
// wrapped in literal quote marks; it ran JS on ~1.9k news pages a week and
// made up most of the public news view counts.
const BROWSER_UA = /^Mozilla\/5\.0 \(/;
const BOT_UA = /bot|crawler|spider|scraper|headless|lighthouse|phantom|puppeteer|playwright|selenium/i;

function isCountableUserAgent(userAgent) {
  if (!userAgent || !BROWSER_UA.test(userAgent)) return false;
  return !BOT_UA.test(userAgent);
}

// Records that this visitor (hashed IP) has been counted for this item today.
// Returns true when the view is new and should be counted. Fails open: with no
// pepper/IP, or if the dedupe table is missing or erroring, the view counts as
// before, so a deploy that lands ahead of migration 059 doesn't drop views.
async function isFirstViewToday(event, contentType, contentKey) {
  const ipHash = hashIp(getClientIp(event));
  if (!ipHash) return true;
  try {
    const result = await mysql.query(
      `INSERT IGNORE INTO content_view_dedupe (view_date, content_type, content_key, ip_hash)
       VALUES (CURDATE(), ?, ?, ?)`,
      [contentType, contentKey, ipHash]
    );
    // Occasionally prune old days so the table stays a few days deep.
    if (Math.random() < 0.01) {
      await mysql.query(
        `DELETE FROM content_view_dedupe WHERE view_date < CURDATE() - INTERVAL 2 DAY LIMIT 5000`
      );
    }
    return (result?.affectedRows ?? 1) > 0;
  } catch (error) {
    console.warn("content-view dedupe unavailable, counting view:", error.code || error.message);
    return true;
  }
}

exports.isCountableUserAgent = isCountableUserAgent;

exports.ContentViewHandler = async (event) => {
  console.info("received:", event.httpMethod, event.path);

  let response = {};

  switch (event.httpMethod) {
    case "OPTIONS":
      response = {
        statusCode: 200,
        headers: responseHeaders,
        body: JSON.stringify({ statusText: "OK" }),
      };
      break;

    case "POST":
      try {
        const body = JSON.parse(event.body);
        const { content_type, content_key } = body;

        if (!VALID_TYPES.includes(content_type)) {
          response = {
            statusCode: 400,
            headers: responseHeaders,
            body: JSON.stringify({ error: "content_type must be 'article' or 'news'" }),
          };
          break;
        }
        if (typeof content_key !== "string" || !content_key || content_key.length > 191) {
          response = {
            statusCode: 400,
            headers: responseHeaders,
            body: JSON.stringify({ error: "content_key must be a non-empty string (<=191 chars)" }),
          };
          break;
        }

        // Filter out bots and non-browser clients, then count each visitor
        // once per item per day. Skipped views still get a 200 so clients
        // can't tell they were dropped.
        const userAgent = event.headers?.['User-Agent'] || event.headers?.['user-agent'] || '';
        if (
          !isCountableUserAgent(userAgent) ||
          !(await isFirstViewToday(event, content_type, content_key))
        ) {
          await mysql.end();
          response = {
            statusCode: 200,
            headers: responseHeaders,
            body: JSON.stringify({ success: true }),
          };
          break;
        }

        await mysql.query(
          `INSERT INTO content_view_counts (content_type, content_key, view_date, view_count)
           VALUES (?, ?, CURDATE(), 1)
           ON DUPLICATE KEY UPDATE view_count = view_count + 1`,
          [content_type, content_key]
        );
        await mysql.end();

        response = {
          statusCode: 200,
          headers: responseHeaders,
          body: JSON.stringify({ success: true }),
        };
      } catch (error) {
        console.error("Error tracking content view:", error);
        response = {
          statusCode: 500,
          headers: responseHeaders,
          body: JSON.stringify({ error: "Failed to track view" }),
        };
      }
      break;

    case "GET":
      try {
        const period = event.queryStringParameters?.period;
        const typeFilter = event.queryStringParameters?.type;

        const where = [];
        const params = [];
        if (period && period !== '0') {
          const days = Math.min(Math.max(parseInt(period, 10) || 7, 1), 365);
          where.push(`view_date >= CURDATE() - INTERVAL ? DAY`);
          params.push(days);
        }
        if (VALID_TYPES.includes(typeFilter)) {
          where.push(`content_type = ?`);
          params.push(typeFilter);
        }
        const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

        const rows = await mysql.query(
          `SELECT content_type, content_key, SUM(view_count) AS views
           FROM content_view_counts
           ${whereSql}
           GROUP BY content_type, content_key`,
          params
        );
        await mysql.end();

        // Nested map: { article: { slug: count }, news: { id: count } }
        const views = { article: {}, news: {} };
        for (const row of rows) {
          if (!views[row.content_type]) views[row.content_type] = {};
          views[row.content_type][row.content_key] = Number(row.views);
        }

        response = {
          statusCode: 200,
          headers: responseHeaders,
          body: JSON.stringify({ views }),
        };
      } catch (error) {
        console.error("Error fetching content view counts:", error);
        response = {
          statusCode: 500,
          headers: responseHeaders,
          body: JSON.stringify({ error: "Failed to fetch view counts" }),
        };
      }
      break;

    default:
      response = {
        statusCode: 405,
        headers: responseHeaders,
        body: `ContentView only accepts GET and POST methods, you tried: ${event.httpMethod}`,
      };
      break;
  }

  console.info(`response from: ${event.path} statusCode: ${response.statusCode}`);
  return response;
};
