#!/usr/bin/env node

/**
 * Queue social media posts via the Social Posting Service API.
 * Replaces post-social.js — instead of posting directly to Twitter,
 * this generates text via OpenAI and queues it for the scheduler.
 *
 * Usage: node scripts/queue-social.js --type news|article|best|page [--dry-run] --files <yaml-paths...>
 *
 * --dry-run generates and prints the post text without queuing it. Use it when
 * changing the prompt: queued posts publish unread within the minute.
 *
 * Env vars: OPENAI_API_KEY, SOCIAL_API_URL, SOCIAL_API_KEY, INSTAGRAM_ENABLED (optional)
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const yaml = require('js-yaml');
const { appendBankHandles, bankHandleSuffixLength, resolveBanksFromCardNames } = require('./lib/bank-handles');
const { TWEET_TEXT_LIMIT, sanitizeSocialText, enforceTweetLimit, findFlattenedAttribution } = require('./lib/social-text');
const { waitForLive, reportNotLive } = require('./lib/wait-for-live');

async function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function fetchWithRetry(url, options, { maxRetries = 3, baseDelay = 2000 } = {}) {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const response = await fetch(url, options);
    if (response.ok || (response.status < 500 && response.status !== 429)) {
      return response;
    }
    if (attempt < maxRetries) {
      const delay = baseDelay * Math.pow(2, attempt);
      console.log(`  Retrying in ${delay / 1000}s (attempt ${attempt + 1}/${maxRetries}, status ${response.status})...`);
      await sleep(delay);
    } else {
      return response;
    }
  }
}

function parseArgs() {
  const args = process.argv.slice(2);
  let type = null;
  let dryRun = false;
  const files = [];

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--type' && args[i + 1]) {
      type = args[++i];
    } else if (args[i] === '--dry-run') {
      dryRun = true;
    } else if (args[i] === '--files') {
      files.push(...args.slice(i + 1));
      break;
    }
  }

  if (!type || !['news', 'article', 'best', 'page'].includes(type)) {
    console.error('Usage: node scripts/queue-social.js --type news|article|best|page [--dry-run] --files <yaml-paths...>');
    process.exit(1);
  }

  if (files.length === 0) {
    console.error('No files provided.');
    process.exit(1);
  }

  return { type, files, dryRun };
}

/**
 * GitHub Actions annotation and step-summary helpers.
 *
 * A hedge-guard skip is an editorial outcome, not a broken pipeline, so it must
 * stay visible without turning the job red. An annotation surfaces it on the run
 * page and the step summary puts it in front of whoever merged the PR. Both
 * no-op outside Actions so local and dry runs stay readable.
 */
