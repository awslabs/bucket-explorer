// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Light/dark theme (app/theme.js).
//
// The module writes `data-bs-theme` on <html> and remembers the choice in
// localStorage. These tests pin down: light is the default; only the two
// known values are ever applied (a stale or tampered storage entry falls back
// to light rather than landing in the attribute); a broken localStorage
// neither throws nor stops the theme applying; and the module survives
// having no document at all.
//
// No Vue and no fake browser env: a two-line stand-in for documentElement
// and a Map-backed localStorage are enough, installed on globalThis per test.

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

const theme = await import(new URL('../app/theme.js', import.meta.url));
const {
    THEMES, DEFAULT_THEME, STORAGE_KEY,
    readStoredTheme, applyTheme, currentTheme, initTheme, setTheme, toggleTheme,
} = theme;

function fakeStorage(seed = {}) {
    const map = new Map(Object.entries(seed));
    return {
        getItem: (k) => (map.has(k) ? map.get(k) : null),
        setItem: (k, v) => { map.set(k, String(v)); },
        removeItem: (k) => { map.delete(k); },
        __map: map,
    };
}

function fakeDocument() {
    const attrs = new Map();
    return {
        documentElement: {
            setAttribute: (k, v) => { attrs.set(k, String(v)); },
            getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
        },
        __attrs: attrs,
    };
}

const saved = {};
beforeEach(() => {
    saved.document = globalThis.document;
    saved.localStorage = globalThis.localStorage;
    globalThis.document = fakeDocument();
    globalThis.localStorage = fakeStorage();
});
afterEach(() => {
    globalThis.document = saved.document;
    globalThis.localStorage = saved.localStorage;
});

test('constants: two themes, light is the default', () => {
    assert.deepEqual([...THEMES], ['light', 'dark']);
    assert.equal(DEFAULT_THEME, 'light');
    assert.equal(STORAGE_KEY, 'bucket-explorer-theme');
});

test('initTheme applies light when nothing is stored', () => {
    assert.equal(initTheme(), 'light');
    assert.equal(globalThis.document.__attrs.get('data-bs-theme'), 'light');
    assert.equal(globalThis.localStorage.__map.size, 0, 'init does not write storage');
});

test('initTheme applies a stored dark preference', () => {
    globalThis.localStorage = fakeStorage({ [STORAGE_KEY]: 'dark' });
    assert.equal(initTheme(), 'dark');
    assert.equal(currentTheme(), 'dark');
});

test('an unknown stored value is ignored and never reaches the attribute', () => {
    globalThis.localStorage = fakeStorage({ [STORAGE_KEY]: 'solarized" onload="x' });
    assert.equal(readStoredTheme(), null);
    assert.equal(initTheme(), 'light');
    assert.equal(globalThis.document.__attrs.get('data-bs-theme'), 'light');
});

test('applyTheme normalizes anything outside THEMES to the default', () => {
    assert.equal(applyTheme('dark'), 'dark');
    assert.equal(applyTheme('blue'), 'light');
    assert.equal(applyTheme(undefined), 'light');
    assert.equal(applyTheme(null), 'light');
    assert.equal(globalThis.document.__attrs.get('data-bs-theme'), 'light');
});

test('setTheme applies and persists; toggleTheme flips', () => {
    assert.equal(setTheme('dark'), 'dark');
    assert.equal(globalThis.localStorage.getItem(STORAGE_KEY), 'dark');
    assert.equal(currentTheme(), 'dark');

    assert.equal(toggleTheme(), 'light');
    assert.equal(globalThis.localStorage.getItem(STORAGE_KEY), 'light');
    assert.equal(currentTheme(), 'light');

    assert.equal(toggleTheme(), 'dark');
    assert.equal(currentTheme(), 'dark');
});

test('a throwing localStorage does not stop the theme from applying', () => {
    globalThis.localStorage = {
        getItem() { throw new Error('storage disabled'); },
        setItem() { throw new Error('storage disabled'); },
    };
    assert.equal(readStoredTheme(), null);
    assert.equal(initTheme(), 'light');
    assert.equal(setTheme('dark'), 'dark', 'applied even though it could not be saved');
    assert.equal(currentTheme(), 'dark');
});

test('works with no document and no localStorage (non-browser import)', () => {
    delete globalThis.document;
    delete globalThis.localStorage;
    assert.equal(currentTheme(), 'light');
    assert.equal(initTheme(), 'light');
    assert.equal(setTheme('dark'), 'dark');
    // Nothing to read back, so "current" is always the default and a toggle
    // always lands on dark.
    assert.equal(currentTheme(), 'light');
    assert.equal(toggleTheme(), 'dark');
});
