// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Self-checking tests for scripts/generate-third-party-licenses.mjs.
//
// The project has no test framework by convention, so this mirrors
// scripts/smoke-test.mjs: a plain Node script that asserts behavior and exits
// non-zero on any failure. Run manually:
//
//   node scripts/test-third-party-licenses.mjs
//
// Requires `npm install`: the generator embeds each vendored library's license
// text read from node_modules, so without the packages installed the render
// contains the NOT-FOUND guardrail instead and check 2 would fail. That is
// intentional -- a notices file that can only be regenerated with dependencies
// present is the same constraint the build has.
//
// It only writes to the OS temp dir; it never mutates repo files. It imports
// the generator's exported functions directly (importing does not trigger the
// generator's CLI, which is guarded to run only when invoked directly).
import { readFileSync, writeFileSync, mkdtempSync, copyFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
    VENDORED_LIBS,
    BEGIN_MARKER,
    END_MARKER,
    renderVendoredBlock,
    updateFile,
    stripMarkersInFile,
} from './generate-third-party-licenses.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const committed = path.join(here, '..', 'THIRD-PARTY-LICENSES');
const tmp = mkdtempSync(path.join(tmpdir(), 'tp-licenses-test-'));

let passed = 0;
const failures = [];
function check(name, cond) {
    if (cond) {
        passed++;
        console.log(`  ok    ${name}`);
    } else {
        failures.push(name);
        console.log(`  FAIL  ${name}`);
    }
}
const countMatches = (s, re) => (s.match(re) || []).length;

// 1. Render: one entry per vendored library, each with its license text.
const block = renderVendoredBlock();
check('every vendored library gets an entry', countMatches(block, /^\* /gm) === VENDORED_LIBS.length);
check("every entry reports its 'Vendored:' path", countMatches(block, /^ {2}Vendored:/gm) === VENDORED_LIBS.length);
check(
    'every entry embeds a license block',
    countMatches(block, /----- LICENSE \(/g) === VENDORED_LIBS.length
    && countMatches(block, /----- END LICENSE -----/g) === VENDORED_LIBS.length,
);
check(
    'lists Vue, Bootstrap and Font Awesome',
    block.includes('Vue @') && block.includes('Bootstrap @') && block.includes('Font Awesome'),
);
check('no license text is missing (run npm install if this fails)', !block.includes('LICENSE TEXT NOT FOUND'));
check('Font Awesome font/icon licenses are called out', block.includes('SIL OFL') && block.includes('CC BY'));
// No library is referenced over the network any more, so nothing in the notices
// should point at a CDN.
check('no CDN references in the notices', !/cdnjs|jsdelivr|unpkg/i.test(block));

// 2. Regression: the committed THIRD-PARTY-LICENSES matches generator output.
//    If this fails, run:
//    node scripts/generate-third-party-licenses.mjs --write THIRD-PARTY-LICENSES
const sync = path.join(tmp, 'sync');
copyFileSync(committed, sync);
updateFile(sync);
check(
    'committed THIRD-PARTY-LICENSES is in sync with the generator',
    readFileSync(sync, 'utf8') === readFileSync(committed, 'utf8'),
);

// 3. updateFile is idempotent and preserves the markers.
const idem = path.join(tmp, 'idem');
copyFileSync(committed, idem);
updateFile(idem);
const once = readFileSync(idem, 'utf8');
updateFile(idem);
check('updateFile is idempotent', readFileSync(idem, 'utf8') === once);
check('updateFile preserves both markers', once.includes(BEGIN_MARKER) && once.includes(END_MARKER));

// 4. Marker stripping.
const strip = path.join(tmp, 'strip');
copyFileSync(committed, strip);
stripMarkersInFile(strip);
const stripped = readFileSync(strip, 'utf8');
check('strip removes both markers', !stripped.includes(BEGIN_MARKER) && !stripped.includes(END_MARKER));
check('strip keeps the section content', stripped.includes('Vendored browser libraries'));
check('strip leaves no 3+ newline runs', !/\n{3,}/.test(stripped));

// 5. updateFile refuses a file without markers.
let threw = false;
try {
    const nomarks = path.join(tmp, 'nomarks');
    writeFileSync(nomarks, 'no markers here\n');
    updateFile(nomarks);
} catch {
    threw = true;
}
check('updateFile throws when markers are absent', threw);

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length > 0) {
    console.error(`Failing checks:\n  - ${failures.join('\n  - ')}`);
    process.exit(1);
}