function escapeAnnotation(value) {
  return String(value).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

function annotateWarning(message, file) {
  if (!process.env.GITHUB_ACTIONS) return;
  const location = file ? ` file=${escapeAnnotation(file)}` : '';
  console.log(`::warning${location}::${escapeAnnotation(message)}`);
}

function appendStepSummary(lines) {
  const target = process.env.GITHUB_STEP_SUMMARY;
  if (!target || lines.length === 0) return;
  try {
    fs.appendFileSync(target, `${lines.join('\n')}\n`);
  } catch (err) {
    // A summary is a nicety. Never fail the run over a failure to write one.
    console.error(`  Could not write step summary: ${err.message}`);
  }
}

function buildUrl(type, item, source = 'twitter') {
  const explicitUrl = item.url;
  let base = explicitUrl;

  if (!base) {
    if (type === 'news') {
      base = `https://creditodds.com/news/${item.id}`;
    } else if (type === 'article') {
      base = `https://creditodds.com/articles/${item.slug}`;
    } else if (type === 'best') {
      const slug = item.slug || item.id;
      if (!slug) throw new Error('Missing slug/id for best item');
      base = `https://creditodds.com/best/${slug}`;
    } else if (type === 'page') {
      throw new Error('Missing url for page item');
    }
  }

  if (!base) throw new Error('Unable to build URL');

  const url = new URL(base);
  const contentId = item.id || item.slug || item.title || 'page';
  url.searchParams.set('utm_source', source);
  url.searchParams.set('utm_medium', 'social');
  url.searchParams.set('utm_campaign', `auto-${type}`);
  url.searchParams.set('utm_content', contentId);
  return url.toString();
}

function getSummary(item) {
  const raw = item.summary || item.description || item.seo_description || item.intro || '';
  if (!raw) return '';
  const text = String(raw).trim();
  if (!text) return '';
  // Keep prompts tight: use the first paragraph if intro is long.
  return text.split(/\n{2,}/)[0].trim();
}

function getCardNameList(item) {
  if (item.card_name) return [item.card_name];
  // Multi-card items carry card_names (plural), the field build-news.js
  // validates against card_slugs. Missing it here meant a third of news items
  // reached the model with "Cards: N/A" and resolved no bank, so they could
  // never be tagged with their issuer handle.
  if (Array.isArray(item.card_names) && item.card_names.length > 0) {
    return item.card_names.slice();
  }
  if (Array.isArray(item.related_cards) && item.related_cards.length > 0) {
    return item.related_cards.slice();
  }
  if (Array.isArray(item.cards) && item.cards.length > 0) {
    return item.cards
      .map((card) => card.card_name || card.slug || card)
      .filter(Boolean);
  }
  return [];
}

async function generatePost(type, item, corrective = '', limit = TWEET_TEXT_LIMIT) {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error('OPENAI_API_KEY is required');

  const cardList = getCardNameList(item);
  const cardNames = cardList.length > 0 ? cardList.join(', ') : 'N/A';

  const summary = getSummary(item);
  const label = type === 'news'
    ? 'news update'
    : type === 'article'
      ? 'article'
      : type === 'best'
        ? 'best-of list'
        : type === 'page'
          ? 'site page'
          : type;

  const prompt = `Write a tweet for CreditOdds about this ${label}:
Title: ${item.title}
Summary: ${summary}
Cards: ${cardNames}

Voice: a factual trade-desk account. Informative and specific, never promotional
and never meme-y. The reader should finish the post knowing the concrete facts.

Rules:
- Hard limit ${limit} characters. Aim for ${Math.max(120, limit - 55)} to ${Math.max(140, limit - 25)}: anything over the limit is
  cut off mid-sentence, so finish the thought inside the budget. Do not pad to
  fill it, and do not compress facts out to be short
- Default to a single paragraph of plain sentences. Line breaks are for lists,
  not for prose: use them only when there are three or more parallel items
  (cities, tiers, dated milestones), and then put one item per line. Two
  sentences that continue one thought stay on the same line
- Lead with "NEW:" or "BREAKING:" when the item is genuinely new, otherwise open
  with the plain factual statement
- State the concrete terms from the summary (exact amounts, spend requirements,
  dates, deadlines). "$200 back on $1,000" beats "a great new offer"
- Every fact must come from the summary. Do not add, infer, or extrapolate a
  detail the summary does not state, even an obvious-sounding one
- Preserve the summary's certainty. When the summary attributes a claim to an
  outlet ("Doctor of Credit reports", "according to the Wall Street Journal") or
  marks it unverified ("unconfirmed", "rumored", "cardholders report"), keep that
  attribution or hedge on the same claim in the post. Never restate a reported or
  rumored claim as established fact. If it will not fit, drop the claim instead of
  the hedge. A company speaking about its own product ("Chase said", "Citi is
  mailing") is confirmation, so that may be stated flatly
- Timing phrases ("in the coming weeks", "starting September 1", "effective
  immediately") belong to exactly one event. Keep each one attached to the same
  event the summary attaches it to, and never move it onto a different one. If
  you cannot tell which event a date modifies, leave the date out
- Keep the tense the summary uses. An action the summary reports as already done
  ("is emailing cardholders", "announced on August 3") stays in the past or
  present. Never restate it as something that will happen later
- If the summary says where to act (an app tab, activation page), include it
- Plain declarative sentences. No hype, no rhetorical questions, no second-person
  hard sell, no "don't miss", no "act fast", no exclamation marks
- No filler words, no "excited to announce", no "stay tuned"
- 1 hashtag max, only if it adds value. Skip hashtags if the tweet is strong without one
- Do NOT include any URL
- Do NOT use emojis, emoticons, or decorative symbols anywhere. Zero emoji
- Do NOT use em dashes or en dashes. Use a period, comma, or colon instead${corrective}`;

  const response = await fetchWithRetry('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: 'gpt-4o-mini',
      max_tokens: 256,
      messages: [{ role: 'user', content: prompt }],
    }),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`OpenAI API error: ${response.status} - ${errorText}`);
  }

  const data = await response.json();
  // Strips banned characters (emoji, em dashes) and caps at the real text
  // budget, which leaves room for the t.co link appended at post time.
  //
  // rawLength is the sanitized length BEFORE capping. Capping is lossy, so the
  // caller needs to see the overshoot to decide whether to regenerate; folding
  // it in here silently destroyed that signal.
  const raw = sanitizeSocialText(data.choices[0]?.message?.content || '');
  return { text: enforceTweetLimit(raw, limit), rawLength: raw.length, limit };
}

