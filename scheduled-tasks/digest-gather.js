// Collects everything the CreditOdds monthly digest reports on and prints it
// as JSON. Deterministic, no LLM: the digest routine writes prose from this
// output only. Run from the creditodds repo root (it shells out to `gh`).
//
//   node ~/.claude/scheduled-tasks/digest-gather.js [--month=YYYY-MM]
//
// Defaults to the previous calendar month, so a late fire still covers the
// right month. Sources:
//   - ~/.claude/scheduled-tasks/routine-log.jsonl (written by log-run.js)
//   - merged / open PRs, open routine issues, and failed workflow runs (gh)
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const LOG = path.join(os.homedir(), '.claude', 'scheduled-tasks', 'routine-log.jsonl');
// Routines started logging the day after this; earlier days have no records,
// so they are not counted as missed runs.
const LOG_EPOCH = '2026-10-27';

// Scheduled days per routine (local time). Days of week: 0 = Sunday.
const ROUTINES = {
  'card-page-check-local': { title: 'Card sweep', days: { dow: [1, 3, 5] } },
  'card-news-local': { title: 'Card news', days: { dow: [1] } },
  'reddit-datapoints-local': { title: 'Reddit data points + product changes', days: { dow: [3] } },
  'our-takes-refresh-local': { title: 'Our takes refresh', days: { dom: [2] } },
};

// Branch prefix -> bucket. First match wins.
const BUCKETS = [
  ['card-page-check-local', /^(card-page-check-|auto\/card-link-fixes-|auto\/review-triage-|auto\/.+-rewards-benefits)/],
  ['card-news-local', /^auto-news-/],
  ['reddit-datapoints-local', /^(auto-datapoints-|auto-product-changes-)/],
  ['our-takes-refresh-local', /^auto\/our-takes-refresh-/],
  ['manual:dependabot', /^dependabot\//],
  ['manual:refresh-best', /^refresh-best/],
];
const ROUTINE_BRANCH = /^(card-page-check-|auto\/|auto-news-|auto-datapoints-|auto-product-changes-)/;
const ROUTINE_ISSUE_LABELS = ['card-page-stale', 'apply-link-check'];
const ROUTINE_ISSUE_TITLE = /^Card benefits review/;

const gh = (...args) => JSON.parse(execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 1 << 26 }) || '[]');
const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const daysOld = (iso, now) => Math.floor((now - new Date(iso)) / 86400000);

function monthRange(arg, now) {
  let y, m;
  if (arg) {
    const match = /^(\d{4})-(\d{2})$/.exec(arg);
    if (!match) throw new Error(`--month must be YYYY-MM, got ${arg}`);
    [y, m] = [Number(match[1]), Number(match[2]) - 1];
  } else {
    const prev = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    [y, m] = [prev.getFullYear(), prev.getMonth()];
  }
  const first = new Date(y, m, 1);
  const last = new Date(y, m + 1, 0);
  return { month: ymd(first).slice(0, 7), first: ymd(first), last: ymd(last) };
}

function expectedRuns(spec, range, now) {
  const out = [];
  const start = range.first > LOG_EPOCH ? range.first : LOG_EPOCH;
  for (let d = new Date(`${range.first}T12:00:00`); ymd(d) <= range.last; d.setDate(d.getDate() + 1)) {
    const day = ymd(d);
    if (day < start || d > now) continue;
    if ((spec.dow && spec.dow.includes(d.getDay())) || (spec.dom && spec.dom.includes(d.getDate()))) out.push(day);
  }
  return out;
}

function readLog(range) {
  if (!fs.existsSync(LOG)) return { records: [], bad_lines: 0 };
  const records = [];
  let bad = 0;
  for (const line of fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean)) {
    try {
      const r = JSON.parse(line);
      const day = ymd(new Date(r.date));
      if (day >= range.first && day <= range.last) records.push({ ...r, day });
    } catch {
      bad++;
    }
  }
  return { records, bad_lines: bad };
}

