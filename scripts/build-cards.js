#!/usr/bin/env node

const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');
const { versionCardImage } = require('./version-card-image');

const CARDS_DIR = path.join(__dirname, '..', 'data', 'cards');
const OUTPUT_FILE = path.join(__dirname, '..', 'data', 'cards.json');
const SCHEMA_FILE = path.join(CARDS_DIR, 'schema.json');
const CATEGORIES_FILE = path.join(__dirname, '..', 'data', 'categories.yaml');
const STORES_DIR = path.join(__dirname, '..', 'data', 'stores');

function loadSchema() {
  const schemaContent = fs.readFileSync(SCHEMA_FILE, 'utf8');
  return JSON.parse(schemaContent);
}

// Set of valid store slugs, so we can validate that a benefit's `merchants`
// list points at real /best-card-for/<slug> pages. Store files are named
// <slug>.yaml (the on-page "Edit this page" link and routing both assume
// filename === slug), so the directory listing is the canonical slug set —
// no YAML parse needed. Returns an empty set if the directory is absent, in
// which case merchant validation is skipped (build stays resilient).
function loadStoreSlugs() {
  if (!fs.existsSync(STORES_DIR)) return new Set();
  return new Set(
    fs
      .readdirSync(STORES_DIR)
      .filter(f => f.endsWith('.yaml') || f.endsWith('.yml'))
      .map(f => f.replace(/\.ya?ml$/, '')),
  );
}

function loadCategories() {
  const content = fs.readFileSync(CATEGORIES_FILE, 'utf8');
  const data = yaml.load(content);
  return data.categories;
}

