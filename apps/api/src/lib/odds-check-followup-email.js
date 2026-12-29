// One-time "how did it go?" follow-up for people who checked their odds.
//
// Unlike the referral expiry notice (a service notice about the user's own
// content), this email ASKS for something, so it is treated as a
// solicitation: the sender (handlers/odds-check-followup.js) suppresses
// anyone unsubscribed from the newsletter, sends at most once per user ever,
// and every email carries its own stop link plus a footer saying why it was
// sent. This file only builds the message.
//
// cards: the cards this user clicked Apply on and has not reported a result
// for (may be empty). With cards, each row links straight to that card's
// submit form; without, the email falls back to a generic ask.

const SITE = "https://www.creditodds.com";
const EXPLORE_URL = `${SITE}/explore`;
const CARD_IMAGE_CDN = "https://d3ay3etzd1512y.cloudfront.net/card_images";

// Same family as the newsletter and referral templates.
const FONT_BODY = "'Inter',Helvetica,Arial,sans-serif";
const FONT_HEAD = "'Inter Tight','Inter',Helvetica,Arial,sans-serif";

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// The card page only opens the submit form for a signed-in visitor, so the
// link goes through /login, which bounces an already signed-in user straight
// on to the redirect target (same pattern the card page's own CTAs use).
function submitUrl(slug) {
  return `${SITE}/login?redirect=${encodeURIComponent(`/card/${slug}?submit=true`)}`;
}

function stopUrl(token) {
  return `${SITE}/email-preferences?t=${encodeURIComponent(token)}`;
}

// "the Chase Sapphire Preferred" but "The Platinum Card", never "the The".
function withArticle(name) {
  return /^the\s/i.test(name) ? name : `the ${name}`;
}

// "in November" for the month of the odds check. The email can go out
// anywhere from three weeks to six months after the check, so the copy names
// the month instead of claiming "a few weeks ago". UTC on purpose: stable
// regardless of where the Lambda runs.
function checkedWhen(checkedAt) {
  const d = checkedAt ? new Date(checkedAt) : null;
  if (!d || Number.isNaN(d.getTime())) return "a while back";
  return `in ${d.toLocaleString("en-US", { month: "long", timeZone: "UTC" })}`;
}

