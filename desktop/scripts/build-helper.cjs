'use strict';
// Builds native/yodrives into desktop/bin/yodrives.exe (needs Go). The Windows app uses it to list drives without PowerShell.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const out = path.join(__dirname, '..', 'bin', 'yodrives.exe');
fs.mkdirSync(path.dirname(out), { recursive: true });
execFileSync('go', ['build', '-trimpath', '-ldflags=-s -w', '-o', out, '.'], { cwd: path.join(__dirname, '..', '..', 'native', 'yodrives'), stdio: 'inherit', env: { ...process.env, GOOS: 'windows', GOARCH: 'amd64', CGO_ENABLED: '0' } });
console.log('built ' + out);
