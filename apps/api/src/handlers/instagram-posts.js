const mysql = require("../db");

const headers = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,OPTIONS",
  "Cache-Control": "no-store",
  "Content-Type": "application/json",
};

// Only expose local story paths and the JPEG that went to Instagram. Strip
// tracking parameters and never return queue text, arbitrary URLs or user IDs.
function publicPost(row) {
  let link;
  try {
    link = new URL(row.link_url);
  } catch {
    return null;
  }
  if (!["https://creditodds.com", "https://www.creditodds.com"].includes(link.origin)) return null;
  const path = link.pathname.replace(/\/$/, "");
  if (!/^\/(articles|news)\/[a-z0-9-]+$/.test(path)) return null;
  const image = row.image?.match(/^https:\/\/d2rswc0dd0ndyt\.cloudfront\.net\/social-images\/([a-zA-Z0-9_-]+\.jpe?g)$/i);
  if (!image) return null;
  return { path, image: image[1], postedAt: row.posted_at };
}

exports.InstagramPostsHandler = async (event) => {
  if (event.httpMethod === "OPTIONS") return { statusCode: 204, headers, body: "" };
  if (event.httpMethod !== "GET") return { statusCode: 405, headers, body: "" };

  try {
    // An Instagram success is final even if another network is still retrying.
    // Use that network's publication time, not the article date or queue time.
    const rows = await mysql.query(`
      SELECT p.link_url, COALESCE(p.instagram_image_url, p.image_url) AS image,
             DATE_FORMAT(r.attempted_at, '%Y-%m-%dT%H:%i:%sZ') AS posted_at
      FROM social_post_results r
      JOIN social_posts p ON p.id = r.post_id
      WHERE r.platform = 'instagram' AND r.status = 'success'
        AND r.attempted_at IS NOT NULL AND p.link_url IS NOT NULL
        AND p.source_type IN ('article', 'news')
      ORDER BY r.attempted_at DESC, r.id DESC
      LIMIT 500
    `);
    return {
      statusCode: 200,
      headers: { ...headers, "Cache-Control": "public, max-age=30, s-maxage=30" },
      body: JSON.stringify({ posts: rows.map(publicPost).filter(Boolean) }),
    };
  } catch (err) {
    console.error("Instagram feed unavailable", err.code);
    return { statusCode: 503, headers, body: JSON.stringify({ error: "Feed unavailable" }) };
  } finally {
    await mysql.end();
  }
};
