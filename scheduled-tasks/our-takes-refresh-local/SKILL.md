---
name: our-takes-refresh-local
description: Monthly: regenerate every card's our_take paragraph (skipping hand-edited ones), fact-check, and auto-merge. Fully autonomous.
---

Regenerate the `our_take` editorial paragraph on every CreditOdds card, fact-check it, and **merge the PR yourself**. This routine is fully autonomous: Max does not review it (authorized 2026-10-26). Never leave the PR open waiting for him.

Work in `/Users/maxwellmelcher/Documents/creditodds`. There is no API key; you write the copy.

## Step 0 — preconditions

`data/cards/` must be clean. If `git status --porcelain data/cards/` is non-empty, STOP and report it. Do not stash or discard the user's work.

Then: `git checkout main && git pull --ff-only origin main`. If another session has the working tree on a different branch, do NOT switch it: use a git worktree cut from `origin/main` (symlink `node_modules` into it) and remove it at the end.

## Step 1 — build fresh inputs, then prepare

    npm run build:cards
    npm run build:best
    node scripts/refresh-our-takes.js --phase=prepare

`build:best` matters: the prompt says which "best of" lists a card is on. Afterwards run `git checkout -- data/cards.json data/best.json` so the regenerated artifacts stay out of the diff.

Prepare writes one prompt per card to `.our-takes-work/prompts/<slug>.txt` and the house-style rules to `.our-takes-work/system-prompt.txt`.

## Step 2 — protect hand-written copy

    node ~/.claude/scheduled-tasks/our-takes-refresh-local/hand-edited.js

It prints a JSON array of slugs whose `our_take` was last changed by a human, not by this routine. **Do not write takes for those cards** (leave them out of `takes.json`; an omitted card keeps its existing copy). Name them in the report.

## Step 3 — write the takes

Read `.our-takes-work/system-prompt.txt` yourself, once (it is small). Fan out subagents in batches of 10 cards (~18 subagents), skipping the Step 2 slugs. Do NOT read the card prompts into your own context. Give each subagent:

> You are writing "Our take" editorial copy for CreditOdds. These are the house style rules, and they bind every take you write:
> <paste the full contents of .our-takes-work/system-prompt.txt>
>
> For each of these card slugs: <slugs>
> Read `/Users/maxwellmelcher/Documents/creditodds/.our-takes-work/prompts/<slug>.txt`. It contains the card's full YAML, any recent CardWire changes, and which "best of" lists it appears on. Write that card's take from what the prompt states — do not apply outside knowledge about the card.
> Return ONLY a single JSON object mapping each slug to its take as a plain string, with no prose and no markdown fences:
> {"<slug>": "The take text...", ...}
> Each take is ONE paragraph of plain prose. No markdown, no line breaks inside a take, no em dashes. If you cannot write a card's take, omit that slug rather than returning something thin.

## Step 4 — fact-check

Hand the takes to FRESH subagents (not the writers), 15 cards each, with the same prompt files. Instruction:

> For each slug, compare the take against `/Users/maxwellmelcher/Documents/creditodds/.our-takes-work/prompts/<slug>.txt`. Every number, fee, earn rate, credit, ranking and claim in the take must be stated in that prompt. Return ONLY JSON: {"<slug>": {"verdict": "pass" | "fail", "why": "<one line>"}}.

Drop every `fail` from the set (that card keeps its current copy). Merge the survivors into `.our-takes-work/takes.json`. If more than half the cards would be dropped, something is wrong: stop and report instead of publishing.

## Step 5 — apply, publish, merge

    node scripts/refresh-our-takes.js --phase=apply
    ./scripts/refresh-our-takes-publish.sh

Apply skips takes under 60 characters and leaves byte-identical copy untouched; the publish script validates with `build:cards` and opens one PR (branch `auto/our-takes-refresh-<date>`). Merge it:

    gh pr list --state open --json number,headRefName --jq '.[] | select(.headRefName|startswith("auto/our-takes-refresh-")) | .number'
    gh pr merge <number> --squash --delete-branch

Keep the squash title the publish script set ("chore: refresh our_take editorial copy — <date>"): the Step 2 helper recognizes refresh commits by it. If the merge fails, fix trivial causes, otherwise close the PR with a comment and report it. Then `git checkout main && git pull --ff-only origin main`.

## Log the run (for the monthly digest)

Before writing the report, append one record with `node ~/.claude/scheduled-tasks/log-run.js '<json>'`. Do this on EVERY run, including runs that stopped early (status `failed`) or found nothing (status `no_changes`). Fields:
- `routine`: `"our-takes-refresh-local"`
- `status`: `ok` (changes merged), `no_changes`, `partial` (some of the run did not finish, e.g. a timeout or a closed-unmerged PR), or `failed` (stopped before publishing)
- `summary`: one plain sentence on what this run did
- `prs`: PR numbers this run merged or closed; `issues_closed`: issue numbers it closed
- `reverted` / `dropped`: short strings, each "<card or item>: <why>"
- `needs_max`: short strings, each "<item>: <why it needs Max>" (exactly the report's Needs Max items; `[]` if none)
- `notes`: anything Max should know that is not a Needs Max item (a workflow that failed after merge, a fetch that fell back or hit a cap, failed sources)

The log lives in `~/.claude/scheduled-tasks/`, outside the repo, on purpose: never move it into the repo (it would trip the `git status` guards). If the helper errors, fix the JSON and retry once; if it still fails, say so in the report and carry on. A logging failure never stops the run.

## Step 6 — report (short; Max skims these monthly)

Takes written, cards changed vs unchanged, cards skipped as hand-edited, takes dropped at fact-check (with reasons), and the PR link.

## Rules
- Do NOT hand-edit files under `data/cards/`. Only `--phase=apply` writes card YAML.
- House style is absolute: no em dashes, one paragraph.
- Write only from the card data in the prompt.