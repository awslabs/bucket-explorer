// Single source of truth for the "optional" browser libraries -- the ones that
// can be loaded from a CDN (the default) or vendored / self-hosted into dist/.
//
// Shared by:
//   - build.mjs: when a library is bundled, copies its `assets` from
//     node_modules into dist/ and applies its `html` find/replace rules to
//     dist/index.html (repointing the CDN reference at the local copy).
//   - scripts/generate-third-party-licenses.mjs: renders the notices -- CDN
//     entries get an attribution line only; bundled entries embed the full
//     license text read from node_modules.
//
// `mode` is the default (all CDN, matching index.html as committed); build.mjs
// overrides it per build.
//
// Keep `version` in lockstep with the CDN URLs in index.html and the pinned
// devDependency in package.json. build.mjs asserts the installed node_modules
// version matches `version`, and fails if an `html.find` string is not present
// in index.html -- so most version drift is caught at build time.
//
// Asset entries: { from } is relative to node_modules/, { to } is relative to
// dist/. `dir: true` copies a directory tree (used for Font Awesome webfonts).

export const OPTIONAL_LIBS = [
    {
        key: "vue",
        title: "Vue",
        npmPackage: "vue",
        version: "3.5.13",
        licenseSummary: "MIT",
        copyright: "Copyright (c) 2013-present, Yuxi (Evan) You and Vue contributors",
        homepage: "https://github.com/vuejs/core",
        cdn: "import map -> https://cdnjs.cloudflare.com/ajax/libs/vue/3.5.13/vue.esm-browser.prod.js",
        bundledPath: "dist/vendor/vue.esm-browser.prod.js",
        mode: "cdn",
        assets: [
            { from: "vue/dist/vue.esm-browser.prod.js", to: "vendor/vue.esm-browser.prod.js" },
        ],
        // Repoint the import map at the local copy (import-map targets must be
        // a relative URL beginning with ./). The remaining rules only update the
        // CDN wording in index.html's comments; they are cosmetic and marked
        // `optional`, so build.mjs skips them (instead of failing) if the
        // comment wording ever changes.
        html: [
            {
                find: "https://cdnjs.cloudflare.com/ajax/libs/vue/3.5.13/vue.esm-browser.prod.js",
                replace: "./vendor/vue.esm-browser.prod.js",
            },
            {
                find: "Vue is loaded as an ES module from a CDN via the import map below",
                replace: "Vue is loaded as an ES module from vendor/ via the import map below",
                optional: true,
            },
            {
                find: "<!-- Vue 3 as an ES module from CDN; no build step. -->",
                replace: "<!-- Vue 3 as an ES module, vendored locally; no build step. -->",
                optional: true,
            },
        ],
    },
    {
        key: "bootstrap",
        title: "Bootstrap",
        npmPackage: "bootstrap",
        version: "5.3.3",
        licenseSummary: "MIT",
        copyright: "Copyright (c) 2011-2024 The Bootstrap Authors",
        homepage: "https://github.com/twbs/bootstrap",
        cdn: "<link> -> https://cdnjs.cloudflare.com/ajax/libs/bootstrap/5.3.3/css/bootstrap.min.css",
        bundledPath: "dist/vendor/bootstrap.min.css",
        mode: "cdn",
        assets: [
            { from: "bootstrap/dist/css/bootstrap.min.css", to: "vendor/bootstrap.min.css" },
        ],
        // Replace the whole <link> tag so the CDN SRI/crossorigin attributes are
        // dropped (they are meaningless -- and would break -- for a local file).
        html: [
            {
                find: "<link rel=\"stylesheet\" href=\"https://cdnjs.cloudflare.com/ajax/libs/bootstrap/5.3.3/css/bootstrap.min.css\" integrity=\"sha512-jnSuA4Ss2PkkikSOLtYs8BlYIeeIK1h99ty4YfvRPAlzr377vr3CXDb7sb7eEEBYjDtcYj+AjBH3FLv5uSJuXg==\" crossorigin=\"anonymous\" referrerpolicy=\"no-referrer\">",
                replace: "<link rel=\"stylesheet\" href=\"vendor/bootstrap.min.css\">",
            },
        ],
    },
    {
        key: "fontawesome",
        title: "Font Awesome Free",
        npmPackage: "@fortawesome/fontawesome-free",
        version: "6.7.2",
        // Split license: bundling redistributes all three parts.
        licenseSummary: "Icons: CC BY 4.0 | Fonts: SIL OFL 1.1 | Code: MIT",
        copyright: "Copyright (c) Fonticons, Inc.",
        homepage: "https://fontawesome.com/license/free",
        cdn: "<link> -> https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.7.2/css/all.min.css",
        bundledPath: "dist/vendor/fontawesome/ (CSS + webfonts)",
        // Self-hosting the webfonts distributes OFL-1.1 fonts (Reserved Font
        // Name applies) and CC-BY-4.0 icons (attribution required) on top of the
        // MIT code -- more than a plain MIT dependency.
        note: "Bundling ships the CC BY 4.0 icons and SIL OFL 1.1 webfonts, not just MIT code.",
        mode: "cdn",
        // all.min.css references fonts via ../webfonts/, so css/ and webfonts/
        // must land as siblings under dist/vendor/fontawesome/.
        assets: [
            { from: "@fortawesome/fontawesome-free/css/all.min.css", to: "vendor/fontawesome/css/all.min.css" },
            { from: "@fortawesome/fontawesome-free/webfonts", to: "vendor/fontawesome/webfonts", dir: true },
        ],
        html: [
            {
                find: "<link rel=\"stylesheet\" href=\"https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.7.2/css/all.min.css\" integrity=\"sha512-Evv84Mr4kqVGRNSgIGL/F/aIDqQb7xQ2vcrdIwxfjThSH8CSR7PBEakCr51Ck+w+/U6swU2Im1vVX0SVk9ABhg==\" crossorigin=\"anonymous\" referrerpolicy=\"no-referrer\">",
                replace: "<link rel=\"stylesheet\" href=\"vendor/fontawesome/css/all.min.css\">",
            },
        ],
    },
];
