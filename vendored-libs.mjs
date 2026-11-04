// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// The browser libraries vendored into `vendor/` (and `dist/vendor/`). There is
// no CDN mode, so they are REDISTRIBUTED and their license texts travel with
// the code (THIRD-PARTY-LICENSES). Used by build.mjs (copies `assets` from
// node_modules, asserts the installed version matches `version`) and by
// scripts/generate-third-party-licenses.mjs (one notice per entry). Keep
// `version` in step with the pinned devDependency in package.json.
//
// Assets: `from` is relative to node_modules/, `to` to the repo root (mirrored
// under dist/). `dir: true` copies a tree; `include` narrows it.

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
        // CSS only; the modals are driven by Vue, not Bootstrap's JS.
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
        note: 'Ships the CC BY 4.0 icons and SIL OFL 1.1 webfonts, not just MIT code.',
        // all.min.css references ../webfonts/, so css/ and webfonts/ must be
        // siblings. Only .woff2 is vendored (~300 KB instead of ~1 MB): every
        // browser that runs this app supports it, and the .ttf fallbacks the
        // CSS lists are never requested.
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
