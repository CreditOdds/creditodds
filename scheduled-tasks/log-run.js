// Appends one run record to ~/.claude/scheduled-tasks/routine-log.jsonl, the
// file the monthly digest reads. Lives outside the repo on purpose: routines
// guard on `git status --porcelain`, and some run in worktrees, so a repo path
// would trip those guards and split the log across checkouts.
//
//   node ~/.claude/scheduled-tasks/log-run.js '<json>'
//
// Required: routine, status (ok | no_changes | partial | failed), summary.
// Optional arrays of short strings: prs (numbers), issues_closed (numbers),
// reverted, dropped, needs_max, notes. `date` defaults to now.
const fs = require('fs');
const os = require('os');
const path = require('path');

const LOG = path.join(os.homedir(), '.claude', 'scheduled-tasks', 'routine-log.jsonl');
const STATUSES = ['ok', 'no_changes', 'partial', 'failed'];
const LISTS = ['prs', 'issues_closed', 'reverted', 'dropped', 'needs_max', 'notes'];

function fail(msg) {
  console.error(`log-run: ${msg}`);
  process.exit(1);
}

let rec;
try {
  rec = JSON.parse(process.argv[2] || '');
} catch (e) {
  fail(`argument is not valid JSON (${e.message})`);
}
if (!rec || typeof rec !== 'object' || Array.isArray(rec)) fail('expected a JSON object');
if (typeof rec.routine !== 'string' || !rec.routine) fail('routine is required');
if (!STATUSES.includes(rec.status)) fail(`status must be one of ${STATUSES.join(', ')}`);
if (typeof rec.summary !== 'string' || !rec.summary) fail('summary is required');
for (const k of LISTS) {
  if (rec[k] === undefined) rec[k] = [];
  if (!Array.isArray(rec[k])) fail(`${k} must be an array`);
}
rec.date = rec.date || new Date().toISOString();

fs.appendFileSync(LOG, JSON.stringify(rec) + '\n');
console.log(`logged ${rec.routine} ${rec.status} to ${LOG}`);
