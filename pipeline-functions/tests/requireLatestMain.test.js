'use strict';
// A deploy of the Cloud Functions must be refused from a copy of the repo that does not contain everything
// on origin/main (an outdated copy would roll the live functions back and undo security fixes).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { check } = require('../../scripts/require-latest-main.js');

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args],
  { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** A bare "origin" plus two clones (a = the copy being deployed, b = someone else), all with one commit on main. */
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'latest-main-'));
  const origin = path.join(root, 'origin.git');
  const a = path.join(root, 'a');
  const b = path.join(root, 'b');
  git(root, 'init', '--bare', '-b', 'main', origin);
  git(root, 'clone', '-q', origin, a);
  fs.writeFileSync(path.join(a, 'f.txt'), '1');
  git(a, 'add', '.'); git(a, 'commit', '-q', '-m', 'first'); git(a, 'push', '-q', 'origin', 'HEAD:main');
  git(root, 'clone', '-q', origin, b);
  return { root, origin, a, b };
}
const commit = (dir, file, msg) => { fs.writeFileSync(path.join(dir, file), msg); git(dir, 'add', '.'); git(dir, 'commit', '-q', '-m', msg); };

test('a copy that has everything on origin/main may deploy', () => {
  const { a } = setup();
  const r = check({ cwd: a, env: {} });
  assert.strictEqual(r.ok, true);
});

test('a copy that is ahead of origin/main (its own new work on top) may deploy', () => {
  const { a } = setup();
  commit(a, 'mine.txt', 'my own work');
  assert.strictEqual(check({ cwd: a, env: {} }).ok, true);
});

test('a copy that is behind origin/main is refused, and told what is missing', () => {
  const { a, b } = setup();
  commit(b, 'new.txt', 'security fix on main'); git(b, 'push', '-q', 'origin', 'HEAD:main');
  const r = check({ cwd: a, env: {} });
  assert.strictEqual(r.ok, false);
  assert.match(r.message, /1 commit/);
  assert.match(r.message, /security fix on main/);
  assert.match(r.message, /git merge origin\/main/);
});

test('a copy that has its own work but lacks what is on main is refused too', () => {
  const { a, b } = setup();
  commit(b, 'new.txt', 'fix on main'); git(b, 'push', '-q', 'origin', 'HEAD:main');
  commit(a, 'mine.txt', 'my own work');
  assert.strictEqual(check({ cwd: a, env: {} }).ok, false);
});

test('if origin/main cannot be fetched the deploy is refused (it cannot be shown to be up to date)', () => {
  const { a, origin } = setup();
  fs.rmSync(origin, { recursive: true, force: true });
  const r = check({ cwd: a, env: {} });
  assert.strictEqual(r.ok, false);
  assert.match(r.message, /could not/i);
});

test('FORCE_DEPLOY_OUTDATED=yes is the one deliberate way past it (for example a rollback)', () => {
  const { a, b } = setup();
  commit(b, 'new.txt', 'fix on main'); git(b, 'push', '-q', 'origin', 'HEAD:main');
  const r = check({ cwd: a, env: { FORCE_DEPLOY_OUTDATED: 'yes' } });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.forced, true);
  assert.strictEqual(check({ cwd: a, env: { FORCE_DEPLOY_OUTDATED: '1' } }).ok, false);   // only the exact word counts
});
