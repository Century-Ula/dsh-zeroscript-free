// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Directory entry point for `node --test tests/`.
 *
 * Node's test runner stopped expanding a directory argument: `node --test tests/`
 * resolves `tests/` as a single entry module, and CJS directory resolution then
 * looks for `index.js` here. Without this file the whole suite "fails" with
 * `Cannot find module …\tests` before a single test runs.
 *
 * So this file imports every `*.test.mjs` next to it. New test files are picked
 * up automatically — no registry to keep in sync. Running the suite as
 * `node --test "tests/*.test.mjs"` also works and bypasses this file entirely.
 */

import { readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Listed by name on purpose: the bridge channel is the one suite that opens real
// sockets, so it stays visible in this file rather than only in the scan below.
// ESM caches the module, so the scan importing it again does NOT double-register.
import './bridge.test.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

const suites = readdirSync(here)
  .filter((entry) => entry.endsWith('.test.mjs'))
  .sort();

if (suites.length === 0) {
  throw new Error(`no *.test.mjs suites found in ${here}`);
}

for (const suite of suites) {
  await import(pathToFileURL(path.join(here, suite)).href);
}