// cards: [{ card_name, slug, card_image_link }]
// checkedAt: Date (or parseable string) of the odds check being followed up.
function buildEmail({ cards = [], token, checkedAt }) {
  const single = cards.length === 1;
  const many = cards.length > 1;
  const stop = stopUrl(token);

  const subject = single
    ? `Did you apply for ${withArticle(cards[0].card_name)}?`
    : "Did you apply for a card? Tell us how it went";

  const headline = single
    ? `Did you apply for ${escapeHtml(withArticle(cards[0].card_name))}?`
    : many
      ? "Did you apply for any of these?"
      : "Did you apply for a card?";

  const preheader =
    "If you applied, sharing your result takes about a minute and helps the next person. This is a one-time email.";

  const intro =
    `You checked your approval odds on CreditOdds ${checkedWhen(checkedAt)}. Those odds come entirely from results that other people chose to share.`;
  const ask = cards.length
    ? `If you went ahead and applied, would you add your result? It takes about a minute.`
    : "If you went ahead and applied for a card, would you add your result? It takes about a minute.";
  const reassurance =
    "Denials are the hardest results to find and the most useful to the next person. Your credit details are never shown with your name or email.";
  const once = "This is the only time we will send this email.";

  const textContent = [
    "Hi,",
    "",
    intro,
    "",
    ask,
    "",
    ...(cards.length
      ? [
          ...cards.map((c) => `  - ${c.card_name}: ${submitUrl(c.slug)}`),
          "",
          `Applied for a different card? Find it here: ${EXPLORE_URL}`,
        ]
      : [`Find your card and share your result: ${EXPLORE_URL}`]),
    "",
    `Approved or denied, both help. ${reassurance}`,
    "",
    once,
    "",
    "The CreditOdds Team",
    "",
    "You are receiving this one-time email because you checked your approval odds at creditodds.com.",
    `Stop follow-up emails: ${stop}`,
    "CreditOdds, 400 E 75th St, New York, NY",
  ].join("\n");

  // One row per card: art thumbnail, name, and a text link into that card's
  // submit form. Thumbnail markup matches the referral email (degrades to a
  // lavender chip when images are blocked; alt is intentionally empty since
  // the card name is real text in the adjacent cell).
  const cardRows = cards
    .map((c) => {
      const name = escapeHtml(c.card_name);
      const thumb = c.card_image_link
        ? `<img src="${CARD_IMAGE_CDN}/${escapeHtml(c.card_image_link)}" width="64" height="40" alt="" style="display:block;width:64px;height:40px;object-fit:contain;border:0;border-radius:4px;background-color:#f0e9ff;font-size:0;line-height:0;color:transparent;">`
        : `<div style="width:14px;height:14px;border-radius:50%;background-color:#6d3fe8;font-size:0;line-height:0;">&nbsp;</div>`;
      return `<tr><td valign="middle" width="78" style="padding:0 14px 14px 0;">${thumb}</td><td valign="middle" style="font-family:${FONT_BODY};font-size:15px;line-height:1.5;color:#1a1330;font-weight:600;padding:0 0 14px;">${name}<div style="font-size:14px;font-weight:600;"><a href="${escapeHtml(submitUrl(c.slug))}" style="color:#6d3fe8;text-decoration:underline;">Share your result &#8594;</a></div></td></tr>`;
    })
    .join("\n        ");

  const cardsBlock = cards.length
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:6px 0 8px;">
        ${cardRows}
      </table>`
    : "";

  const cta = single
    ? `<a href="${escapeHtml(submitUrl(cards[0].slug))}" style="display:inline-block;background-color:#6d3fe8;color:#ffffff;text-decoration:none;font-family:${FONT_HEAD};font-weight:600;font-size:15px;padding:13px 26px;border-radius:10px;">Share Your Result &#8594;</a>`
    : many
      ? ""
      : `<a href="${EXPLORE_URL}" style="display:inline-block;background-color:#6d3fe8;color:#ffffff;text-decoration:none;font-family:${FONT_HEAD};font-weight:600;font-size:15px;padding:13px 26px;border-radius:10px;">Find Your Card &#8594;</a>`;

  const otherCard = cards.length
    ? `<p style="font-family:${FONT_BODY};font-size:14px;line-height:1.6;color:#6b6384;margin:${cta ? "18px" : "0"} 0 0;">Applied for a different card? <a href="${EXPLORE_URL}" style="color:#6d3fe8;">Find it here</a>.</p>`
    : "";

  const htmlContent = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<title>${escapeHtml(subject)}</title>
<style>
  /* Progressive enhancement only - all critical styles are inlined.
     Gmail ignores @import and CSS variables, so none are used below. */
  @import url('https://fonts.googleapis.com/css2?family=Inter+Tight:wght@400;500;600;700&family=Inter:wght@400;500;600;700&display=swap');
  body{margin:0;padding:0;}
  @media (max-width:600px){
    .px{padding-left:20px!important;padding-right:20px!important;}
    .h1{font-size:24px!important;}
  }
</style>
</head>
<body style="margin:0;padding:0;background-color:#f7f5fc;">
<div style="display:none;visibility:hidden;opacity:0;color:transparent;height:0;width:0;overflow:hidden;">${escapeHtml(preheader)}</div>

<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f7f5fc;">
<tr><td align="center" style="padding:24px 12px;">

  <table role="presentation" width="640" cellpadding="0" cellspacing="0" border="0" style="max-width:640px;width:100%;background-color:#ffffff;border:1px solid #ece8f5;border-radius:16px;">

    <!-- MASTHEAD -->
    <tr><td class="px" style="padding:22px 32px;border-bottom:1px solid #ece8f5;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
        <tr>
          <td align="left" style="font-family:${FONT_HEAD};">
            <a href="https://creditodds.com" style="font-weight:700;font-size:20px;letter-spacing:-0.02em;color:#1a1330;text-decoration:none;">credit<span style="color:#6d3fe8;">odds</span></a>
          </td>
          <td align="right" style="font-family:${FONT_BODY};font-size:11px;font-weight:600;letter-spacing:0.14em;text-transform:uppercase;color:#6b6384;">One-Time Follow-Up</td>
        </tr>
      </table>
    </td></tr>

    <!-- BODY -->
    <tr><td class="px" style="padding:32px;">
      <p style="font-family:${FONT_BODY};font-size:12px;font-weight:600;letter-spacing:0.1em;text-transform:uppercase;color:#6d3fe8;margin:0 0 10px;">Your Odds Check</p>
      <h1 class="h1" style="font-family:${FONT_HEAD};font-weight:700;font-size:28px;line-height:1.2;letter-spacing:-0.02em;color:#1a1330;margin:0 0 16px;">${headline}</h1>

      <p style="font-family:${FONT_BODY};font-size:15px;line-height:1.6;color:#3a2f55;margin:0 0 14px;">${escapeHtml(intro)}</p>
      <p style="font-family:${FONT_BODY};font-size:15px;line-height:1.6;color:#3a2f55;margin:0 0 18px;">${escapeHtml(ask)}</p>

      ${cardsBlock}

      <!-- Callout: square corners on purpose, a border-radius next to the
           left accent bar rounds the bar into a "fingernail" shape. -->
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 22px;"><tr><td style="background-color:#f7f5fc;border:1px solid #ddd7ec;border-left:3px solid #6d3fe8;padding:14px 16px;font-family:${FONT_BODY};font-size:14px;line-height:1.6;color:#3a2f55;"><strong style="color:#1a1330;">Approved or denied, both help.</strong> ${escapeHtml(reassurance)}</td></tr></table>

      ${cta}
      ${otherCard}

      <p style="font-family:${FONT_BODY};font-size:14px;line-height:1.6;color:#6b6384;margin:22px 0 0;">${escapeHtml(once)}</p>
      <p style="font-family:${FONT_BODY};font-size:15px;line-height:1.6;color:#3a2f55;margin:18px 0 0;">The CreditOdds Team</p>
    </td></tr>

    <!-- FOOTER -->
    <tr><td class="px" style="padding:24px 32px 30px;border-top:1px solid #ece8f5;background-color:#f7f5fc;border-radius:0 0 16px 16px;">
      <p style="font-family:${FONT_BODY};font-size:12px;color:#6b6384;line-height:1.6;margin:0 0 10px;text-align:center;">You're receiving this one-time email because you <strong style="color:#1a1330;">checked your approval odds</strong> at creditodds.com. We will not send it again. <a href="${escapeHtml(stop)}" style="color:#6b6384;text-decoration:underline;">Stop follow-up emails</a>.</p>
      <p style="font-family:${FONT_BODY};font-size:11px;color:#a49fb8;line-height:1.6;margin:0;text-align:center;">CreditOdds &#183; 400 E 75th St, New York, NY &#183; <a href="https://creditodds.com/privacy" style="color:#6b6384;">Privacy Policy</a></p>
    </td></tr>

  </table>

</td></tr>
</table>
</body>
</html>`;

  return { subject, textContent, htmlContent };
}

module.exports = { buildEmail, submitUrl, stopUrl };
