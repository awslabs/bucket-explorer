// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import js from '@eslint/js';
import globals from 'globals';

// Shared style rules, applied to both the browser app (**/*.js) and the
// Node-side tooling/tests (**/*.mjs) so the whole repo reads the same.
const styleRules = {
    // Carry over from .eslintrc
    'indent': ['error', 4],

    // Carry over from inline overrides in explorer.js
    'no-unused-vars': ['error', { 'argsIgnorePattern': '^_' }],
    'no-console': 'off',
    'no-plusplus': 'off',

    // Airbnb-style rules that are reasonable to keep without
    // pulling in the full airbnb config (which doesn't yet
    // ship a flat config). Add or remove as desired.
    'curly': ['error', 'multi-line'],
    'eqeqeq': ['error', 'always', { 'null': 'ignore' }],
    'no-var': 'error',
    'prefer-const': ['error', { 'destructuring': 'all' }],
    'no-throw-literal': 'error',
    'no-param-reassign': ['error', { 'props': false }],
    'no-shadow': 'error',
    'no-use-before-define': ['error', { 'functions': false, 'classes': true, 'variables': true }],
    'no-multi-spaces': 'error',
    'no-trailing-spaces': 'error',
    'semi': ['error', 'always'],
    'quotes': ['error', 'single', { 'avoidEscape': true, 'allowTemplateLiterals': true }],
    'comma-dangle': ['error', 'always-multiline'],
    'space-before-blocks': 'error',
    'keyword-spacing': 'error',
    'arrow-spacing': 'error',
    'no-multiple-empty-lines': ['error', { 'max': 1, 'maxEOF': 0 }],
};

export default [
    {
        // Generated, vendored or built output: never hand-edited, so never
        // linted. vendor/ is the esbuild SDK bundle, dist/ is the committed
        // build (a copy of the sources), .ash/ is security-scan output.
        ignores: ['vendor/', 'dist/', '.ash/'],
    },
    js.configs.recommended,
    {
        // The browser app + the classic scripts it loads (oidc-client.js).
        files: ['**/*.js'],
        languageOptions: {
            ecmaVersion: 2022,
            sourceType: 'module',
            globals: {
                ...globals.browser,
                AwsSdk: 'readonly',
                OidcClient: 'readonly',
            },
        },
        rules: styleRules,
    },
    {
        // Node-side ES modules: build.mjs, vendored-libs.mjs, scripts/, test/.
        // nodeBuiltin (not node) because these are real ESM -- no require,
        // __dirname or module.
        files: ['**/*.mjs'],
        languageOptions: {
            ecmaVersion: 2022,
            sourceType: 'module',
            globals: {
                ...globals.nodeBuiltin,
            },
        },
        rules: styleRules,
    },
    {
        // Tests reach into the fake browser environment they install on
        // globalThis, so the browser globals are legitimate reads here.
        files: ['test/**/*.mjs'],
        languageOptions: {
            globals: {
                ...globals.nodeBuiltin,
                ...globals.browser,
            },
        },
    },
];
