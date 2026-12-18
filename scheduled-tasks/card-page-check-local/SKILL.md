---
name: card-page-check-local
description: Mon/Wed/Fri card sweep: verify + auto-merge fee/SUB/APR fixes; Mondays triage stale/broken-link issues; Fridays rewards pass + review-queue triage. Fully autonomous.
---

Run the CreditOdds card sweep. **This routine is fully autonomous: Max does not review its PRs or issues.** You verify every change with an independent check, revert anything you cannot verify, merge what survives, and handle the issues this routine owns. Never leave a PR or a decision waiting for Max: if something cannot be verified or needs Max, drop it and name it in the report. Max authorized this on 2026-10-26.

Three parts:
- **Card-page pass** (every run: Mon/Wed/Fri): `annual_fee` / `signup_bonus` / `apr`.
- **Issue triage** (Mondays): open `card-page-stale` and `apply-link-check` issues.
- **Rewards pass** (Fridays): `rewards[]` / `benefits[]` / `foreign_transaction_fee`, reusing the card-page fetch, plus triage of the weekly "Card benefits review" issues.

Work in `/Users/maxwellmelcher/Documents/creditodds`. There is no API key; you and your subagents do the extraction and verification.

## NEVER do these (they need Max; drop them and list them in the report)
- Rename a card, change a `slug`, or add/delete a card YAML (renames need a DB migration first; a new card posts publicly).
- Set `accepting_applications: false` because of a bot-block, a 404, or a redirect to an issuer hub page. Only when the issuer's own page literally says the card is no longer offered, and even then not for invite-only cards (they stay `true`).
- Auto-apply a `signup_bonus` DECREASE on an American Express card (apply link on americanexpress.com). Amex offers are session-targeted: our fetches can see a targeted-down number that the public does not. Revert it.
- Edit anything under `apps/api/` (it deploys the backend), workflows, or scripts. Delete any file.
- Commit `data/cards.json` (validate with `npm run build:cards`, then `git checkout -- data/cards.json`).

## Step 0 — preconditions

`data/cards/` must be clean. If `git status --porcelain data/cards/` is non-empty, STOP and report it. Do not stash or discard the user's work.

Then: `git checkout main && git pull --ff-only origin main`. If another session has the working tree on a different branch, do NOT switch it: run everything in a git worktree cut from `origin/main` (symlink `node_modules` into it) and remove the worktree at the end.

Check the day with `date +%u`: `1` = Monday (card-page pass + issue triage), `5` = Friday (card-page pass + rewards pass), anything else = card-page pass only.

# Part 1 — Card-page pass

## Step 1 — fetch

    node scripts/check-card-pages.js --phase=fetch

Run it in the background and wait; ~186 pages with Playwright, 30-60 minutes. It writes one prompt per card to `.card-page-check-work/prompts/<slug>.txt` and the page text to `.card-page-check-work/pages/<slug>.txt`.

## Step 2 — extract

List the prompt files and fan out **subagents in batches of 8 cards** (~23 subagents). Do NOT read the prompt files into your own context. Give each subagent:

> For each of these card slugs: <slugs>
> Read `/Users/maxwellmelcher/Documents/creditodds/.card-page-check-work/prompts/<slug>.txt`. It is a complete, self-contained extraction prompt — follow its rules exactly and do not apply outside knowledge about the card. Return ONLY a single JSON object mapping each slug to its extracted object, with no prose and no markdown fences:
> {"<slug>": {"annual_fee": ..., "signup_bonus": {...}, "apr": {...}}, ...}
> If a page genuinely does not state a field, use null — never guess. If a page has no usable content at all, omit that slug entirely rather than inventing values.
> Text marked `[STRIKETHROUGH: ...]` is an expired offer: ignore it. Issuer pages advertise OTHER cards too: extract only the card named at the top of the prompt.

Merge the JSON into `.card-page-check-work/extractions.json`. Omit any card you could not extract (an omission is a tracked skip, much safer than a guess).

## Step 3 — finish

    node scripts/check-card-pages.js --phase=finish

This diffs the extractions against YAML and writes the changes into `data/cards/`.

## Step 4 — independent verification (required before publishing)

`git diff --name-only data/cards/` lists the changed cards. If none, skip to Step 5 (publish still persists skip state).

For each changed card, a FRESH subagent (never the one that extracted it) checks the change. Batch up to 5 cards per subagent. Give it, per card: the card name, the path `/Users/maxwellmelcher/Documents/creditodds/.card-page-check-work/pages/<slug>.txt`, and the output of `git diff data/cards/<slug>.yaml`. Instruction:

> For each card, read its page text file and the YAML diff. For EVERY changed value, decide whether the page states the NEW value for THIS card (not a strikethrough/expired offer, not a different card advertised on the same page, not a "targeted"/"may vary" offer). Return ONLY JSON: {"<slug>": {"verdict": "confirmed" | "unconfirmed", "quote": "<the exact sentence from the page that states the new value, or empty>", "why": "<one line>"}}. "confirmed" requires a verbatim quote for every changed field. When in doubt, "unconfirmed".

