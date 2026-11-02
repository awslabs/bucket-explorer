// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Single source of truth for the third-party browser libraries that are
// vendored (self-hosted) into `vendor/` and shipped in `dist/vendor/`.
//
// There is no CDN mode: every runtime asset is served from the same origin as
// the app, so the explorer works with no external network access and needs no
// third-party origin allowed by a CSP or egress proxy. Consequently all of
// these libraries are REDISTRIBUTED, and their full license texts travel with
// the code (see THIRD-PARTY-LICENSES).
//
// Shared by:
//   - build.mjs: copies each `assets` entry from node_modules into `vendor/`
//     (the committed copies) and mirrors it into `dist/vendor/`.
//   - scripts/generate-third-party-licenses.mjs: renders one notice per library
//     with its license text read from node_modules.
//
// Keep `version` in lockstep with the pinned devDependency in package.json.
// build.mjs asserts the installed node_modules version matches `version` and
// fails the build otherwise, so the committed assets, the notices and the
// lockfile cannot silently drift apart.
//
// Asset entries: `from` is relative to node_modules/, `to` is relative to the
// repository root (and mirrored at the same path under dist/). `dir: true`
// copies a directory tree; `include` narrows it to matching files.

export const VENDORED_LIBS = [
    {
        key: 'vue',
        title: 'Vue',
        npmPackage: 'vue',
        version: '3.5.44',
        licenseSummary: 'MIT',
        copyright: 'Copyright (c) 2013-present, Yuxi (Evan) You and Vue contributors',
        homepage: 'https://github.com/vuejs/core',
        // How index.html reaches it, for the notices.
        loadedVia: 'import map -> ./vendor/vue.esm-browser.prod.js',
        assets: [
            { from: 'vue/dist/vue.esm-browser.prod.js', to: 'vendor/vue.esm-browser.prod.js' },
        ],
    },
    {
        key: 'bootstrap',
        title: 'Bootstrap',
        npmPackage: 'bootstrap',
        version: '5.3.3',
        licenseSummary: 'MIT',
        copyright: 'Copyright (c) 2011-2024 The Bootstrap Authors',
        homepage: 'https://github.com/twbs/bootstrap',
        loadedVia: '<link> -> vendor/bootstrap.min.css',
        // Only the CSS is used; Bootstrap's JS bundle is not part of the app
        // (the modals are driven by Vue).
        assets: [
            { from: 'bootstrap/dist/css/bootstrap.min.css', to: 'vendor/bootstrap.min.css' },
        ],
    },
    {
        key: 'fontawesome',
        title: 'Font Awesome Free',
        npmPackage: '@fortawesome/fontawesome-free',
        version: '6.7.2',
        // Split license: self-hosting redistributes all three parts.
        licenseSummary: 'Icons: CC BY 4.0 | Fonts: SIL OFL 1.1 | Code: MIT',
        copyright: 'Copyright (c) Fonticons, Inc.',
        homepage: 'https://fontawesome.com/license/free',
        loadedVia: '<link> -> vendor/fontawesome/css/all.min.css',
        // Self-hosting the webfonts distributes OFL-1.1 fonts (Reserved Font
        // Name applies) and CC-BY-4.0 icons (attribution required) on top of
        // the MIT code -- more than a plain MIT dependency.
        note: 'Ships the CC BY 4.0 icons and SIL OFL 1.1 webfonts, not just MIT code.',
        // all.min.css references fonts via ../webfonts/, so css/ and webfonts/
        // must land as siblings under vendor/fontawesome/.
        //
        // Only .woff2 is vendored: it cuts the webfonts from ~1 MB to ~300 KB,
        // and every browser that can run this app (ES modules + import maps)
        // supports woff2. Each @font-face in all.min.css lists woff2 first and
        // .ttf as a fallback, so the .ttf URLs are simply never requested.
        assets: [
            { from: '@fortawesome/fontawesome-free/css/all.min.css', to: 'vendor/fontawesome/css/all.min.css' },
            {
                from: '@fortawesome/fontawesome-free/webfonts',
                to: 'vendor/fontawesome/webfonts',
                dir: true,
                include: /\.woff2$/,
            },
        ],
    },
];
