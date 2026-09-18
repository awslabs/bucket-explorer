// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Guards the "no third-party runtime origin" property that vendoring exists to
// provide: the explorer must load every asset from its own origin, so it works
// with no external network access and needs no third-party origin allowed by a
// CSP or egress proxy.
//
// This is a text check on the shipped HTML rather than a behavioral test,
// because the failure mode being guarded is a copy/paste CDN <link> or import
// map entry sneaking back in -- which no runtime test would notice.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const HTML_FILES = ['index.html', 'callback.html'];

// Absolute URLs in href/src attributes and in import-map targets. Deliberately
// not matching URLs inside comments or documentation prose.
const EXTERNAL_REF = /(?:href|src)\s*=\s*["']https?:\/\/|["']https?:\/\/[^"']+\.(?:js|css|woff2?|ttf)["']/gi;

for (const file of HTML_FILES) {
    test(`${file} references no external origins`, () => {
        const html = readFileSync(path.join(root, file), 'utf8');
        assert.deepEqual(html.match(EXTERNAL_REF) ?? [], []);
    });

    test(`${file} names no known CDN host`, () => {
        const html = readFileSync(path.join(root, file), 'utf8');
        assert.ok(
            !/cdnjs\.cloudflare\.com|cdn\.jsdelivr\.net|unpkg\.com|stackpath|maxcdn/i.test(html),
            `${file} must not reference a CDN; vendor the asset into vendor/ instead`,
        );
    });
}

test('index.html points Vue, Bootstrap and Font Awesome at vendor/', () => {
    const html = readFileSync(path.join(root, 'index.html'), 'utf8');
    for (const ref of [
        './vendor/vue.esm-browser.prod.js',
        'vendor/bootstrap.min.css',
        'vendor/fontawesome/css/all.min.css',
        'vendor/aws-sdk-bundle.js',
    ]) {
        assert.ok(html.includes(ref), `index.html should reference ${ref}`);
    }
});