Then for each card:
- `unconfirmed`, or any changed field without a quote → revert: `git checkout -- data/cards/<slug>.yaml`.
- An Amex `signup_bonus` decrease → revert (see NEVER list).
- A `signup_bonus.value` dropping to 0 or a bonus block disappearing → revert unless the quote explicitly says there is no welcome offer.
Keep a list of every reverted card and why, for the report.

## Step 5 — publish and merge

    ./scripts/check-card-pages-publish.sh

It validates, persists skip state, opens the PR (branch `card-page-check-all-<timestamp>`), and files a `card-page-stale` issue if a card has gone unverified 3 runs running (it then exits non-zero; that is expected).

If a PR was opened, merge it right away:

    gh pr list --state open --json number,headRefName --jq '.[] | select(.headRefName|startswith("card-page-check-")) | .number'
    gh pr merge <number> --squash --delete-branch

If you reverted anything in Step 4, add one PR comment listing the reverted cards and why (`gh pr comment <number> --body ...`) so the audit trail is complete. If the merge fails, read why; fix it if it is trivial (rebase onto main), otherwise close the PR with a comment and report it. Never leave it open.

Then `git checkout main && git pull --ff-only origin main` so the later parts start from the merged state. Do NOT delete `.card-page-check-work/` (the Friday rewards pass reads its pages).

# Part 2 — Issue triage (Mondays only)

Handle every open issue labeled `card-page-stale` or `apply-link-check`:

    gh issue list --state open --label card-page-stale --json number,title,body
    gh issue list --state open --label apply-link-check --json number,title,body

For each card listed, find out why it cannot be verified or why its link is broken. Fetch its `apply_link` (and `page_check_url` / `special_apply_link` if set) with WebFetch; if blocked, try the in-app Browser pane. Then decide:
- **The page moved** and you can find the card's current official apply/landing page on the issuer's own site: update `apply_link` (or `page_check_url`) in the card YAML.
- **The issuer page literally says the card is no longer offered** (and it is not invite-only): you may set `accepting_applications: false`. A redirect to a hub page or a 404 alone is NOT enough (see NEVER list); look for the card by name on the issuer's site first.
- **Bot-blocked / transient / fine now** (including hosts in `KNOWN_BLOCKED_HOSTS` in `scripts/check-card-pages.js`, e.g. samsclub.com): no change.
- **Cannot determine**: no change; name it in the report.

If you changed any YAML: `git checkout -b auto/card-link-fixes-$(date +%Y-%m-%d) origin/main`, make the edits, `npm run build:cards` (must pass), `git checkout -- data/cards.json`, commit, push, `gh pr create` with a body listing each card, the old and new URL, and the page quote that justified it, then `gh pr merge --squash --delete-branch` and return to main.

Close each triaged issue with a comment summarizing what you did per card (`gh issue close <n> --comment ...`). If a card is still unresolved, still close the issue (the stale alarm re-files it if the card keeps failing) and name the card in the report.

# Part 3 — Rewards pass (Fridays only)

## Step R0 — preconditions

`data/cards/` must be clean (`git status --porcelain data/cards/`). If not, STOP the rewards pass and report it. Record the active card count:

    node -e "const fs=require('fs'),y=require('js-yaml');console.log(fs.readdirSync('data/cards').filter(f=>f.endsWith('.yaml')).map(f=>y.load(fs.readFileSync('data/cards/'+f,'utf8'))).filter(d=>d&&d.slug&&d.accepting_applications!==false&&d.apply_link).length)"

## Step R1 — fetch, reusing the card-page pages

    CARD_RB_PAGES_FROM=.card-page-check-work node scripts/check-card-rewards-and-benefits.js --phase=fetch

Expect ~175 of ~186 pages reused and a run of a few minutes. If the log says `CARD_RB_PAGES_FROM: ... not found` or `too old to reuse`, it fell back to a full live fetch (~80 minutes): let it run and say so in the report.

Confirm coverage: `ls .card-rewards-benefits-work/prompts | wc -l` plus fetch failures should equal the Step R0 count. If the log says `Script timeout reached`, `.card-rewards-benefits-work/fetch-state.json` has a `not_reached` list: finish and publish this batch first (R2-R4), then re-run fetch with `CARD_SLUG="<comma-separated not_reached>" CARD_RB_PAGES_FROM=.card-page-check-work` and take that batch through R2-R4 too. Never re-run a bare fetch (it wipes the work dir).

## Step R2 — extract

Fan out subagents in batches of 6 cards (~31 subagents). Do NOT read the prompt files into your own context. Give each:

> For each of these card slugs: <slugs>
> Read `/Users/maxwellmelcher/Documents/creditodds/.card-rewards-benefits-work/prompts/<slug>.txt`. It is a complete, self-contained extraction prompt — follow its rules exactly and do not apply outside knowledge about the card. It tells you the exact JSON shape to return.
> Write the result as a single JSON object mapping each slug to its extracted object to `<a scratchpad path you assign>` using the Write tool, then reply with only a one-line summary of what you included and omitted. Do not paste the JSON into your reply.
> If a page does not state something, omit it rather than guessing; if a page has no usable card content, omit the slug. Extract only the card named at the top of the prompt. Do not re-propose anything equivalent to the card's current benefits, never list the welcome bonus as a benefit, never invent an earn rate from the card's reputation, and ignore `[STRIKETHROUGH: ...]` text.

