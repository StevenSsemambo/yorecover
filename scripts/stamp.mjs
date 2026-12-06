// Run on every deploy (Netlify build command): node scripts/stamp.mjs
//  1. checks that sw.js pre-caches exactly the files the app needs, so offline use cannot
//     silently break when a file is added or renamed;
//  2. replaces VERSION in sw.js with a hash of all files, so each release has its own cache.
// "node scripts/stamp.mjs --check" only does step 1 (used by the tests).
import { readdirSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('../public/', import.meta.url)));
const SW = join(ROOT, 'sw.js');
const NOT_PRECACHED = new Set(['sw.js', '_headers']);
const isLicense = (p) => p.startsWith('fonts/LICENSE');

function walk(dir) {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

const files = walk(ROOT).map((p) => relative(ROOT, p).split(sep).join('/')).sort();
const swText = readFileSync(SW, 'utf8');
const block = swText.match(/const FILES = \[([\s\S]*?)\];/);
if (!block) { console.error('sw.js: could not find the FILES list'); process.exit(1); }
const listed = [...block[1].matchAll(/'([^']+)'/g)].map((m) => m[1]).filter((f) => f !== './');

const expected = files.filter((f) => !NOT_PRECACHED.has(f) && !isLicense(f));
const missingFromList = expected.filter((f) => !listed.includes(f));
const missingOnDisk = listed.filter((f) => !files.includes(f));
if (missingFromList.length || missingOnDisk.length) {
  if (missingFromList.length) console.error('Not in the sw.js FILES list:', missingFromList.join(', '));
  if (missingOnDisk.length) console.error('In sw.js FILES but not on disk:', missingOnDisk.join(', '));
  process.exit(1);
}

if (process.argv.includes('--check')) {
  console.log(`sw.js pre-cache list OK (${listed.length} files)`);
  process.exit(0);
}

const hash = createHash('sha256');
for (const f of files) {
  if (f === 'sw.js') continue;
  hash.update(f).update('\0').update(readFileSync(join(ROOT, f)));
}
const version = hash.digest('hex').slice(0, 12);
writeFileSync(SW, swText.replace(/const VERSION = '[^']*';/, `const VERSION = '${version}';`));
console.log(`Stamped sw.js with version ${version} (${listed.length} files pre-cached)`);