function validateCard(card, schema, categoryIds, storeSlugs, file) {
  const errors = [];

  // Check required fields
  for (const field of schema.required) {
    if (card[field] === undefined || card[field] === null) {
      errors.push(`Missing required field: ${field}`);
    }
  }

  // Validate slug pattern
  if (card.slug && !/^[a-z0-9-]+$/.test(card.slug)) {
    errors.push(`Invalid slug format: ${card.slug} (must be lowercase with hyphens only)`);
  }

  // Card files are named <slug>.yaml. Tooling that walks the directory and then
  // addresses a card by slug (scripts/refresh-our-takes.js writes its prompts
  // per slug and reads back data/cards/<slug>.yaml) silently skips the card when
  // the two drift apart, so treat a mismatch as a build error rather than let it
  // rot unnoticed. Renaming a card is a filename change, never a slug change —
  // the slug is the public /card/<slug> URL.
  if (file && card.slug) {
    const basename = file.replace(/\.ya?ml$/, '');
    if (basename !== card.slug) {
      errors.push(
        `Filename does not match slug: ${file} declares slug "${card.slug}" ` +
          `(expected ${card.slug}.yaml)`
      );
    }
  }

  // Validate category enum
  if (card.category && schema.properties.category.enum) {
    if (!schema.properties.category.enum.includes(card.category)) {
      errors.push(`Invalid category: ${card.category}`);
    }
  }

  // Validate tags enum
  if (card.tags && schema.properties.tags.items.enum) {
    for (const tag of card.tags) {
      if (!schema.properties.tags.items.enum.includes(tag)) {
        errors.push(`Invalid tag: ${tag}`);
      }
    }
  }

  // Validate annual_fee
  if (card.annual_fee !== undefined && (typeof card.annual_fee !== 'number' || card.annual_fee < 0)) {
    errors.push(`Invalid annual_fee: ${card.annual_fee}`);
  }

  // Validate annual_fee_intro (promotional first-N-months fee, e.g. "$0 first year, then $99")
  if (card.annual_fee_intro !== undefined) {
    const intro = card.annual_fee_intro;
    if (typeof intro !== 'object' || Array.isArray(intro) || intro === null) {
      errors.push('annual_fee_intro must be an object with { value, months }');
    } else {
      if (typeof intro.value !== 'number' || intro.value < 0) {
        errors.push(`Invalid annual_fee_intro.value: ${intro.value} (must be a non-negative number)`);
      }
      if (typeof intro.months !== 'number' || intro.months < 1 || !Number.isInteger(intro.months)) {
        errors.push(`Invalid annual_fee_intro.months: ${intro.months} (must be a positive integer)`);
      }
      if (card.annual_fee === undefined) {
        errors.push('annual_fee_intro requires annual_fee to be set');
      }
    }
  }

  // Validate reward_type enum
  if (card.reward_type && !['cashback', 'points', 'miles'].includes(card.reward_type)) {
    errors.push(`Invalid reward_type: ${card.reward_type}`);
  }

  // Validate network enum. Absent is legal and means unknown — see the schema
  // note. Only an explicitly wrong value is an error.
  if (card.network !== undefined && !schema.properties.network.enum.includes(card.network)) {
    errors.push(`Invalid network: ${card.network} (must be one of ${schema.properties.network.enum.join(', ')})`);
  }

  // Validate rewards categories against categories.yaml
  if (card.rewards) {
    const validModes = ['quarterly_rotating', 'user_choice', 'auto_top_spend'];
    for (const reward of card.rewards) {
      if (!categoryIds.has(reward.category)) {
        errors.push(`Invalid reward category: ${reward.category} (not in categories.yaml)`);
      }
      if (typeof reward.value !== 'number') {
        errors.push(`Invalid reward value for ${reward.category}: ${reward.value}`);
      }
      if (!['percent', 'points_per_dollar'].includes(reward.unit)) {
        errors.push(`Invalid reward unit for ${reward.category}: ${reward.unit}`);
      }
      if (reward.note !== undefined && typeof reward.note !== 'string') {
        errors.push(`Invalid reward note for ${reward.category}: must be a string`);
      }
      if (reward.expires !== undefined) {
        if (typeof reward.expires !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(reward.expires)) {
          errors.push(`Invalid reward expires for ${reward.category}: must be an ISO date (YYYY-MM-DD)`);
        } else if (reward.expires < new Date().toISOString().slice(0, 10)) {
          // Past its end date but still in the YAML: warn (don't fail the build)
          // so the stale promo gets pruned instead of silently over-rewarding.
          console.warn(`  ⚠️  Expired promo reward still in YAML: ${card.name} ${reward.category} ${reward.value}${reward.unit === 'percent' ? '%' : 'x'} expired ${reward.expires} — remove it`);
        }
      }
      if (reward.mode !== undefined && !validModes.includes(reward.mode)) {
        errors.push(`Invalid reward mode for ${reward.category}: ${reward.mode} (must be one of ${validModes.join(', ')})`);
      }
      if (reward.eligible_categories) {
        for (const cat of reward.eligible_categories) {
          if (!categoryIds.has(cat)) {
            errors.push(`Invalid eligible_category for ${reward.category}: ${cat} (not in categories.yaml)`);
          }
        }
      }
      if (reward.current_categories) {
        for (const entry of reward.current_categories) {
          const cat = typeof entry === 'string' ? entry : entry && entry.category;
          if (!cat) {
            errors.push(`Invalid current_category entry for ${reward.category}: missing category id`);
            continue;
          }
          if (reward.eligible_categories && !reward.eligible_categories.includes(cat)) {
            // current_categories should be a subset of eligible_categories when both are present
            errors.push(`current_category '${cat}' not in eligible_categories for ${reward.category}`);
          }
          if (!categoryIds.has(cat)) {
            errors.push(`Invalid current_category for ${reward.category}: ${cat} (not in categories.yaml)`);
          }
        }
      }
      if (reward.choices !== undefined && (typeof reward.choices !== 'number' || reward.choices < 1 || !Number.isInteger(reward.choices))) {
        errors.push(`Invalid reward choices for ${reward.category}: must be a positive integer`);
      }
      // Meta-rows stand in for a BUCKET of eligible categories. The rewards
      // checker suppresses "new category" noise by reading that bucket list
      // (see collectMetaCoveredCategories in check-card-rewards-and-benefits.js),
      // so a meta-row without one silently disables the suppression and floods
      // the weekly review queue with duplicates of what the row already covers.
      // Four cards were in that state when issue #1743 was triaged.
      const META_COVERED_FIELD = {
        rotating: 'current_categories',
        top_category: 'eligible_categories',
        selected_categories: 'eligible_categories',
      };
      const coveredField = META_COVERED_FIELD[reward.category];
      if (coveredField) {
        const covered = reward[coveredField];
        if (!Array.isArray(covered) || covered.length === 0) {
          errors.push(
            `${reward.category} row must list the categories it covers in \`${coveredField}\` ` +
            `(the rewards checker uses it to suppress duplicate proposals)`
          );
        }
      }
      // Cap fields. spend_cap is the dollar threshold; cap_period is the
      // window over which it resets; rate_after_cap is the rate earned on
      // spend above the cap (defaults to 1 if unspecified).
      if (reward.spend_cap !== undefined && (typeof reward.spend_cap !== 'number' || reward.spend_cap <= 0)) {
        errors.push(`Invalid spend_cap for ${reward.category}: must be a positive number`);
      }
      const validCapPeriods = ['monthly', 'quarterly', 'semi_annual', 'annual', 'billing_cycle', 'lifetime'];
      if (reward.cap_period !== undefined && !validCapPeriods.includes(reward.cap_period)) {
        errors.push(`Invalid cap_period for ${reward.category}: ${reward.cap_period} (must be one of ${validCapPeriods.join(', ')})`);
      }
      if (reward.rate_after_cap !== undefined && (typeof reward.rate_after_cap !== 'number' || reward.rate_after_cap < 0)) {
        errors.push(`Invalid rate_after_cap for ${reward.category}: must be a non-negative number`);
      }
      if (reward.merchant_specific !== undefined && typeof reward.merchant_specific !== 'boolean') {
        errors.push(`Invalid merchant_specific for ${reward.category}: must be a boolean`);
      }
      // Sanity: cap_period or rate_after_cap without spend_cap doesn't make sense.
      if ((reward.cap_period !== undefined || reward.rate_after_cap !== undefined) && reward.spend_cap === undefined) {
        errors.push(`${reward.category}: cap_period/rate_after_cap requires spend_cap to be set`);
      }
    }
  }

  // Validate benefit merchant links. A benefit's `merchants` array ties a
  // statement credit to specific /best-card-for/<slug> pages (e.g. the CSR
  // StubHub credit → [stubhub, viagogo]). Every slug must resolve to a real
  // store, or the credit would point at a 404 and never render.
  if (card.benefits) {
    // Validate benefit value_unit. Nothing checked this before, which let three
    // JetBlue Premier credits sit on `value_unit: "dollars"` — not a unit any
    // consumer knows. isMonetaryBenefit only accepts an absent unit or "usd", so
    // those credits were treated as non-monetary and amortizedAnnualValue
    // returned 0 for each, understating the card's Total Annual Credits by
    // $2,330 against a $499 annual fee.
    // Validate benefit value. Nothing checked this before, which let 163
    // benefits across 67 cards sit with no `value` at all — and a benefit with
    // no value renders NOWHERE. The UI partitions benefits into exactly two
    // buckets, `value > 0` (credits) and `value === 0` (perks); an undefined
    // value satisfies neither, so the perk was silently dropped from the
    // compare table, the wallet benefits view and every credits rollup. Both
    // halves of that split now default a missing value to 0, but the data is
    // the real contract: `0` is the explicit marker for a non-dollar perk
    // (status, lounge access, free bags), so require it to be written down.
    for (const benefit of card.benefits) {
      if (typeof benefit.value !== 'number' || Number.isNaN(benefit.value)) {
        errors.push(
          `Missing value for benefit "${benefit.name}": every benefit needs a numeric value. ` +
          `Use 0 for a non-dollar perk such as elite status or lounge access. ` +
          `Never invent a dollar amount for a perk that has none.`
        );
      } else if (benefit.value < 0) {
        errors.push(`Invalid value for benefit "${benefit.name}": must be >= 0`);
      }
    }

    const validUnits = schema.properties.benefits.items.properties.value_unit.enum;
    for (const benefit of card.benefits) {
      if (benefit.value_unit !== undefined && !validUnits.includes(benefit.value_unit)) {
        errors.push(
          `Invalid value_unit for benefit "${benefit.name}": ${benefit.value_unit} ` +
          `(must be one of ${validUnits.join(', ')}, or omitted for plain dollar amounts)`
        );
      }
    }

    for (const benefit of card.benefits) {
      if (benefit.merchants === undefined) continue;
      if (!Array.isArray(benefit.merchants)) {
        errors.push(`Invalid merchants for benefit "${benefit.name}": must be an array of store slugs`);
        continue;
      }
      for (const slug of benefit.merchants) {
        if (typeof slug !== 'string' || !/^[a-z0-9-]+$/.test(slug)) {
          errors.push(`Invalid merchant slug for benefit "${benefit.name}": ${slug} (lowercase, hyphens only)`);
        } else if (storeSlugs.size > 0 && !storeSlugs.has(slug)) {
          errors.push(`Unknown merchant slug for benefit "${benefit.name}": ${slug} (no data/stores/${slug}.yaml)`);
        }
      }
    }
  }

  // Validate replacement_cards shape. Cross-card resolution (does the slug
  // exist, is it still open) needs every card loaded, so it happens in a second
  // pass in buildCards() — this only covers what one card can check alone.
  if (card.replacement_cards !== undefined) {
    if (!Array.isArray(card.replacement_cards)) {
      errors.push('replacement_cards must be an array');
    } else if (card.replacement_cards.length > 4) {
      errors.push('replacement_cards accepts at most 4 entries');
    } else {
      // Guard the whole point of the field: it answers "this card is gone, now
      // what?". On a card still taking applications the rail would steer a
      // ready-to-apply reader at a competitor, so treat it as an authoring bug
      // rather than silently hiding it at render time.
      if (card.accepting_applications !== false) {
        errors.push(
          'replacement_cards is only valid on a card with accepting_applications: false ' +
          `(${card.slug} is still accepting applications)`
        );
      }
      const seen = new Set();
      for (const entry of card.replacement_cards) {
        if (typeof entry !== 'object' || entry === null || Array.isArray(entry) || !entry.slug) {
          errors.push('Each replacement_cards entry must be an object with a slug');
          continue;
        }
        const extra = Object.keys(entry).filter(k => !['slug', 'reason'].includes(k));
        if (extra.length > 0) {
          errors.push(`Unknown replacement_cards field(s): ${extra.join(', ')}`);
        }
        if (typeof entry.slug !== 'string' || !/^[a-z0-9-]+$/.test(entry.slug)) {
          errors.push(`Invalid replacement_cards slug: ${entry.slug} (must be lowercase with hyphens only)`);
          continue;
        }
        if (seen.has(entry.slug)) {
          errors.push(`Duplicate replacement_cards slug: ${entry.slug}`);
        }
        seen.add(entry.slug);
        if (entry.slug === card.slug) {
          errors.push(`replacement_cards slug ${entry.slug} is this card — a card cannot replace itself`);
        }
        if (entry.reason !== undefined) {
          if (typeof entry.reason !== 'string') {
            errors.push(`replacement_cards reason for ${entry.slug} must be a string`);
          } else if (entry.reason.length > 160) {
            errors.push(`replacement_cards reason for ${entry.slug} is ${entry.reason.length} chars (max 160)`);
          }
        }
      }
    }
  }

  // Validate APR
  if (card.apr) {
    if (typeof card.apr !== 'object' || Array.isArray(card.apr)) {
      errors.push('apr must be an object');
    } else {
      if (card.apr.purchase_intro) {
        if (typeof card.apr.purchase_intro.rate !== 'number') {
          errors.push('apr.purchase_intro.rate must be a number');
        }
        if (typeof card.apr.purchase_intro.months !== 'number' || card.apr.purchase_intro.months < 1) {
          errors.push('apr.purchase_intro.months must be a positive integer');
        }
      }
      if (card.apr.balance_transfer_intro) {
        if (typeof card.apr.balance_transfer_intro.rate !== 'number') {
          errors.push('apr.balance_transfer_intro.rate must be a number');
        }
        if (typeof card.apr.balance_transfer_intro.months !== 'number' || card.apr.balance_transfer_intro.months < 1) {
          errors.push('apr.balance_transfer_intro.months must be a positive integer');
        }
      }
      if (card.apr.regular) {
        if (typeof card.apr.regular.min !== 'number') {
          errors.push('apr.regular.min must be a number');
        }
        if (typeof card.apr.regular.max !== 'number') {
          errors.push('apr.regular.max must be a number');
        }
        if (typeof card.apr.regular.min === 'number' && typeof card.apr.regular.max === 'number' && card.apr.regular.min > card.apr.regular.max) {
          errors.push('apr.regular.min must be <= apr.regular.max');
        }
      }
    }
  }

  return errors;
}

