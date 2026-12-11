#!/usr/bin/env node
'use strict';
/**
 * Deploy guard: refuses to deploy Cloud Functions from a copy of the repo that does not contain everything
 * on origin/main. An outdated copy would roll the live functions back (and undo security fixes made since).
 *
 * Runs as the first "predeploy" step of each functions entry in firebase.json, so it protects every
 * `firebase deploy --only functions...`. Exit 0 = go ahead, exit 1 = refused.
 *
 * Ahead of main is fine (your own new work on top). Behind or diverged is refused: run `git merge origin/main`.
 * The one deliberate way past it (for example rolling back to an older version) is FORCE_DEPLOY_OUTDATED=yes.
 * It can only protect a copy that already has this file, so an old copy must merge main once, first.
 */
const { execFileSync } = require('node:child_process');

function check({ cwd = process.cwd(), env = process.env } = {}) {
  if (env.FORCE_DEPLOY_OUTDATED === 'yes') {
    return { ok: true, forced: true, message: 'FORCE_DEPLOY_OUTDATED=yes: skipping the "is this copy up to date with main" check.' };
  }
  const git = args => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

  try {
    git(['fetch', '--quiet', 'origin', 'main']);
  } catch (e) {
    return {
      ok: false,
      message: 'Deploy refused: could not fetch origin/main to check that this copy is up to date '
        + '(offline, or not a git copy of the repo). Fix that and try again.',
    };
  }

  try {
    git(['merge-base', '--is-ancestor', 'origin/main', 'HEAD']);
    return { ok: true, message: 'This copy contains everything on origin/main.' };
  } catch (e) {
    if (e.status !== 1) {
      return { ok: false, message: 'Deploy refused: could not compare this copy with origin/main.' };
    }
  }

  let behind = '?';
  let latest = '';
  try {
    behind = git(['rev-list', '--count', 'HEAD..origin/main']);
    latest = git(['log', '--format=%h %s', '-5', 'HEAD..origin/main']).split('\n').map(l => `  ${l}`).join('\n');
  } catch (e) { /* the refusal below still stands */ }
  return {
    ok: false,
    behind,
    message: [
      `Deploy refused: this copy is missing ${behind} commit${behind === '1' ? '' : 's'} that are on origin/main.`,
      'Deploying it would roll the live functions back and undo fixes made since (security fixes included).',
      latest && 'Newest of the missing commits:',
      latest,
      'Fix: git fetch origin && git merge origin/main   (resolve any conflicts, run the tests), then deploy again.',
      'Only for a deliberate rollback: FORCE_DEPLOY_OUTDATED=yes firebase deploy ...',
    ].filter(Boolean).join('\n'),
  };
}

module.exports = { check };

if (require.main === module) {
  const r = check();
  (r.ok ? console.log : console.error)(r.message);
  process.exit(r.ok ? 0 : 1);
}
