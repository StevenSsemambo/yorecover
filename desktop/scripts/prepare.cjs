'use strict';
// Copies the web app (../public) into ./www so it ships inside the desktop app.
const fs = require('node:fs');
const path = require('node:path');

const from = path.join(__dirname, '..', '..', 'public');
const to = path.join(__dirname, '..', 'www');
fs.rmSync(to, { recursive: true, force: true });
fs.cpSync(from, to, {
  recursive: true,
  filter: (src) => !['_headers', 'sw.js'].includes(path.basename(src)),
});
console.log('Copied the web app into desktop/www');
