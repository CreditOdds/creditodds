# Weekly card news (`card-news-local`)

A Claude Code desktop scheduled task that finds the past week's credit card
news, verifies it, writes it up as `data/news/*.yaml`, has every item
fact-checked by a fresh subagent, and merges the PR itself. Its first logged run
was 2026-11-02 (the fetch script dates from 2026-07-24), and it moved to weekly
Mondays in #2362. This folder holds everything needed to start it again.

| File | What it is |
|------|------------|
| `SKILL.md` | The task prompt, copied verbatim from `~/.claude/scheduled-tasks/card-news-local/SKILL.md`. The frontmatter `name` / `description` are what the app shows. |
| `../log-run.js` | Helper the prompt calls at the end of every run to append one record to `~/.claude/scheduled-tasks/routine-log.jsonl` (read by the monthly digest task). Shared with `card-page-check-local`. |

## Schedule it ran on

| Setting | Value |
|---------|-------|
| Task id | `card-news-local` |
| Title | None set (the app shows the description: "Weekly (Mondays) card news: discover, verify, independently fact-check, and auto-merge news via PR. Fully autonomous.") |
| Cron | `0 9 * * 1` (9:00 AM local, Mondays; the app added up to ~1 min of jitter) |
| Model | Not set on the task (it runs on the app's default model) |
| Working dir | `/Users/maxwellmelcher/Documents/creditodds` (hard-coded in `SKILL.md`) |
| Enabled | Yes, as of 2026-12-18 |

## What a run does

1. **Preconditions.** Stops if `data/news/` has any uncommitted change, then
   fast-forwards `main`.
2. **Fetch.** `node scripts/check-card-news.js --phase=fetch` reads a week of
   sources (r/churning daily threads, r/CreditCards, Doctor of Credit, Google
   News, Brave) and writes `.card-news-work/triage-prompt.md` with the
   candidates, the card database, and the dedup lists.
3. **Triage and verify.** Claude picks at most 6 stories that pass the prompt's
   criteria, verifies each against an issuer page or two independent tier-1
   outlets, and writes `.card-news-work/proposed/<id>.yaml`.
4. **Independent fact-check.** A fresh subagent checks every claim, including
   a Wayback Machine check on any "just changed" claim. A failing item gets one
   wording fix and one re-check, otherwise it is dropped.
5. **Publish and merge.** `node scripts/check-card-news.js --phase=finish`
   validates and moves survivors into `data/news/`, then
   `scripts/check-card-news-publish.sh` opens an `auto-news-<timestamp>` PR from
   a throwaway worktree cut from `origin/main`. The run squash-merges it.
6. **Confirm.** Waits for `build-news.yml` (S3 upload, hero images, Amplify
   rebuild, social queue, IndexNow) and reports the result.
7. **Log.** Appends one record via `log-run.js`, then writes a short report.

It is fully autonomous (Max authorized self-merging on 2026-10-26). The NEVER
list in `SKILL.md` covers what it must drop: rumors, sign-up bonus changes on
existing cards, settlements and lawsuits, political stories, listicles,
single-lounge stories, anything about CreditOdds, and undatable "just changed"
claims.

Repo scripts it relies on (not copied, they live on `main`):
`scripts/check-card-news.js`, `scripts/check-card-news-publish.sh`,
`npm run build:cards`, `npm run build:news`, and the
`.github/workflows/build-news.yml` and `reject-news.yml` workflows.

## Starting it again

1. Copy the files back to where the app reads them:

   ```bash
   mkdir -p ~/.claude/scheduled-tasks/card-news-local
   ```

   ```bash
   cp scheduled-tasks/card-news-local/SKILL.md ~/.claude/scheduled-tasks/card-news-local/SKILL.md
   ```

   ```bash
   cp scheduled-tasks/log-run.js ~/.claude/scheduled-tasks/log-run.js
   ```

   If the task is only paused (it still shows in the app's Scheduled list),
   step 1 is only needed when the files under `~/.claude` are gone. Then just
   switch it back on.
2. If the task is gone from the app, recreate it. In a Claude Code session,
   ask: "create a scheduled task `card-news-local` from
   `scheduled-tasks/card-news-local/SKILL.md`, cron `0 9 * * 1`". Or add it in
   the app's Scheduled tasks UI with those settings.
3. Check the prerequisites below, then use **Run now** once and watch it before
   leaving it on the schedule.

## Prerequisites and gotchas

- **Repo path.** `SKILL.md` hard-codes
  `/Users/maxwellmelcher/Documents/creditodds`. Edit it if the checkout moves.
- **`gh` CLI** has to be signed in with rights to push branches, open and merge
  PRs, and watch workflow runs in `CreditOdds/creditodds`.
- **Node and repo dependencies** installed in the checkout (`npm ci` at the
  root). The publish step runs `npm run build:cards` and `npm run build:news`.
- **`BRAVE_SEARCH_API_KEY`** (optional) in the repo-root `.env`. Without it the
  Brave source is skipped. No LLM API keys are needed locally; the OpenAI key
  for hero images and social copy lives in GitHub Actions secrets.
- **Web access for verification.** The prompt asks for WebFetch. In some
  sessions WebFetch is not loaded directly, and runs used `web-fetch`
  subagents instead. The in-app Browser pane is the fallback for bot-blocked
  sources.
- **Reddit RSS is dead.** Since 2026-11-18 both Reddit feeds return 404, so
  recent runs read 0 churning days and relied on Doctor of Credit, Google News
  and Brave. Fixing it means the official Reddit API, which needs Max's
  go-ahead. Reddit also rate-limits per IP (about one request a minute), shared
  with `reddit-datapoints-local`, so never re-run the fetch phase repeatedly.
- **Wayback Machine can be offline.** The fact-check needs it for "just
  changed" claims. On 2026-12-14 it was down and an item first failed on that
  alone; it passed a re-check after an attribution wording fix.
- **Dirty main checkout.** Scheduled tasks share the main checkout. Unrelated
  dirty files can make `git pull --ff-only` abort; that is harmless here
  because the publish script builds its branch from `origin/main` in a
  worktree. Only a dirty `data/news/` stops the run.
- **Merging publishes.** The merge queues social posts unread, and a
  `card_slug` on an item makes the post tag the issuer. Only set it when the
  story is about that card. News date is the PR date.
- **Rejecting a PR.** Adding the `news:reject` label and closing an
  `auto-news-*` PR records the items in `data/news-rejected.yaml` so they are
  not proposed again. The `auto-news-` branch prefix is load-bearing for this.
- **Never hand-edit `data/news/`.** Only `--phase=finish` writes there.

## Run history

`~/.claude/scheduled-tasks/routine-log.jsonl` has one record per run (filter on
`"routine":"card-news-local"`). As of 2026-12-18 it holds 7 runs, from
2026-11-02 to 2026-12-14. The last run merged #2471 (eBay World Elite
Mastercard launch and the Chase Sapphire referral rule).

## Related tasks (not copied here)

These live in `~/.claude/scheduled-tasks/` and are still separate:
`our-takes-refresh-local`, `reddit-datapoints-local` (paused), and
`creditodds-monthly-digest`, which reads the run log this task writes and also
uses `~/.claude/scheduled-tasks/digest-gather.js`. `card-page-check-local` is
archived next to this folder.
