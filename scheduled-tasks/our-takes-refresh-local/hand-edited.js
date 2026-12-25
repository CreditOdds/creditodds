// Prints a JSON array of card slugs whose `our_take` was last changed by a
// human rather than by the our-takes refresh routine. The routine skips these
// so an unattended refresh never overwrites hand-authored copy.
//
// Run from the repo root (so js-yaml resolves from its node_modules):
//   node ~/.claude/scheduled-tasks/our-takes-refresh-local/hand-edited.js
//
// For each card it walks the commits that touched its YAML, newest first, and
// finds the last one that changed the parsed `our_take` value. That commit's
// subject must be an automated one (the refresh PR, or the original bulk add);
// anything else is a hand edit.
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const yaml = require(path.join(process.cwd(), 'node_modules', 'js-yaml'));

const AUTOMATED = [/refresh our_take editorial copy/i, /add our_take editorial blurbs/i];
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 26 });

function takeAt(sha, file) {
  try {
    const doc = yaml.load(git('show', `${sha}:${file}`));
    return (doc && doc.our_take) || '';
  } catch {
    return '';
  }
}

const handEdited = [];
for (const name of fs.readdirSync('data/cards').filter((f) => f.endsWith('.yaml'))) {
  const file = `data/cards/${name}`;
  const commits = git('log', '--format=%H%x09%s', 'HEAD', '--', file)
    .trim().split('\n').filter(Boolean).map((l) => l.split('\t'));
  for (const [sha, subject] of commits) {
    if (takeAt(sha, file) === takeAt(`${sha}^`, file)) continue;
    if (!AUTOMATED.some((re) => re.test(subject))) {
      const slug = (yaml.load(fs.readFileSync(file, 'utf8')) || {}).slug || name.replace(/\.yaml$/, '');
      handEdited.push(slug);
    }
    break;
  }
}
console.log(JSON.stringify(handEdited));