// Fetch a remote image and return { base64, mimeType } suitable for the
// social-posting-service queue payload. Returns null on any error so the
// post can still be queued without media.
async function fetchImageAsBase64(imageUrl) {
  try {
    const res = await fetch(imageUrl, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) {
      console.error(`  Image fetch failed: ${res.status} ${imageUrl}`);
      return null;
    }
    const buf = Buffer.from(await res.arrayBuffer());
    const mimeType = res.headers.get('content-type') || 'image/png';
    return { base64: buf.toString('base64'), mimeType };
  } catch (err) {
    console.error(`  Image fetch error: ${err.message}`);
    return null;
  }
}

async function prepareInstagram(type, item, sharedImage, dryRun) {

  // The article social composite already has text. Use the clean illustration
  // instead. News uses the same hero as the other platforms.
  const { generateCopy, renderCard } = require('./lib/instagram');
  let hero;
  if (type === 'article') {
    const filename = item.image || `${item.slug}.png`;
    const response = await fetch(`https://d3ay3etzd1512y.cloudfront.net/article_images/${filename}`, {
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error(`Hero unavailable (HTTP ${response.status})`);
    hero = Buffer.from(await response.arrayBuffer());
  } else {
    if (!sharedImage) throw new Error('News image unavailable');
    hero = Buffer.from(sharedImage.base64, 'base64');
  }
  const copy = await generateCopy(item, fetchWithRetry);
  const image = await renderCard(hero, copy, type);
  console.log(`  Instagram: ${copy.headline}\n${copy.caption}`);
  if (dryRun) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'creditodds-instagram-'));
    fs.writeFileSync(path.join(dir, 'post.jpg'), image);
    fs.writeFileSync(path.join(dir, 'caption.txt'), copy.caption);
    console.log(`  Instagram preview: ${dir}`);
  }
  return { instagram_text: copy.caption, instagram_image_base64: image.toString('base64') };
}

