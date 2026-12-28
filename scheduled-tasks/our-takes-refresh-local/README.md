# Our-take refresh (`our-takes-refresh-local`)

A Claude Code desktop scheduled task that rewrites the `our_take` editorial
paragraph on every card in `data/cards/*.yaml`, fact-checks each paragraph
against the card's own data, and merges the result. It has run locally since
2026-10 (before that it was the GitHub workflow `refresh-our-takes.yml`, with
gpt-4o writing the copy). As of 2026-12-18 it is still enabled. This folder
holds everything needed to start it again if it is paused or lost.

| File | What it is |
|------|------------|
| `SKILL.md` | The task prompt, copied verbatim from `~/.claude/scheduled-tasks/our-takes-refresh-local/SKILL.md`. The frontmatter `name` / `description` are what the app shows. |
| `hand-edited.js` | Helper the prompt runs in Step 2. It prints a JSON array of card slugs whose `our_take` was last changed by a person, so the run leaves those alone. Copied from `~/.claude/scheduled-tasks/our-takes-refresh-local/hand-edited.js`. |
| `../log-run.js` | Helper the prompt calls at the end of every run to append one record to `~/.claude/scheduled-tasks/routine-log.jsonl` (read by the monthly digest task). |

Repo scripts the prompt uses (already in the repo, not copied here):
`scripts/refresh-our-takes.js` (the `--phase=prepare` and `--phase=apply`
steps, and the house-style system prompt) and
`scripts/refresh-our-takes-publish.sh` (validates with `build:cards` and opens
the PR). It also runs `npm run build:cards` and `npm run build:best`.

## Schedule

