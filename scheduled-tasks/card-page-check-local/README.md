# Card sweep (`card-page-check-local`)

A Claude Code desktop scheduled task that keeps card terms in `data/cards/*.yaml`
in line with the issuers' live pages. It ran from 2026-07 until it was paused on
2026-12-18. This folder holds everything needed to start it again.

| File | What it is |
|------|------------|
| `SKILL.md` | The task prompt, copied verbatim from `~/.claude/scheduled-tasks/card-page-check-local/SKILL.md`. The frontmatter `name` / `description` are what the app shows. |
| `../log-run.js` | Helper the prompt calls at the end of every run to append one record to `~/.claude/scheduled-tasks/routine-log.jsonl` (read by the monthly digest task). |

## Schedule it ran on

| Setting | Value |
|---------|-------|
| Task id | `card-page-check-local` |
| Title | Card sweep (pages Mon/Wed/Fri + Friday rewards) |
| Cron | `0 7 * * 1,3,5` (7:00 AM local, Mon/Wed/Fri; the app added up to ~9 min of jitter) |
| Model | `claude-opus-5-5` |
| Working dir | `/Users/maxwellmelcher/Documents/creditodds` (hard-coded in `SKILL.md`) |

## What a run does

- **Every run (Mon/Wed/Fri): card-page pass.** It fetches each active card's
  page with `node scripts/check-card-pages.js --phase=fetch` (Playwright,
  30-60 min). Subagents then pull `annual_fee` / `signup_bonus` / `apr` out of
  each page, and `--phase=finish` writes the differences into the YAML. A fresh
  subagent then has to quote the live page for every change; anything it can't
  quote is reverted. `scripts/check-card-pages-publish.sh` opens the PR and the
  run merges it.
- **Mondays: issue triage.** It works through open `card-page-stale` and
  `apply-link-check` issues, fixing moved apply links and closing the issues.
- **Fridays: rewards pass.** It reuses the fetched pages for
  `scripts/check-card-rewards-and-benefits.js` (`rewards[]`, `benefits[]`,
  `foreign_transaction_fee`). It verifies the same way, opens one PR per card,
  and then triages the weekly "Card benefits review" issue. Accepted items go
  into the YAML; declined ones go into `data/review-declined.yaml`.
- **It is fully autonomous.** It merges its own PRs and closes its own issues.
  The NEVER list in `SKILL.md` covers what it must leave for Max: renames or
  new cards, discontinuing a card, Amex bonus decreases, and anything under
  `apps/api/`, workflows or scripts.

All the logic lives in the repo's `scripts/check-card-pages*.{js,sh}` and
`scripts/check-card-rewards-*.{js,sh}`. The prompt only orchestrates them.

## Starting it again

1. Copy the files back to where the app reads them:

   ```bash
   mkdir -p ~/.claude/scheduled-tasks/card-page-check-local
   ```

   ```bash
   cp scheduled-tasks/card-page-check-local/SKILL.md ~/.claude/scheduled-tasks/card-page-check-local/SKILL.md
   ```

   ```bash
   cp scheduled-tasks/log-run.js ~/.claude/scheduled-tasks/log-run.js
   ```

   If the task is only paused (it still shows in the app's Scheduled list),
   step 1 is only needed when the files under `~/.claude` are gone. Then just
   switch it back on.
2. If the task is gone from the app, recreate it. In a Claude Code session,
   ask: "create a scheduled task `card-page-check-local` from
   `scheduled-tasks/card-page-check-local/SKILL.md`, cron `0 7 * * 1,3,5`,
   model Opus". Or add it in the app's Scheduled tasks UI with those settings.
3. Check the prerequisites below, then use **Run now** once and watch it before
   leaving it on the schedule.

## Prerequisites and gotchas

- **Repo path.** `SKILL.md` hard-codes
  `/Users/maxwellmelcher/Documents/creditodds`. Edit it if the checkout moves.
- **Playwright Chromium** must be installed (`npx playwright install
  chromium`). When it's missing, almost every card is skipped, which looks
  like bot-blocking. PNC and PenFed also need real Google Chrome installed.
- **`gh` CLI** has to be signed in with rights to push branches, merge PRs, and
  comment on and close issues in `CreditOdds/creditodds`.
- **Clean `data/cards/`.** The run stops if `git status --porcelain
  data/cards/` is non-empty. When the main checkout is dirty or on another
  branch, recent runs worked in a throwaway worktree cut from `origin/main`
  (with `node_modules` symlinked in) and removed it at the end. Scheduled
  tasks share the main checkout, so check for other running sessions before
  switching branches.
- **Skip-tracking state** is kept on `main` in
  `.github/card-page-check-state.json`. After 3 unverified runs in a row, a
  card gets a `card-page-stale` issue. When the task restarts, the counts pick
  up where they left off.
- **Known noisy cards (as of 2026-12-18):**
  - Bank of America and PayPal pages block headless fetches (known-blocked list).
  - Amazon Store shows a bot interstitial; issue #2479 is open for it.
  - The Amazon Business and Prime Business Mastercards share a U.S. Bank page
    with a targeted "$100 or greater" offer. Every run proposes $100 and
    verification reverts it.
  - Graphite's 2,000 → 1,500 bonus drop is suppressed as a possibly targeted
    variant.
- **Run history.** `~/.claude/scheduled-tasks/routine-log.jsonl` has one record
  per run (filter on `"routine":"card-page-check-local"`). The last run was
  2026-12-18 and merged #2480 and #2482.

## Related tasks (not copied here)

These live in `~/.claude/scheduled-tasks/` and are still separate:
`card-news-local`, `our-takes-refresh-local`, `reddit-datapoints-local`
(paused), and `creditodds-monthly-digest`, which reads the run log this task
writes. The digest also uses `~/.claude/scheduled-tasks/digest-gather.js`.
`card-rewards-benefits-local` was retired on 2026-10-26 when it was folded into
this task's Friday pass.