Merge with `jq -s 'add'` into `.card-rewards-benefits-work/extractions.json`. Cross-check both ways: every key has a prompt file, every prompt file has a key or is a deliberate omission.

## Step R3 — finish and verify

    node scripts/check-card-rewards-and-benefits.js --phase=finish

This applies auto-tier changes to the YAML and writes borderline items to the review queue. Then run the same independent verification as Step 4, against `.card-rewards-benefits-work/pages/<slug>.txt`: a fresh subagent must quote the live page line stating each changed earn rate / benefit / fee for that exact card. Revert every card that is not confirmed (`git checkout -- data/cards/<slug>.yaml`) and keep the list.

## Step R4 — publish and merge

    ./scripts/check-card-rewards-benefits-publish.sh

It opens one PR per modified card (branches `auto/<slug>-rewards-benefits-<date>`) and files the weekly "Card benefits review" issue. Merge every PR it opened:

    gh pr list --state open --json number,headRefName --jq '.[] | select(.headRefName|test("^auto/.*-rewards-benefits-")) | .number'
    gh pr merge <number> --squash --delete-branch   # for each

Same failure rule as Step 5: never leave one open. Then `git checkout main && git pull --ff-only origin main`.

## Step R5 — triage the review queue

Handle every open "Card benefits review" issue (`gh issue list --state open --search "Card benefits review in:title" --json number,body`), including older ones. **Default to decline.** For each item:
- **Accept** only when a page quote (from `.card-rewards-benefits-work/pages/<slug>.txt` or a fresh WebFetch of the apply link) states it unambiguously for that card AND the YAML shape is obvious from existing cards. Follow the repo conventions: brand-limited rates need `merchant_gate` or `merchant_specific`; portal rates use `_portal` categories; wallet-gated rates use `mobile_wallet`; annual spend bonuses are `benefits`, not signup-bonus notes; drop small sub-product credits (~$100 or less) and generic insurance/protection perks.
- **Stale rotating-category periods**: update `current_period` and the rotating categories only if the issuer's page states this quarter's categories (quote it); keep the existing YAML shape of that card. Otherwise leave it and name it in the report.
- **Decline** everything else by adding an entry to `data/review-declined.yaml` in the right section (`rewards_added`, `benefits`, `rewards_value`, etc., matching the existing entries' format) with a one-line `why`.

Do all of it on one branch: `git checkout -b auto/review-triage-$(date +%Y-%m-%d) origin/main`, edit, `npm run build:cards` (must pass), `git checkout -- data/cards.json`, commit, push, `gh pr create` (body: each item and accept/decline/left with the reason), `gh pr merge --squash --delete-branch`, return to main. Then close each review issue with a short comment linking the PR.

## Log the run (for the monthly digest)

Before writing the report, append one record with `node ~/.claude/scheduled-tasks/log-run.js '<json>'`. Do this on EVERY run, including runs that stopped early (status `failed`) or found nothing (status `no_changes`). Fields:
- `routine`: `"card-page-check-local"`
- `status`: `ok` (changes merged), `no_changes`, `partial` (some of the run did not finish, e.g. a timeout or a closed-unmerged PR), or `failed` (stopped before publishing)
- `summary`: one plain sentence on what this run did
- `prs`: PR numbers this run merged or closed; `issues_closed`: issue numbers it closed
- `reverted` / `dropped`: short strings, each "<card or item>: <why>"
- `needs_max`: short strings, each "<item>: <why it needs Max>" (exactly the report's Needs Max items; `[]` if none)
- `notes`: anything Max should know that is not a Needs Max item (a workflow that failed after merge, a fetch that fell back or hit a cap, failed sources)

The log lives in `~/.claude/scheduled-tasks/`, outside the repo, on purpose: never move it into the repo (it would trip the `git status` guards). If the helper errors, fix the JSON and retry once; if it still fails, say so in the report and carry on. A logging failure never stops the run.

# Report

Keep it short; Max skims these monthly.
- Card-page pass: cards verified vs skipped, changes merged (card: field old → new), PR link, and every change you reverted with why.
- Mondays: each stale/broken-link card and what you did.
- Fridays: rewards coverage (fetched / reused / failed / not reached), changes merged, reverted changes, review-queue counts (accepted / declined / left) and anything left.
- A "Needs Max" list: only items from the NEVER list you ran into (e.g. a card that looks discontinued, an Amex SUB decrease you reverted). Leave it out if empty.

# Rules
- Never invent an extraction or a verification quote. An unverified card is a tracked, recoverable state; a wrong card term reaches production and, for a SUB increase, posts to X.
- Never report a partial rewards sweep as a finished one.
- Mass fetch skips usually mean bot-blocking, a network problem, or a missing Playwright binary (`npx playwright install chromium`).