// Compute the current calendar quarter as a "Q<N> YYYY" string. Used to
// surface stale `current_period` values on rotating-category cards
// (Discover It, Chase Freedom Flex, etc.) so we don't silently keep
// last quarter's bonus categories live on the site.
function currentQuarterLabel(now = new Date()) {
  const month = now.getUTCMonth(); // 0-indexed
  const quarter = Math.floor(month / 3) + 1; // 1..4
  return `Q${quarter} ${now.getUTCFullYear()}`;
}

// Walk the loaded cards looking for rotating-category rewards whose
// `current_period` doesn't match the current calendar quarter. Returns an
// array of { file, cardName, currentPeriod } entries — non-fatal warnings.
function findStaleRotatingPeriods(cardsWithFiles) {
  const expected = currentQuarterLabel();
  const stale = [];
  for (const { file, card } of cardsWithFiles) {
    if (!card.rewards) continue;
    for (const reward of card.rewards) {
      if (reward.mode !== 'quarterly_rotating') continue;
      if (!reward.current_period) {
        // Card declares quarterly rotation but has no current_period set —
        // worth flagging so the team fills it in once the new quarter's
        // categories are announced.
        stale.push({ file, cardName: card.name, currentPeriod: '(missing)', expected });
        continue;
      }
      // Tolerate trivial whitespace / Q vs. q variations.
      const norm = String(reward.current_period).trim().toUpperCase();
      if (norm !== expected.toUpperCase()) {
        stale.push({ file, cardName: card.name, currentPeriod: reward.current_period, expected });
      }
    }
  }
  return stale;
}

