# Monthly digest (`creditodds-monthly-digest`)

A Claude Code desktop scheduled task that writes one GitHub issue a month
summarizing what the other CreditOdds routines did, what broke, and what needs
Max. It is the only place Max reads routine results, so the routines can run
and merge their own PRs unattended. It started on 2026-11-01 (October digest,
#2367). This folder holds everything needed to start it again.

| File | What it is |
|------|------------|
| `SKILL.md` | The task prompt, copied verbatim from `~/.claude/scheduled-tasks/creditodds-monthly-digest/SKILL.md`. The frontmatter `name` / `description` are what the app shows. |
| `../digest-gather.js` | Helper the prompt runs in Step 1. Deterministic, no LLM: reads the run log and `gh` (merged/open PRs, open issues, failed workflow runs) and prints one JSON blob for the month. |
| `../log-run.js` | Not called by this task. The routines it reports on call it to append to the run log this task reads. |

## Schedule it ran on

| Setting | Value |
|---------|-------|
| Task id | `creditodds-monthly-digest` |
| Title | CreditOdds monthly digest |
| Cron | `0 9 1 * *` (9:00 AM local on the 1st; the app added up to ~4 min of jitter) |
| Model | not set (app default) |
| Working dir | `/Users/maxwellmelcher/Documents/creditodds` (hard-coded in `SKILL.md`) |
| Enabled | yes, as of 2026-12-18 (next run 2027-01-01) |

## What a run does

1. **Gather.** `node ~/.claude/scheduled-tasks/digest-gather.js >
   /tmp/creditodds-digest.json` covers the previous calendar month by default
   (`--month=YYYY-MM` to pick one). Every number in the digest has to come
   from this JSON.
2. **Cross-check (best effort).** With the scheduled-tasks `list_task_runs`
   tool it counts failed runs of `card-page-check-local`, `card-news-local`,
   `reddit-datapoints-local` and `our-takes-refresh-local`, and runs that never
   logged a record (usually a session that hit the usage limit).
3. **Write** `/tmp/creditodds-digest.md` with sections Needs Max, Broken, What
   the routines did, Also merged this month. No em dashes.
4. **Publish** a GitHub issue titled `Monthly digest: <Month YYYY>` with the
   `monthly-digest` label (created if missing). A rerun edits the issue with
   the same title instead of opening a second one. Other open
   `monthly-digest` issues are closed as superseded. It sends a
   `PushNotification` when that tool is available.

It is **read-only** apart from the digest issue: it never merges, closes or
edits PRs, never closes routine issues, never edits repo files, and never
switches branches.

## Starting it again

1. Copy the files back to where the app reads them:

   ```bash
   mkdir -p ~/.claude/scheduled-tasks/creditodds-monthly-digest
   ```

   ```bash
   cp scheduled-tasks/creditodds-monthly-digest/SKILL.md ~/.claude/scheduled-tasks/creditodds-monthly-digest/SKILL.md
   ```

   ```bash
   cp scheduled-tasks/digest-gather.js ~/.claude/scheduled-tasks/digest-gather.js
   ```

   ```bash
   cp scheduled-tasks/log-run.js ~/.claude/scheduled-tasks/log-run.js
   ```

   If the task is only paused (it still shows in the app's Scheduled list),
   step 1 is only needed when the files under `~/.claude` are gone. Then just
   switch it back on.
2. If the task is gone from the app, recreate it. In a Claude Code session,
   ask: "create a scheduled task `creditodds-monthly-digest` from
   `scheduled-tasks/creditodds-monthly-digest/SKILL.md`, cron `0 9 1 * *`".
   Or add it in the app's Scheduled tasks UI with those settings.
3. To backfill a missed month, use **Run now** and tell it the month, or run
   `node ~/.claude/scheduled-tasks/digest-gather.js --month=YYYY-MM` yourself
   from the repo root.

## Prerequisites and gotchas

- **Repo path.** `SKILL.md` hard-codes
  `/Users/maxwellmelcher/Documents/creditodds`, and `digest-gather.js` must run
  from the repo root because it shells out to `gh` for this repo.
- **`gh` CLI** signed in with rights to read PRs, issues and Actions runs, and
  to create labels and create, edit and close issues in `CreditOdds/creditodds`.
- **Node** (any recent version; the helper uses only built-ins).
- **Scheduled-tasks tools** (`list_task_runs`) for Step 2. Without them the
  step is skipped and the digest says so in one line.
- **PushNotification** only reaches the phone when Remote Control is on;
  otherwise it is silently not sent.
- **Routine list and schedules are hard-coded** in `digest-gather.js`
  (`ROUTINES` days of week / day of month, `BUCKETS` branch prefixes). If a
  routine changes schedule, is paused, or changes its branch prefix, update the
  helper, or it will report missed days and misfile merged PRs.
  `reddit-datapoints-local` has been paused since 2026-11-23 (Reddit RSS
  feeds return 404), so it shows as missed every Wednesday until it is removed
  from `ROUTINES` or restarted.
- **`LOG_EPOCH` is 2026-10-27.** Days before it are never counted as missed.
- **`log.records == 0`** with routines enabled means the routines stopped
  logging or the log moved, not a quiet month.
- **Card sweep runs that hit the 5-hour usage limit** can merge a PR and die
  before logging, so the PR shows under the routine but the day shows as
  missed (seen on 2026-11-20).
- **Paused routines.** If the card sweep or other routines are paused, the
  digest will keep reporting their scheduled days as missed. Pause this task
  too, or trim `ROUTINES`.

## Where its history lives

- The digests themselves: GitHub issues with the `monthly-digest` label
  (#2367 October 2026, #2431 November 2026).
- Its inputs: `~/.claude/scheduled-tasks/routine-log.jsonl`, one record per
  run of the routines it reports on, written by `log-run.js`. This task does
  not write its own records there.

## Related tasks

`card-page-check-local` is archived in `scheduled-tasks/card-page-check-local/`.
`card-news-local`, `our-takes-refresh-local` and `reddit-datapoints-local`
(paused) still live only in `~/.claude/scheduled-tasks/`.
