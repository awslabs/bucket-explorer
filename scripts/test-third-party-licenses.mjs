// Self-checking tests for scripts/generate-third-party-licenses.mjs.
//
// The project has no test framework by convention, so this mirrors
// scripts/smoke-test.mjs: a plain Node script that asserts behavior and exits
// non-zero on any failure. Run manually:
//
//   node scripts/test-third-party-licenses.mjs
//
// It only writes to the OS temp dir; it never mutates repo files. It imports
// the generator's exported functions directly (importing does not trigger the
// generator's CLI, which is guarded to run only when invoked directly).
import { readFileSync, writeFileSync, mkdtempSync, copyFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import path from "node:path";
import {
    OPTIONAL_LIBS,
    BEGIN_MARKER,
    END_MARKER,
    renderOptionalBlock,
    updateFile,
    stripMarkersInFile,
} from "./generate-third-party-licenses.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const committed = path.join(here, "..", "THIRD-PARTY-LICENSES");
const tmp = mkdtempSync(path.join(tmpdir(), "tp-licenses-test-"));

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
const withModes = (bundleKeys) =>
    OPTIONAL_LIBS.map((l) => ({ ...l, mode: bundleKeys.includes(l.key) ? "bundle" : "cdn" }));
const countMatches = (s, re) => (s.match(re) || []).length;

// 1. Default (all CDN) render.
const cdn = renderOptionalBlock(OPTIONAL_LIBS);
check("cdn: Section 2 reports none bundled", cdn.includes("No optional libraries are bundled"));
check("cdn: three CDN 'Loaded:' entries", countMatches(cdn, /^ {2}Loaded:/gm) === 3);
check(
    "cdn: lists Vue, Bootstrap and Font Awesome",
    cdn.includes("Vue @") && cdn.includes("Bootstrap @") && cdn.includes("Font Awesome"),
);
check("cdn: no bundled entries", countMatches(cdn, /^ {2}Bundled:/gm) === 0);

// 2. All-bundled render (works whether or not the packages are installed:
//    each bundled lib gets a license block, either the real text or the
//    NOT-FOUND guardrail).
const bundled = renderOptionalBlock(withModes(["vue", "bootstrap", "fontawesome"]));
check("bundle: three 'Bundled:' entries", countMatches(bundled, /^ {2}Bundled:/gm) === 3);
check("bundle: three embedded license blocks", countMatches(bundled, /----- LICENSE \(/g) === 3);
check("bundle: Section 3 reports none", bundled.includes("No optional libraries are served from CDN"));

// 3. Regression: the committed THIRD-PARTY-LICENSES matches generator output
//    for the default config. If this fails, run:
//    node scripts/generate-third-party-licenses.mjs --write THIRD-PARTY-LICENSES
const sync = path.join(tmp, "sync");
copyFileSync(committed, sync);
updateFile(sync, OPTIONAL_LIBS);
check(
    "committed THIRD-PARTY-LICENSES is in sync with the generator",
    readFileSync(sync, "utf8") === readFileSync(committed, "utf8"),
);

// 4. updateFile is idempotent and preserves the markers.
const idem = path.join(tmp, "idem");
copyFileSync(committed, idem);
updateFile(idem, OPTIONAL_LIBS);
const once = readFileSync(idem, "utf8");
updateFile(idem, OPTIONAL_LIBS);
check("updateFile is idempotent", readFileSync(idem, "utf8") === once);
check("updateFile preserves both markers", once.includes(BEGIN_MARKER) && once.includes(END_MARKER));

// 5. Marker stripping.
const strip = path.join(tmp, "strip");
copyFileSync(committed, strip);
stripMarkersInFile(strip);
const stripped = readFileSync(strip, "utf8");
check("strip removes both markers", !stripped.includes(BEGIN_MARKER) && !stripped.includes(END_MARKER));
check("strip keeps the section content", stripped.includes("served from CDN"));
check("strip leaves no 3+ newline runs", !/\n{3,}/.test(stripped));

// 6. updateFile refuses a file without markers.
let threw = false;
try {
    const nomarks = path.join(tmp, "nomarks");
    writeFileSync(nomarks, "no markers here\n");
    updateFile(nomarks, OPTIONAL_LIBS);
} catch {
    threw = true;
}
check("updateFile throws when markers are absent", threw);

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length > 0) {
    console.error(`Failing checks:\n  - ${failures.join("\n  - ")}`);
    process.exit(1);
}
