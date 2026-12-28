const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const sharp = require('sharp');
const { generateCopy, formatCopy, renderCard } = require('./instagram');
const { main } = require('../queue-social');

const item = {
  title: 'Card fee changes',
  summary: 'The annual fee rises to $100, with a new 3% reward.',
  body: 'New terms take effect in May. Existing accounts change at renewal.',
};
const copy = {
  headline: 'Card fees & rewards change in May',
  bullets: ['The annual fee rises to $100.', 'Rewards rise to 3%.', 'Existing accounts change at renewal.'],
  intro: 'The new fee takes effect in May for new accounts.',
  context: 'Existing customers pay the new fee when their card renews.',
};
function completion(value) {
  return Response.json({ choices: [{ message: { content: value } }] });
}

test('copy uses source body, retries invalid JSON and formats the same bullets into a longer caption', async () => {
  let calls = 0;
  const result = await generateCopy(item, async (url, options) => {
    const body = JSON.parse(options.body);
    assert.equal(JSON.parse(body.messages[1].content).body, item.body);
    return completion(++calls === 1 ? 'invalid' : JSON.stringify(copy));
  });
  assert.equal(calls, 2);
  assert.deepEqual(result.bullets, copy.bullets);
  assert.match(result.caption, /\n\n• The annual fee rises to \$100\.\n• Rewards/);
  assert.ok(result.caption.endsWith(copy.context + '\n\nLink in bio.'));
  assert.doesNotMatch(result.caption, /CreditOdds\.com|https?:\/\//i);
});

test('invalid copy is rejected without truncating material facts', () => {
  for (const invalid of [
    { headline: 'a'.repeat(55) }, { bullets: ['a', 'b'] }, { bullets: ['a', 'A', 'b'] },
    { intro: 'x'.repeat(1100), context: 'y'.repeat(1100) },
    { context: 'This costs $500.' }, { headline: 'Earn 10% on all purchases' }, { intro: 'Follow @issuer' },
  ]) assert.throws(() => formatCopy({ ...copy, ...invalid }, item));
  assert.throws(() => formatCopy({ ...copy, intro: 'This is unconfirmed.' }, {
    ...item, summary: 'The annual fee rise to $100 is unconfirmed.',
  }), /qualifier/);
});

async function hero() {
  return sharp({ create: { width: 100, height: 60, channels: 3, background: '#441122' } }).png().toBuffer();
}

test('portrait JPEG fits long lines, including markup characters', async () => {
  const jpg = await renderCard(await hero(), {
    headline: 'A & B < C'.repeat(6),
    bullets: ['The new requirements apply only to eligible purchases after January 1.', 'A & B < C', 'Long '.repeat(14)],
  }, 'news');
  const data = await sharp(jpg).metadata();
  assert.deepEqual([data.width, data.height, data.format], [1080, 1350, 'jpeg']);
});

test('queue keeps one post and separates Instagram from regular media and copy', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'instagram-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'post.yaml');
  fs.writeFileSync(file, JSON.stringify({ ...item, id: 'sample', slug: 'sample', content: item.body, image: 'art.png' }));
  Object.assign(process.env, {
    OPENAI_API_KEY: 'test', SOCIAL_API_URL: 'https://queue.example', SOCIAL_API_KEY: 'test',
    INSTAGRAM_ENABLED: 'true', GITHUB_ACTIONS: '', GITHUB_STEP_SUMMARY: '',
  });
  const png = await hero();
  const posts = [];
  const assets = [];
  let failHero = false;
  t.mock.method(global, 'fetch', async (url, options) => {
    if (url.startsWith('https://creditodds.com/')) return new Response('');
    if (url.includes('cloudfront.net/')) {
      assets.push(new URL(url).pathname);
      if (failHero && url.endsWith('/art.png')) return new Response(null, { status: 404 });
      return new Response(png, { headers: { 'content-type': 'image/png' } });
    }
    if (url.includes('api.openai.com')) {
      return completion(JSON.parse(options.body).response_format ? JSON.stringify(copy) : 'Regular caption');
    }
    assert.equal(url, 'https://queue.example/social/queue');
    posts.push(JSON.parse(options.body));
    return Response.json({ id: 1 });
  });
  const options = { type: 'article', files: [file] };
  await main(options);
  assert.deepEqual(assets, ['/article_images/sample-social.png', '/article_images/art.png']);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].image_base64, png.toString('base64'));
  assert.equal(posts[0].text_content, 'Regular caption');
  assert.ok(posts[0].instagram_text.includes(copy.intro));
  assert.equal((await sharp(Buffer.from(posts[0].instagram_image_base64, 'base64')).metadata()).format, 'jpeg');
  await main({ ...options, type: 'news' });
  assert.deepEqual(assets.slice(2), ['/news_images/sample.png']);
  assert.ok(posts[1].instagram_text.endsWith('\n\nLink in bio.'));
  failHero = true;
  await main(options);
  assert.equal(posts[2].instagram_text, undefined);
  assert.equal(posts[2].text_content, 'Regular caption');
  process.env.INSTAGRAM_ENABLED = 'false';
  await main(options);
  assert.equal(posts[3].instagram_image_base64, undefined);
  assert.equal(assets.at(-1), '/article_images/sample-social.png');
  await main({ ...options, dryRun: true });
  assert.equal(posts.length, 4);
});
