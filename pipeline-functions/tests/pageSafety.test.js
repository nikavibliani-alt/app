'use strict';
// The owner pages: stored values cannot become code in a click handler, and stored addresses are links only if https.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const read = f => fs.readFileSync(path.join(__dirname, '../..', f), 'utf8');
const PAGES = ['checkin-admin.html', 'inbox.html', 'cleaner.html'];

const helpers = page => {
  const m = read(page).match(/<script>\/\* safe-values \*\/([\s\S]*?)<\/script>/);
  assert.ok(m, page + ' has no safe-values block');
  const window = {};
  new Function('window', m[1])(window);
  return window;
};

test('a value inside a click handler stays a value, whatever it contains', () => {
  const { jsArg } = helpers('checkin-admin.html');
  for (const evil of ["x');alert(1);//", 'a"b<c>&d`e', 'back\\slash', 'line\nbreak', "${alert(1)}", 'ქართული 😀', 'R123_1', '']) {
    const code = `fn('${jsArg(evil)}')`;
    assert.ok(!/[<>"&]/.test(code), 'unsafe in an attribute: ' + code);
    let got;
    new Function('fn', 'alert', code)(v => { got = v; }, () => assert.fail('code ran'));
    assert.equal(got, evil);
  }
});

test('only https, the page\'s own files and its own previews become links or pictures', () => {
  for (const page of PAGES) {
    const { safeUrl } = helpers(page);
    for (const ok of ['https://firebasestorage.googleapis.com/v0/b/x/o/a?alt=media', 'assets/icon.png', '/logo.png', 'blob:https://a/1', 'data:image/png;base64,AA']) assert.equal(safeUrl(ok), ok, ok);
    for (const bad of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', ' java\tscript:alert(1)', 'http://x.test/a', '//evil.test/x', 'data:text/html,<script>', 'data:image/svg+xml,<svg>', 'vbscript:x']) assert.equal(safeUrl(bad), '', bad);
  }
});

test('no page puts an unprotected value inside a quoted handler string, and every stored link goes through safeUrl', () => {
  for (const page of PAGES) {
    const s = read(page);
    for (const m of s.matchAll(/\son[a-z]+="((?:\$\{(?:[^{}`]|\{(?:[^{}`]|\{[^{}]*\})*\})*\}|[^"\n])*)"/g)) {
      const value = m[1];
      for (const x of value.matchAll(/\$\{((?:[^{}`]|\{(?:[^{}`]|\{[^{}]*\})*\})*)\}/g)) {
        const quotes = (value.slice(0, x.index).replace(/\$\{[^}]*\}/g, '').match(/'/g) || []).length;
        if (quotes % 2 === 1) assert.match(x[1], /^jsArg\(/, `${page}: ${m[0].slice(0, 90)}`);
      }
    }
    for (const m of s.matchAll(/(?:href|src)=\\?"\$\{((?:[^{}`]|\{(?:[^{}`]|\{[^{}]*\})*\})*)\}/g)) assert.match(m[1], /safeUrl\(|^NO_SMOKING_IMG$/, `${page}: ${m[0].slice(0, 90)}`);
    for (const m of s.matchAll(/(?:window\.stayDecide|window\.openDetail|window\.openResDetail|openGpEditor)\(\\?'\$\{([^}]*)\}/g)) assert.match(m[1], /^jsArg\(|^status$/, `${page}: ${m[0]}`);
  }
});