async function queuePost({ textContent, twitterText, linkUrl, sourceType, sourceId, imageUrl, sharedImage, instagram }) {
  const apiUrl = process.env.SOCIAL_API_URL;
  const apiKey = process.env.SOCIAL_API_KEY;

  if (!apiUrl || !apiKey) throw new Error('SOCIAL_API_URL and SOCIAL_API_KEY are required');

  const body = {
    text_content: textContent,
    link_url: linkUrl,
    source_type: sourceType,
    source_id: sourceId,
  };
  if (twitterText && twitterText !== textContent) {
    body.twitter_text = twitterText;
  }
  // Upload a snapshot of the regular attachment as before. For a large
  // combined payload, reference the public original directly to stay below
  // Lambda's 6 MB event limit including the API Gateway envelope.
  if (sharedImage) {
    if (instagram && sharedImage.base64.length + instagram.instagram_image_base64.length >= 5_900_000) {
      body.image_url = imageUrl;
    } else {
      body.image_base64 = sharedImage.base64;
      body.image_mime_type = sharedImage.mimeType;
    }
  }
  if (instagram) {
    Object.assign(body, instagram);
    // Stable across HTTP retries of this enqueue, fresh for a later repost.
    body.idempotency_key = crypto.randomUUID();
  }

  const response = await fetchWithRetry(`${apiUrl}/social/queue`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Queue API error: ${response.status} - ${errorText}`);
  }

  return response.json();
}

async function main({ type, files, dryRun }) {
  console.log(`=== Queue Social Posts (${type})${dryRun ? ' [dry run]' : ''} ===\n`);
  // Two different outcomes, two different signals. A skip is the hedge guard
  // working as designed and leaves the run green; an error is the API, the
  // network, or a malformed file, and has to fail the step so it gets seen.
  const skipped = [];
  let errors = 0;

  // Hold every post until its page is live. A queued post publishes within
  // about a minute, while a new page only exists after the Amplify rebuild
  // (12 to 15 minutes, longer when builds queue up). All-or-nothing: if any
  // page is still missing at the timeout, queue nothing and fail the step.
  // Read failures are ignored here; the loop below reports them.
  if (!dryRun) {
    const linkUrls = [];
    for (const filePath of files) {
      try {
        const item = yaml.load(fs.readFileSync(filePath, 'utf8'));
        if (item && (item.id || item.slug)) linkUrls.push(buildUrl(type, item));
      } catch { /* reported in the main loop */ }
    }
    const { ok, pending } = await waitForLive(linkUrls);
    if (!ok) {
      reportNotLive(pending, {
        requeueHint: 'Once the page loads, re-run this workflow from the Actions tab (workflow_dispatch) with the YAML path in the file input to queue the post.',
      });
      process.exitCode = 1;
      return;
    }
    console.log('');
  }

  for (const filePath of files) {
    console.log(`Processing: ${filePath}`);

    let item;
    try {
      const content = fs.readFileSync(filePath, 'utf8');
      item = yaml.load(content);
    } catch (err) {
      console.error(`  Failed to read/parse ${filePath}: ${err.message}`);
      errors++;
      continue;
    }

    if (!item || (!item.id && !item.slug)) {
      console.error(`  Skipping ${filePath}: missing id/slug`);
      errors++;
      continue;
    }

    const url = buildUrl(type, item);
    const sourceId = String(item.source_id || item.id || item.slug);
    const sourceType = item.source_type || type;
    console.log(`  URL: ${url}`);

    let postText;
    let twitterText = null;
    try {
      // Reserve the issuer handles out of the budget up front. appendBankHandles
      // only ever appends what is left over, so a post generated against the full
      // 255 and landing at 255 silently ships with no @issuer tag at all.
      const banks = resolveBanksFromCardNames(getCardNameList(item));
      const textLimit = TWEET_TEXT_LIMIT - bankHandleSuffixLength(banks);

      let generated = await generatePost(type, item, '', textLimit);
      console.log(`  Generated post (${generated.text.length} chars): ${generated.text}`);

      // Overshooting the budget is recoverable and truncation is not: capping
      // always drops a fact, and on 2026-09-04 a four-character overshoot cost
      // the post its closing clause. Ask once for a shorter version before
      // settling for the capped text.
      if (generated.rawLength > textLimit) {
        console.error(`  Generated ${generated.rawLength} chars against a ${textLimit} char budget. Regenerating.`);
        const corrective = `\n- Your previous attempt was ${generated.rawLength} characters against a ` +
          `${textLimit} character budget. Rewrite it to fit inside ${textLimit} characters while keeping ` +
          'the concrete facts, and finish the closing sentence. Do not end mid-sentence.';
        const retry = await generatePost(type, item, corrective, textLimit);
        console.log(`  Regenerated post (${retry.text.length} chars): ${retry.text}`);
        // Keep the retry when it fits, or when it at least overshoots by less.
        // A retry that runs even longer is a worse cap, so keep the first.
        if (retry.rawLength <= generated.rawLength) generated = retry;
      }
      postText = generated.text;

      // Backstop for the one rewrite that turns a careful summary into a
      // stronger claim than the reporting supports. Retry once with the miss
      // spelled out; if it still flattens, publish nothing rather than an
      // overstated fact, and fail the step so a human sees why.
      let flattened = findFlattenedAttribution(getSummary(item), postText);
      if (flattened) {
        console.error(`  Dropped the "${flattened.marker}" ${flattened.kind} from the summary. Regenerating.`);
        const corrective = `\n- The summary carries a ${flattened.kind} marker ("${flattened.marker}"). Your` +
          ' previous attempt stated that claim as established fact. Keep the attribution or' +
          ' hedge attached to the claim, or leave the claim out entirely.';
        postText = (await generatePost(type, item, corrective, textLimit)).text;
        console.log(`  Regenerated post (${postText.length} chars): ${postText}`);
        flattened = findFlattenedAttribution(getSummary(item), postText);
      }
      if (flattened) {
        const reason = `still states the ${flattened.kind} claim ("${flattened.marker}") as fact`;
        console.error(`  Skipping ${filePath}: ${reason}.\n`);
        skipped.push({ filePath, reason });
        continue;
      }
      if (banks.length > 0) {
        const withHandles = appendBankHandles(postText, banks, TWEET_TEXT_LIMIT);
        if (withHandles !== postText) {
          twitterText = withHandles;
          console.log(`  Twitter variant (${twitterText.length} chars): ${twitterText}`);
        }
      }
    } catch (err) {
      // The API or the network, not an editorial call.
      console.error(`  Failed to generate post for ${filePath}: ${err.message}`);
      errors++;
      continue;
    }

    // For articles, attach the social-composite image as media on the post.
    // The link unfurl below the post still uses the article URL's OG image
    // (the editorial illustration) — these are two different images by design.
    //
    // Default to the convention <slug>-social.png because sync-article-images.js
    // stamps the social_image field on articles.json, NOT back into the YAML
    // we're reading here. fetchImageAsBase64 falls back gracefully
    // if the image doesn't exist on the CDN.
    let imageUrl = null;
    if (type === 'article' && item.slug) {
      const socialFilename = item.social_image || `${item.slug}-social.png`;
      imageUrl = `https://d3ay3etzd1512y.cloudfront.net/article_images/${socialFilename}`;
      console.log(`  Image: ${imageUrl}`);
    } else if (type === 'news' && item.id) {
      // sync-news-images.js (run earlier in build-news.yml) generates and
      // uploads news_images/<id>.png. It stamps news.json, not this YAML, so we
      // rebuild the conventional URL from the id. fetchImageAsBase64 falls back
      // gracefully if the image isn't on the CDN yet.
      const newsFilename = item.news_image || `${item.id}.png`;
      imageUrl = `https://d3ay3etzd1512y.cloudfront.net/news_images/${newsFilename}`;
      console.log(`  Image: ${imageUrl}`);
    }

    const includeInstagram = process.env.INSTAGRAM_ENABLED === 'true' && imageUrl;
    const sharedImage = imageUrl && (!dryRun || (includeInstagram && type === 'news'))
      ? await fetchImageAsBase64(imageUrl)
      : null;
    let instagram;
    if (includeInstagram) {
      try {
        instagram = await prepareInstagram(type, item, sharedImage, dryRun);
      } catch (err) {
        const warning = `Instagram skipped for ${sourceId}: ${err.message}`;
        console.warn(`  ${warning}`);
        annotateWarning(warning, filePath);
        appendStepSummary([`- ${warning}`]);
        if (dryRun) errors++;
      }
    }

    if (dryRun) {
      console.log('  Dry run: not queued\n');
      continue;
    }

    try {
      const result = await queuePost({
        textContent: postText, twitterText, linkUrl: url, sourceType, sourceId, imageUrl, sharedImage, instagram,
      });
      console.log(`  Queued successfully! Post ID: ${result.id}\n`);
    } catch (err) {
      console.error(`  Failed to queue ${filePath}: ${err.message}\n`);
      errors++;
    }
  }

  console.log('=== Done ===');

  if (skipped.length > 0) {
    const summary = [`### Social posts not queued (${skipped.length})`, ''];
    for (const { filePath, reason } of skipped) {
      console.log(`Not queued: ${filePath} (${reason}).`);
      annotateWarning(`Not queued for social: ${reason}.`, filePath);
      summary.push(`- \`${filePath}\`: ${reason}.`);
    }
    summary.push('', 'The hedge guard declined these on purpose. Nothing is broken and no retry is needed.');
    appendStepSummary(summary);
  }

  if (errors > 0) {
    console.error(`${errors} item(s) failed to read, generate, or queue. This is a pipeline failure, not an editorial skip.`);
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main(parseArgs()).catch(err => {
    console.error('Fatal error:', err);
    process.exit(1);
  });
}

module.exports = { main };
