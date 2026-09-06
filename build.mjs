// Bundles the AWS SDK v3 surface used by the explorer into a single browser
// script that exposes a global `AwsSdk` namespace, then assembles the
// runtime files (index.html, explorer.css, the Vue app under app/,
// callback.html, oidc-client.js, optional config.json, and
// vendor/aws-sdk-bundle.js) into a clean `dist/` directory ready for
// deployment to S3.
import { build } from 'esbuild';
import { access, copyFile, cp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { updateFile as updateThirdPartyNotices, stripMarkersInFile } from './scripts/generate-third-party-licenses.mjs';
import { OPTIONAL_LIBS } from './optional-libs.mjs';

// Deploy mode for the optional browser libraries. Default is CDN (Vue,
// Bootstrap and Font Awesome loaded from a CDN, as index.html ships). Pass
// `--bundle` to self-host them all into dist/, or `--bundle=vue,bootstrap` to
// select specific ones.
const bundleArg = process.argv.find((a) => a === '--bundle' || a.startsWith('--bundle='));
const knownKeys = new Set(OPTIONAL_LIBS.map((l) => l.key));
let bundleKeys = [];
if (bundleArg === '--bundle') {
    bundleKeys = [...knownKeys];
} else if (bundleArg) {
    bundleKeys = bundleArg.slice('--bundle='.length).split(',').map((s) => s.trim()).filter(Boolean);
}
for (const k of bundleKeys) {
    if (!knownKeys.has(k)) {
        throw new Error(`Unknown --bundle library "${k}"; known: ${[...knownKeys].join(', ')}`);
    }
}
const optionalLibs = OPTIONAL_LIBS.map((l) => ({ ...l, mode: bundleKeys.includes(l.key) ? 'bundle' : 'cdn' }));
const bundledLibs = optionalLibs.filter((l) => l.mode === 'bundle');

await mkdir('vendor', { recursive: true });

const bundlePath = 'vendor/aws-sdk-bundle.js';

await build({
    entryPoints: ['src/aws-sdk-entry.js'],
    bundle: true,
    format: 'iife',
    globalName: 'AwsSdk',
    target: ['es2020'],
    minify: true,
    sourcemap: false,
    legalComments: 'none',
    outfile: bundlePath,
    define: {
        'process.env.NODE_ENV': '"production"',
    },
    banner: {
        js: '/* AWS SDK for JavaScript v3 (S3, IAM, STS, lib-storage, s3-request-presigner) - bundled for browser. See package.json for versions. */',
    },
});

const { size } = await stat(bundlePath);
console.log(`Built ${bundlePath} (${(size / 1024).toFixed(1)} KB)`);

// Assemble the deployable artifact. Anything not in this list is build/dev
// tooling and is not needed at runtime.
await rm('dist', { recursive: true, force: true });
await mkdir('dist/vendor', { recursive: true });

const requiredFiles = [
    ['index.html', 'dist/index.html'],
    ['explorer.css', 'dist/explorer.css'],
    ['oidc-client.js', 'dist/oidc-client.js'],
    ['callback.html', 'dist/callback.html'],
    [bundlePath, 'dist/vendor/aws-sdk-bundle.js'],
    // Third-party notices ship next to the code they cover.
    ['THIRD-PARTY-LICENSES', 'dist/THIRD-PARTY-LICENSES'],
];

for (const [src, dest] of requiredFiles) {
    await copyFile(src, dest);
}

// When --bundle is used, vendor the selected optional libraries into dist/ and
// repoint index.html at the local copies. The default (CDN) needs none of this.
for (const lib of bundledLibs) {
    // Guard: the installed asset must match the version index.html / optional-libs
    // expect, so the served files and the notices stay consistent.
    const installed = JSON.parse(await readFile(`node_modules/${lib.npmPackage}/package.json`, 'utf8')).version;
    if (installed !== lib.version) {
        throw new Error(
            `${lib.npmPackage} is ${installed} in node_modules but optional-libs.mjs expects ` +
            `${lib.version}; install the matching version before a bundled build.`);
    }
    for (const asset of lib.assets) {
        const dest = `dist/${asset.to}`;
        await mkdir(path.dirname(dest), { recursive: true });
        if (asset.dir) {
            await cp(`node_modules/${asset.from}`, dest, { recursive: true });
        } else {
            await copyFile(`node_modules/${asset.from}`, dest);
        }
    }
}
if (bundledLibs.length > 0) {
    let html = await readFile('dist/index.html', 'utf8');
    for (const lib of bundledLibs) {
        for (const rule of lib.html) {
            if (!html.includes(rule.find)) {
                // Cosmetic rules (e.g. comment wording) are best-effort; only
                // functional references (import map, <link>) must be present.
                if (rule.optional) continue;
                throw new Error(`Cannot repoint ${lib.title}: expected reference not found in index.html.`);
            }
            html = html.replace(rule.find, rule.replace);
        }
    }
    await writeFile('dist/index.html', html);
    console.log(`Bundled optional libraries into dist/: ${bundledLibs.map((l) => l.key).join(', ')}.`);
} else {
    console.log('Optional libraries served from CDN (default).');
}

// Regenerate the optional-library notices in the shipped file so they match
// what THIS build distributes: CDN entries get an attribution line only,
// bundled entries embed their license text (read from node_modules) in
// Section 2.
updateThirdPartyNotices('dist/THIRD-PARTY-LICENSES', optionalLibs);
// The shipped notices don't need the generator's internal anchors; strip them
// so dist/THIRD-PARTY-LICENSES reads cleanly. The committed source keeps its
// markers so it can still be regenerated in place.
stripMarkersInFile('dist/THIRD-PARTY-LICENSES');

// The Vue app source (ES modules, no build step) is copied as-is.
await cp('app', 'dist/app', { recursive: true });

// config.json is optional; when present it enables the Sign-in-with-OIDC
// option. Deployers ship their own; we never commit one.
try {
    await access('config.json');
    await copyFile('config.json', 'dist/config.json');
    console.log('Included config.json (OIDC will be enabled).');
} catch {
    console.log('No config.json present (OIDC will be disabled in dist).');
}

console.log(`Wrote dist/ (${requiredFiles.length} files + app/): upload these to your S3 bucket.`);
