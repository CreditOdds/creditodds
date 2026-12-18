---
name: card-news-local
description: Weekly (Mondays) card news: discover, verify, independently fact-check, and auto-merge news via PR. Fully autonomous.
---

Run the weekly CreditOdds card news check (Mondays). You discover credit card news from the past week, verify it, write the articles, have each one independently fact-checked, and **merge the PR yourself**. This routine is fully autonomous: Max does not review it (authorized 2026-10-26). Merging publishes to the site and queues social posts, so the bar is: when uncertain, publish nothing. Never leave a PR open waiting for Max.

Work in `/Users/maxwellmelcher/Documents/creditodds`. No LLM API keys are involved — the model work is yours.

## NEVER publish (drop it, no exceptions)
- Anything that would carry the `rumor` tag, or any claim not confirmed by a source you fetched this run.
- Sign-up bonus changes on existing cards, settlements/lawsuits/fines against card companies, political stories, listicles, single-lounge open/close stories, anything about creditodds itself.
- A "just changed" claim you could not date (see the Wayback check in Step 3).

## Step 0 — preconditions

- `git status --porcelain data/news/` must be empty. If not, STOP and report — do not stash or discard anything.
- `git checkout main && git pull --ff-only origin main`. Leave unrelated dirty files alone.

## Step 1 — fetch

    node scripts/check-card-news.js --phase=fetch

Run it in the background and wait. It reads a week of sources (each day's r/churning News and Updates thread, r/CreditCards top of the week, Doctor of Credit back 8 days, Google News, Brave). Reddit allows about one request a minute from this IP and the run makes about 9 of them, so expect **10–15 minutes**, mostly "Reddit: budget spent, waiting 60s" lines. That is normal pacing. It writes `.card-news-work/triage-prompt.md` (about 200 KB).

- Exit code 2 = EVERY source returned zero candidates: a network/blocking problem. Report it and stop.
- Individual "✗ FAILED" sources are tolerable; note them. "5 of 7 read" on churning means some days were lost to throttling.

## Step 2 — triage, verify, write

Read `.card-news-work/triage-prompt.md` (in sections if needed, but all of it) and follow it exactly: selection criteria, hard exclusions, dedup lists, card database, output schema.

- A few stories may qualify in a week; zero is still a success. Never force a weak story.
- Hard cap 6 items; 0–4 is typical. The "Recent" rule is the last 8 days: check the EVENT date, not the article date.
- VERIFY before writing: fetch the best source for each story with WebFetch (load via ToolSearch "select:WebFetch"). Each item needs either an official issuer page/press release, or two independent tier-1 sources (Doctor of Credit, The Points Guy, NerdWallet, a major outlet). Reddit alone never qualifies. If a source is bot-blocked, try the in-app Browser pane (preview_start with the URL, then get_page_text); if you still cannot read it, drop the story.
- Write each survivor as `.card-news-work/proposed/<id>.yaml` per the schema, always with a `body` (150–400 words). No em dashes anywhere. Titles 35–47 chars. Never invent facts.
- `card_slug` makes the social post tag the issuer; only set it when the story is about that card, not for merchant or network stories.

## Step 3 — independent fact-check (required)

For each proposed file, a FRESH subagent (not the one that wrote it) fact-checks it. Give it the file path and these instructions:

> Read the news item at <path>. Fetch its `source_url` (and any other source it cites) with WebFetch, or the in-app browser if blocked. Check every concrete claim in the title, summary and body: card names, numbers, fees, dates, which issuer. Check the underlying event happened within the last 8 days. If the item says something "just changed", "now", "new" or "starting", look up the issuer page on the Wayback Machine (https://web.archive.org/web/<YYYYMMDD>/<url>) about 2–4 weeks ago to confirm the old state really differed; if you cannot confirm the change is recent, that claim fails. Return ONLY JSON: {"verdict": "pass" | "fail", "problems": ["..."], "fixes": ["<exact wording change that would make a failing claim accurate, if one exists>"]}.

- `pass` → keep.
- `fail` with a simple wording fix that the source supports → apply the fix and have a fresh subagent re-check once; drop it if it fails again.
- Otherwise delete the proposed file. Note each dropped item and why.

## Step 4 — finish, publish, merge

    node scripts/check-card-news.js --phase=finish
    ./scripts/check-card-news-publish.sh

`--phase=finish` validates and moves survivors into `data/news/`; if it rejects an item, fix it in `.card-news-work/proposed/` and re-run, or drop it. The publish script opens a PR from `auto-news-<timestamp>` (prefix is load-bearing) or prints "No news to propose." and exits.

If a PR was opened, merge it:

    gh pr list --state open --json number,headRefName --jq '.[] | select(.headRefName|startswith("auto-news-")) | .number'
    gh pr merge <number> --squash --delete-branch

If the merge fails, fix trivial causes; otherwise close the PR with a comment and report it. Never leave it open. Then `git checkout main && git pull --ff-only origin main`.

## Step 5 — confirm it published

The merge triggers `build-news.yml` (S3 upload, images, Amplify rebuild, social queue). Find its run and wait for it:

    gh run list --workflow=build-news.yml --limit 1 --json databaseId,status,conclusion,headSha
    gh run watch <id> --exit-status

If it failed, read the failed step's log (`gh run view <id> --log-failed`), and report the cause. Do not try to re-post to social by hand.

## Log the run (for the monthly digest)

Before writing the report, append one record with `node ~/.claude/scheduled-tasks/log-run.js '<json>'`. Do this on EVERY run, including runs that stopped early (status `failed`) or found nothing (status `no_changes`). Fields:
- `routine`: `"card-news-local"`
- `status`: `ok` (changes merged), `no_changes`, `partial` (some of the run did not finish, e.g. a timeout or a closed-unmerged PR), or `failed` (stopped before publishing)
- `summary`: one plain sentence on what this run did
- `prs`: PR numbers this run merged or closed; `issues_closed`: issue numbers it closed
- `reverted` / `dropped`: short strings, each "<card or item>: <why>"
- `needs_max`: short strings, each "<item>: <why it needs Max>" (exactly the report's Needs Max items; `[]` if none)
- `notes`: anything Max should know that is not a Needs Max item (a workflow that failed after merge, a fetch that fell back or hit a cap, failed sources)

The log lives in `~/.claude/scheduled-tasks/`, outside the repo, on purpose: never move it into the repo (it would trip the `git status` guards). If the helper errors, fix the JSON and retry once; if it still fails, say so in the report and carry on. A logging failure never stops the run.

## Step 6 — report (short; Max skims these monthly)

- Published items: one line each (title, why it qualified, source verified against) and the PR link; or "no news this week".
- Items dropped at fact-check, with the reason.
- build-news result.
- Sources that failed and how many churning days were read.

## Rules
- Do NOT hand-edit files in `data/news/` — only `--phase=finish` writes there.
- Do NOT commit or touch unrelated dirty files.
- Do not re-run the fetch phase repeatedly: Reddit rate-limits per IP and `reddit-datapoints-local` (Wednesdays) shares that limit.