| Setting | Value |
|---------|-------|
| Task id | `our-takes-refresh-local` |
| Title | none set (the app shows the description) |
| Cron | `0 10 2 * *` (10:00 AM local on the 2nd of each month; the app adds up to ~2.5 min of jitter) |
| Model | not pinned (the app's default model) |
| Working dir | `/Users/maxwellmelcher/Documents/creditodds` (hard-coded in `SKILL.md`) |

## What a run does

1. **Preconditions.** Stops if `data/cards/` has uncommitted changes, then
   syncs `main` (or uses a worktree from `origin/main` when the main checkout
   is busy).
2. **Prepare.** Rebuilds `cards.json` and `best.json`, then
   `--phase=prepare` writes one prompt per card to
   `.our-takes-work/prompts/<slug>.txt` (card YAML, CardWire changes from the
   last 120 days, and which Best-of lists the card is on) plus the house rules
   to `.our-takes-work/system-prompt.txt`.
3. **Protect hand-written copy.** `hand-edited.js` lists cards a person wrote
   or edited last. Those get no new take.
4. **Write.** Subagents write the takes in batches of 10 from the prompt files
   only.
5. **Fact-check.** Fresh subagents check each take, 15 cards per batch, against
   its prompt. Failed takes are dropped and those cards keep their current copy.
   If more than half would be dropped, the run stops instead of publishing.
6. **Publish and merge.** `--phase=apply` writes only the `our_take` block of
   each YAML. The publish script opens one PR on
   `auto/our-takes-refresh-<date>`, and the run squash-merges it itself. Max
   does not review it (authorized 2026-10-26).
7. **Log and report.** Appends a record with `log-run.js` and prints a short
   report.

The copy is written in-session by Claude. No OpenAI or Anthropic API key is
involved.

## Starting it again

1. Copy the files back to where the app reads them:

   ```bash
   mkdir -p ~/.claude/scheduled-tasks/our-takes-refresh-local
   ```

   ```bash
   cp scheduled-tasks/our-takes-refresh-local/SKILL.md ~/.claude/scheduled-tasks/our-takes-refresh-local/SKILL.md
   ```

   ```bash
   cp scheduled-tasks/our-takes-refresh-local/hand-edited.js ~/.claude/scheduled-tasks/our-takes-refresh-local/hand-edited.js
   ```

   ```bash
   cp scheduled-tasks/log-run.js ~/.claude/scheduled-tasks/log-run.js
   ```

   If the task is only paused (it still shows in the app's Scheduled list),
   step 1 is only needed when the files under `~/.claude` are gone. Then just
   switch it back on.
2. If the task is gone from the app, recreate it. In a Claude Code session,
   ask: "create a scheduled task `our-takes-refresh-local` from
   `scheduled-tasks/our-takes-refresh-local/SKILL.md`, cron `0 10 2 * *`".
   Or add it in the app's Scheduled tasks UI with those settings.
3. Check the prerequisites below, then use **Run now** once and watch it
   before leaving it on the schedule.

## Prerequisites

- **Repo path.** `SKILL.md` hard-codes
  `/Users/maxwellmelcher/Documents/creditodds`. Edit it if the checkout moves.
- **`gh` CLI** signed in with rights to push branches and merge PRs in
  `CreditOdds/creditodds`.
- **Node and the root `node_modules`.** `hand-edited.js` loads `js-yaml` from
  the current directory's `node_modules`, so run it from the repo root (or a
  worktree with `node_modules` symlinked in).
- **Network access** to the public CloudFront `/card-wire` endpoint, which the
  prepare phase reads for recent card changes.
- **Subagents.** The run fans out about 23 writer and 15 fact-check
  subagents.

## Known gotchas

- **Subagent cap and usage limits.** The app allows 20 subagents at once, so
  the last few writer batches have to wait for slots. On 2026-12-02 the
  usage limit was hit mid-run, and the run finished on 2026-12-04. Most
  "failed" writers had already saved their `out-*.json` before the error, so
  check which output files exist before relaunching any batch.
- **`data/cards/` must be clean, including untracked files.** The publish
  script runs `git add data/cards/`, so an untracked card image left by
  another session would be swept into the PR. On 2026-12-04 the run
  published from a worktree for this reason.
- **The publish step resets `data/best.json`.** Both `build:best` and the
  publish script's `git checkout -- data/best.json` overwrite local
  uncommitted edits to that file. Back it up first if it is dirty.
  `data/cards.json` is untracked, so the prompt's `git checkout --
  data/cards.json` errors and can be skipped.
- **Stale card data.** `main` can move between prepare and merge. Before
  merging, find cards whose YAML changed on `main` since the prompts were
  built and keep `main`'s copy for those (the 2026-12-04 run kept Atmos
  Rewards Business for this reason). A regenerated paragraph can contradict
  a hand correction elsewhere in the same file without any git conflict.
- **What `hand-edited.js` counts as hand-edited.** It decides by commit
  subject: only "refresh our_take editorial copy" and the original "add
  our_take editorial blurbs" count as automated. Keep that squash title. Cards
  added by a person (for example the 13 cards from #2435) count as
  hand-edited, and for those it prints harmless `fatal: path ... exists on
  disk` lines to stderr.
- **Fact-check drop rate.** Writers tend to compare a card to its siblings or
  the market. Stricter rules were added to the system prompt in #2445
  (2026-12-04): that cut failures from about 13% to about 3% on a retry.
  About 17 closed or legacy cards have too little data for a take and are
  always omitted.
- **Targeted retries.** Running `--phase=apply` with only a few takes prints
  "More than half the prepared cards had no usable take; failing the run" but
  still writes the YAML and exits 0.
- **Don't double-run.** `.github/workflows/refresh-our-takes.yml` still
  exists with its cron commented out (manual dispatch only). Leave it that
  way while this task is on.

## Run history

`~/.claude/scheduled-tasks/routine-log.jsonl` has one record per run (filter
on `"routine":"our-takes-refresh-local"`). Recent runs:

| Date | PR | Result |
|------|----|--------|
| 2026-11-02 | #2368 | 212 written, 54 dropped at fact-check, 158 merged |
| 2026-12-04 | #2439 | 211 written, 28 dropped, 182 merged |
| 2026-12-04 | #2444 | manual retry of the 29 dropped or stale cards, 28 merged |

## Related tasks (not copied here)

`card-page-check-local`, `card-news-local` and `creditodds-monthly-digest`
are archived beside this folder. `reddit-datapoints-local` is paused and lives
only in `~/.claude/scheduled-tasks/`. The digest reads the run log this task
writes.
