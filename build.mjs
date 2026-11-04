// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Bundles the AWS SDK v3 surface the app uses into one browser script (global
// `AwsSdk`), refreshes the vendored libraries in `vendor/` from node_modules,
// then assembles the runtime files into a clean `dist/`. There is no CDN mode,
// and `vendor/` is committed, so the repo's runtime files also deploy as-is.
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

// Refreshing vendor/ on every build keeps the committed assets, the
// package.json pins and the notices from drifting apart.
const vendoredPaths = [];
for (const lib of VENDORED_LIBS) {
    // The installed version must match vendored-libs.mjs.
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
            // Replace the tree, so dropped files do not linger in vendor/.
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

// The runtime files; everything else is build/dev tooling.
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

// Same relative paths, so index.html's references work in both trees.
for (const from of vendoredPaths) {
    const dest = path.join('dist', from);
    await mkdir(path.dirname(dest), { recursive: true });
    await cp(from, dest, { recursive: true });
}

// Regenerate the shipped notices so the license texts match what this build copied.
updateThirdPartyNotices('dist/THIRD-PARTY-LICENSES');
// The shipped copy loses the generator's markers; the committed source keeps
// them so it can be regenerated in place.
stripMarkersInFile('dist/THIRD-PARTY-LICENSES');

// The app is ES modules with no build step: copied as-is.
await cp('app', 'dist/app', { recursive: true });

// Optional and never committed: deployers ship their own.
try {
    await access('config.json');
    await copyFile('config.json', 'dist/config.json');
    console.log('Included config.json (OIDC will be enabled).');
} catch {
    console.log('No config.json present (OIDC will be disabled in dist).');
}

console.log(`Wrote dist/ (${requiredFiles.length} files + app/ + vendor/): upload these to your S3 bucket.`);