function main() {
  const now = new Date();
  const monthArg = (process.argv.find((a) => a.startsWith('--month=')) || '').split('=')[1];
  const range = monthRange(monthArg, now);
  const errors = [];
  const safe = (label, fn, fallback) => {
    try {
      return fn();
    } catch (e) {
      errors.push(`${label}: ${String(e.message).split('\n')[0]}`);
      return fallback;
    }
  };

  // Routine runs from the log, against the schedule.
  const { records, bad_lines } = readLog(range);
  const routines = {};
  for (const [id, spec] of Object.entries(ROUTINES)) {
    const runs = records.filter((r) => r.routine === id);
    const loggedDays = new Set(runs.map((r) => r.day));
    const expected = expectedRuns(spec.days, range, now);
    const status_counts = {};
    for (const r of runs) status_counts[r.status] = (status_counts[r.status] || 0) + 1;
    routines[id] = {
      title: spec.title,
      runs_logged: runs.length,
      status_counts,
      expected_run_days: expected,
      // A run that fired late (app closed) logs a day or two after its slot.
      missed_days: expected.filter((day) => ![0, 1, 2].some((lag) => {
        const d = new Date(`${day}T12:00:00`);
        d.setDate(d.getDate() + lag);
        return loggedDays.has(ymd(d));
      })),
      runs: runs.map((r) => ({
        day: r.day, status: r.status, summary: r.summary, prs: r.prs, issues_closed: r.issues_closed,
        reverted: r.reverted, dropped: r.dropped, notes: r.notes,
      })),
      needs_max: runs.flatMap((r) => (r.needs_max || []).map((item) => ({ day: r.day, item }))),
      merged_prs: [],
    };
  }

  // Merged PRs this month, bucketed by branch.
  const merged = safe('merged PRs', () => gh('pr', 'list', '--state', 'merged', '--search', `merged:${range.first}..${range.last}`,
    '--json', 'number,title,headRefName,mergedAt,url', '--limit', '500'), []);
  const manual = { 'manual:dependabot': [], 'manual:refresh-best': [] };
  const other = [];
  for (const pr of merged) {
    const row = { number: pr.number, title: pr.title, url: pr.url, merged: pr.mergedAt.slice(0, 10) };
    const bucket = (BUCKETS.find(([, re]) => re.test(pr.headRefName)) || [])[0];
    if (!bucket) other.push(row);
    else if (bucket.startsWith('manual:')) manual[bucket].push(row);
    else routines[bucket].merged_prs.push(row);
  }

  // Open PRs: a routine PR open >2 days broke the "never leave it open" rule.
  const open = safe('open PRs', () => gh('pr', 'list', '--state', 'open', '--json', 'number,title,headRefName,createdAt,url', '--limit', '200'), []);
  const openRows = open.map((pr) => ({ number: pr.number, title: pr.title, url: pr.url, branch: pr.headRefName, days_open: daysOld(pr.createdAt, now) }));
  const stuck_routine_prs = openRows.filter((pr) => ROUTINE_BRANCH.test(pr.branch) && pr.days_open > 2);
  const open_manual_prs = openRows.filter((pr) => /^(dependabot\/|refresh-best)/.test(pr.branch));
  const other_open_prs = openRows.filter((pr) => !ROUTINE_BRANCH.test(pr.branch) && !/^(dependabot\/|refresh-best)/.test(pr.branch));

  // Routine-owned issues still open after ~10 days: the Monday/Friday triage should have closed them.
  const issues = safe('open issues', () => gh('issue', 'list', '--state', 'open', '--json', 'number,title,labels,createdAt,url', '--limit', '200'), []);
  const stale_routine_issues = issues
    .filter((i) => i.labels.some((l) => ROUTINE_ISSUE_LABELS.includes(l.name)) || ROUTINE_ISSUE_TITLE.test(i.title))
    .map((i) => ({ number: i.number, title: i.title, url: i.url, days_open: daysOld(i.createdAt, now) }))
    .filter((i) => i.days_open > 10);
  const other_open_issues = issues
    .filter((i) => !i.labels.some((l) => ROUTINE_ISSUE_LABELS.includes(l.name)) && !ROUTINE_ISSUE_TITLE.test(i.title))
    .map((i) => ({ number: i.number, title: i.title, url: i.url, days_open: daysOld(i.createdAt, now) }));

  // Failed workflow runs this month, and whether each workflow is still failing now.
  const failedRuns = safe('failed runs', () => gh('run', 'list', '--status', 'failure', '--created', `${range.first}..${range.last}`,
    '--json', 'workflowName,createdAt,url,headBranch,event', '--limit', '500'), []);
  const byWorkflow = {};
  for (const r of failedRuns) {
    const w = (byWorkflow[r.workflowName] ||= { workflow: r.workflowName, failures: 0, last_failure: null, last_failure_url: null });
    w.failures++;
    if (!w.last_failure || r.createdAt > w.last_failure) Object.assign(w, { last_failure: r.createdAt.slice(0, 10), last_failure_url: r.url });
  }
  const workflow_failures = Object.values(byWorkflow).sort((a, b) => b.failures - a.failures);
  for (const w of workflow_failures) {
    const latest = safe(`latest run of ${w.workflow}`, () => gh('run', 'list', '--workflow', w.workflow, '--limit', '1', '--json', 'conclusion,status,createdAt,url'), [])[0];
    w.latest_run = latest ? { conclusion: latest.conclusion || latest.status, date: latest.createdAt.slice(0, 10), url: latest.url } : null;
  }

  console.log(JSON.stringify({
    month: range.month,
    range,
    generated_at: now.toISOString(),
    log: { path: LOG, records: records.length, bad_lines, epoch: LOG_EPOCH },
    routines,
    broken: { stuck_routine_prs, stale_routine_issues, workflow_failures },
    manual_queues: {
      dependabot_merged: manual['manual:dependabot'],
      refresh_best_merged: manual['manual:refresh-best'],
      open_manual_prs,
    },
    other: { merged_prs: other, open_prs: other_open_prs, open_issues: other_open_issues },
    errors,
  }, null, 2));
}

main();
