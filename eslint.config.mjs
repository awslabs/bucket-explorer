// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import js from '@eslint/js';
import globals from 'globals';

// One style for the browser app (**/*.js) and the Node tooling/tests (**/*.mjs).
const styleRules = {
    'indent': ['error', 4],

    'no-unused-vars': ['error', { 'argsIgnorePattern': '^_' }],
    'no-console': 'off',
    'no-plusplus': 'off',

    // The Airbnb rules worth keeping without the full config.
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
        // Generated or copied, never hand-edited: the vendored libraries, the
        // committed build, security-scan output.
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
        // Node ES modules. nodeBuiltin, not node: real ESM has no require,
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
        // Tests read the fake browser environment they install on globalThis.
        files: ['test/**/*.mjs'],
        languageOptions: {
            globals: {
                ...globals.nodeBuiltin,
                ...globals.browser,
            },
        },
    },
];
