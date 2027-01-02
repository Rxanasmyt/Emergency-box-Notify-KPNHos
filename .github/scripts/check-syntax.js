'use strict';
/**
 * Pre-deploy syntax gate for index.html.
 *
 * firebase-deploy.yml previously had NO check of any kind before pushing
 * straight to the live production app — a syntax error in index.html's
 * inline <script> (the entire DCComponent app lives in one such block)
 * would deploy directly to the real hospital site with zero warning,
 * discovered only when someone opened it and found a blank/broken page.
 * This extracts every inline (non-src) <script> tag in index.html and runs
 * each one through `node --check`, failing the workflow (blocking the
 * deploy) if any of them don't parse — the same manual check this app's
 * own development process already runs before every commit, now enforced
 * automatically instead of relying on a human remembering to run it.
 *
 * Deliberately only a syntax check, not a full test suite — this repo has
 * no build step and no bundler, so there's nothing further to "compile";
 * catching a parse error is the cheap, high-value thing worth gating on.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const INDEX_HTML = path.join(__dirname, '..', '..', 'index.html');
let html = fs.readFileSync(INDEX_HTML, 'utf8');

// Strip HTML comments before scanning for <script> tags — this file's own
// documented gotcha (see CLAUDE.md's note on never writing "<x-dc" outside
// the real template block, "not even inside an HTML comment") applies
// equally here: an explanatory comment mentioning the literal text
// "<script>" (e.g. "...instead of starting only once each <script> tag is
// reached") is plain prose, not a real tag, but a naive regex can't tell
// the difference and will treat it as one, corrupting where it thinks the
// real script boundaries are.
html = html.replace(/<!--[\s\S]*?-->/g, '');

// Every remaining inline <script> (no src=) — there are two in this app:
// the small <head> service-worker-registration snippet, and the large
// DCComponent app script (type="text/x-dc" so a real browser never
// auto-executes it — support.js's own runtime evaluates it directly as
// JS instead, which is exactly why it still needs to be valid JS syntax).
// Check both, not just the biggest one, so a mistake in either is caught.
const scriptRe = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g;
let match;
let count = 0;
let failed = false;

while ((match = scriptRe.exec(html))) {
  count++;
  const code = match[1];
  const tmpFile = path.join(os.tmpdir(), `eb-inline-script-${count}-${process.pid}.js`);
  fs.writeFileSync(tmpFile, code);
  try {
    execFileSync(process.execPath, ['--check', tmpFile], { stdio: 'pipe' });
    console.log(`✅ inline <script> #${count} (${code.length.toLocaleString()} chars): syntax OK`);
  } catch (err) {
    failed = true;
    console.error(`❌ inline <script> #${count}: SYNTAX ERROR`);
    console.error((err.stderr || err.message || '').toString());
  } finally {
    fs.unlinkSync(tmpFile);
  }
}

// index.html's APP_VERSION must equal sw.js's CACHE_NAME suffix, or the login
// screen's "new version available" check would loop / never fire.
{
  const swSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'sw.js'), 'utf8');
  const swV = /CACHE_NAME\s*=\s*'eb-notify-v([\d.]+)'/.exec(swSrc);
  const appV = /get APP_VERSION\(\)\s*\{\s*return '([\d.]+)'/.exec(html);
  if (!swV || !appV || swV[1] !== appV[1]) {
    console.error(`❌ version mismatch: sw.js CACHE_NAME=${swV && swV[1]} vs index.html APP_VERSION=${appV && appV[1]} — bump both together.`);
    process.exit(1);
  }
  console.log(`✅ app version in sync: ${appV[1]}`);
}

// The daily alert keeps its own copy of the HAD list; it must match the app's.
{
  const cron = fs.readFileSync(path.join(__dirname, 'check-expiry.js'), 'utf8');
  const block = /\n  DRUGS = \[([\s\S]*?)\n  \];/.exec(html), set = /HAD_DRUGS = new Set\(\[([\s\S]*?)\]\)/.exec(cron);
  const app = block ? [...block[1].matchAll(/name: '([^']+)', had: true/g)].map(m => m[1]).sort() : [];
  const job = set ? [...set[1].matchAll(/'([^']+)'/g)].map(m => m[1]).sort() : [];
  if (!app.length || app.join('|') !== job.join('|')) {
    console.error('❌ HAD drugs differ between index.html DRUGS and check-expiry.js HAD_DRUGS — update both.');
    process.exit(1);
  }
  console.log(`✅ HAD list in sync: ${app.length} drugs`);
}

// The LINE scripts run only when something happens in a ward: load them here, so a
// typo stops the deploy instead of the next alert.
for (const f of ['line', 'daily-line', 'month-line', 'usage-alert', 'problem-alert', 'return-alert', 'resolution-alert']) require(`./${f}.js`);
console.log('✅ LINE scripts load');

// GitHub switches off every workflow with a schedule after 60 days without a commit, and a
// workflow that is off can not be started from outside either. Only the backup may have one.
for (const f of require('fs').readdirSync(`${__dirname}/../workflows`)) {
  if (f !== 'daily-backup.yml' && /^\s*schedule\s*:/m.test(require('fs').readFileSync(`${__dirname}/../workflows/${f}`, 'utf8'))) {
    console.error(`❌ ${f} has a schedule: put it in daily-backup.yml, or the 09:00 message stops after 60 days without a commit.`);
    process.exit(1);
  }
}
console.log('✅ no schedule in the workflows that are started from outside');

if (!count) {
  console.error('❌ no inline <script> tags found in index.html — the extraction regex may be broken, or index.html was restructured. Fix this check, do not just ignore it.');
  process.exit(1);
}

if (failed) {
  console.error(`\n❌ ${count} inline <script> block(s) checked, at least one failed. Deploy blocked.`);
  process.exit(1);
}

console.log(`\n✅ All ${count} inline <script> block(s) in index.html parse correctly.`);
