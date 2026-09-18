// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Bundles the AWS SDK v3 surface used by the explorer into a single browser
// script that exposes a global `AwsSdk` namespace, refreshes the vendored
// browser libraries (Vue, Bootstrap, Font Awesome) in `vendor/` from
// node_modules, then assembles the runtime files (index.html, explorer.css, the
// Vue app under app/, callback.html, oidc-client.js, optional config.json, and
// everything under vendor/) into a clean `dist/` directory ready for deployment
// to S3.
//
// Every runtime asset is served from the app's own origin: there is no CDN
// mode. `vendor/` is committed, so the repository's runtime files can also be
// deployed as-is without running this build at all.
import { build } from 'esbuild';
import { access, copyFile, cp, mkdir, readFile, rm, stat } from 'node:fs/promises';
import { lstatSync } from 'node:fs';
import path from 'node:path';
import { updateFile as updateThirdPartyNotices, stripMarkersInFile } from './scripts/generate-third-party-licenses.mjs';
import { VENDORED_LIBS } from './vendored-libs.mjs';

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

// Refresh the committed vendor/ copies of the browser libraries from
// node_modules. Doing it on every build is what keeps the committed assets, the
// package.json pins and the license notices from drifting apart.
const vendoredPaths = [];
for (const lib of VENDORED_LIBS) {
    // Guard: the installed asset must match the version vendored-libs.mjs
    // declares, so the served files and the notices stay consistent.
    const installed = JSON.parse(await readFile(`node_modules/${lib.npmPackage}/package.json`, 'utf8')).version;
    if (installed !== lib.version) {
        throw new Error(
            `${lib.npmPackage} is ${installed} in node_modules but vendored-libs.mjs expects ` +
            `${lib.version}; install the matching version before building.`);
    }
    for (const asset of lib.assets) {
        const src = `node_modules/${asset.from}`;
        await mkdir(path.dirname(asset.to), { recursive: true });
        if (asset.dir) {
            // Replace the tree so files dropped from `include` (or removed
            // upstream) don't linger in the committed vendor/ directory.
            await rm(asset.to, { recursive: true, force: true });
            await cp(src, asset.to, {
                recursive: true,
                filter: asset.include
                    ? (from) => lstatSync(from).isDirectory() || asset.include.test(from)
                    : undefined,
            });
        } else {
            await copyFile(src, asset.to);
        }
        vendoredPaths.push(asset.to);
    }
}
console.log(`Refreshed vendored libraries in vendor/: ${VENDORED_LIBS.map((l) => l.key).join(', ')}.`);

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

// Mirror the vendored libraries into dist/ at the same relative paths, so the
// references in index.html work in both the repository and the built output.
for (const from of vendoredPaths) {
    const dest = path.join('dist', from);
    await mkdir(path.dirname(dest), { recursive: true });
    await cp(from, dest, { recursive: true });
}

// Regenerate the vendored-library notices in the shipped file so the embedded
// license texts match the versions this build actually copied out of
// node_modules.
updateThirdPartyNotices('dist/THIRD-PARTY-LICENSES');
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

console.log(`Wrote dist/ (${requiredFiles.length} files + app/ + vendor/): upload these to your S3 bucket.`);