function buildCards() {
  console.log('Building cards.json from YAML files...\n');

  const schema = loadSchema();
  const categories = loadCategories();
  const categoryIds = new Set(categories.map(c => c.id));
  const storeSlugs = loadStoreSlugs();
  const cards = [];
  const cardsWithFiles = [];
  const errors = [];

  // Read all YAML files in the cards directory
  const files = fs.readdirSync(CARDS_DIR).filter(f => f.endsWith('.yaml') || f.endsWith('.yml'));

  console.log(`Found ${files.length} card file(s)\n`);

  for (const file of files) {
    const filePath = path.join(CARDS_DIR, file);
    console.log(`Processing: ${file}`);

    try {
      const content = fs.readFileSync(filePath, 'utf8');
      const card = yaml.load(content);

      // Validate the card
      const validationErrors = validateCard(card, schema, categoryIds, storeSlugs, file);
      if (validationErrors.length > 0) {
        errors.push({ file, errors: validationErrors });
        console.log(`  ERROR: ${validationErrors.join(', ')}`);
        continue;
      }

      // Add card_id based on slug for compatibility with existing system
      card.card_id = card.slug;
      card.card_name = card.name; // Alias for compatibility
      delete card.check_ignore;
      delete card.also_known_as;
      delete card.social_post;

      // Only the publishing workflow uploads these artifacts. Local dev keeps
      // existing CDN filenames instead of requesting not-yet-published hashes.
      if (process.env.VERSION_CARD_IMAGES === '1') {
        card.image = versionCardImage(card.image, path.join(CARDS_DIR, 'images'), path.join(__dirname, '..', '.build', 'card-images'));
      }
      cards.push(card);
      cardsWithFiles.push({ file, card });
      console.log(`  OK: ${card.name}`);
    } catch (err) {
      errors.push({ file, errors: [err.message] });
      console.log(`  ERROR: ${err.message}`);
    }
  }

  console.log('\n---');

  if (errors.length > 0) {
    console.error(`\nValidation failed with ${errors.length} error(s):`);
    for (const { file, errors: fileErrors } of errors) {
      console.error(`  ${file}:`);
      for (const err of fileErrors) {
        console.error(`    - ${err}`);
      }
    }
    process.exit(1);
  }

  // Resolve replacement cards into self-contained objects, so the frontend
  // never indexes parallel arrays (the bug this shape was chosen to avoid on
  // the news side). Runs only once every card has parsed, because a slug can
  // point at any other card in the set.
  //
  // Failures are fatal, matching build-news.js: the rail's whole job is to hand
  // someone a card they can actually still get, and a bad slug either 404s or
  // points at a second dead card — worse than rendering nothing.
  const cardsLookup = Object.fromEntries(cards.map(c => [c.slug, c]));
  const resolutionErrors = [];
  for (const card of cards) {
    if (!card.replacement_cards) continue;
    const resolved = [];
    for (const entry of card.replacement_cards) {
      const target = cardsLookup[entry.slug];
      if (!target) {
        resolutionErrors.push(
          `${card.slug}: replacement_cards slug "${entry.slug}" not found in data/cards`
        );
        continue;
      }
      if (target.accepting_applications === false) {
        resolutionErrors.push(
          `${card.slug}: replacement_cards slug "${entry.slug}" (${target.name}) is not accepting ` +
          'applications — it cannot be offered as a replacement'
        );
        continue;
      }
      resolved.push({
        slug: entry.slug,
        name: target.card_name || target.name,
        image: target.image || null,
        bank: target.bank || '',
        annual_fee: typeof target.annual_fee === 'number' ? target.annual_fee : null,
        ...(entry.reason ? { reason: entry.reason } : {}),
      });
    }
    card.replacement_cards_info = resolved;
  }

  if (resolutionErrors.length > 0) {
    console.error(`\nReplacement-card resolution failed with ${resolutionErrors.length} error(s):`);
    for (const err of resolutionErrors) {
      console.error(`  - ${err}`);
    }
    console.error(
      '\nFix the slug, or drop the entry. A replacement card must exist in data/cards\n' +
      'and still be accepting applications.\n'
    );
    process.exit(1);
  }

  // Non-fatal warning: rotating-category cards whose current_period is stale.
  // This protects against the failure mode where a card silently keeps last
  // quarter's bonus categories live on the site after the new quarter starts —
  // surfaced manually multiple times (e.g. Discover It Cash Back).
  const staleRotations = findStaleRotatingPeriods(cardsWithFiles);
  if (staleRotations.length > 0) {
    console.warn(
      `\n⚠️  ${staleRotations.length} card(s) have stale or missing rotating-category period (expected ${currentQuarterLabel()}):`
    );
    for (const { file, cardName, currentPeriod, expected } of staleRotations) {
      console.warn(`  - ${cardName} (${file}): current_period="${currentPeriod}", expected "${expected}"`);
    }
    console.warn(
      `  These won't fail the build — fix the YAML when you have the new quarter's categories.\n`
    );
  }

  // Sort cards by name
  cards.sort((a, b) => a.name.localeCompare(b.name));

  // Write output
  const output = {
    generated_at: new Date().toISOString(),
    count: cards.length,
    categories: categories,
    cards: cards,
  };

  fs.writeFileSync(OUTPUT_FILE, JSON.stringify(output, null, 2));
  console.log(`\nSuccessfully built ${cards.length} card(s) to ${OUTPUT_FILE}`);
}

buildCards();
