// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Light / dark theme.
//
// Bootstrap 5.3 restyles every component from the `data-bs-theme` attribute
// on <html>, and explorer.css keys its own colour variables off the same
// attribute, so switching themes is a single attribute write. Light is the
// default. The choice is remembered in localStorage (not sessionStorage: it
// should outlive sign-out and the tab) under STORAGE_KEY. Only the two known
// values are ever applied; anything else found in storage is ignored, so a
// stale or hand-edited entry cannot inject an attribute value.
//
// Every function tolerates a missing `document` or `localStorage` so the
// module can be imported (and tested) outside a browser.

export const THEMES = Object.freeze(['light', 'dark']);
export const DEFAULT_THEME = 'light';
export const STORAGE_KEY = 'bucket-explorer-theme';
const ATTR = 'data-bs-theme';

function normalize(theme) {
    return THEMES.includes(theme) ? theme : DEFAULT_THEME;
}

function root() {
    return globalThis.document?.documentElement ?? null;
}

function storage() {
    // Accessing localStorage can itself throw (e.g. storage disabled).
    try {
        return globalThis.localStorage ?? null;
    } catch {
        return null;
    }
}

// The theme saved by a previous visit, or null when there is none / it is
// not one of THEMES.
export function readStoredTheme() {
    try {
        const stored = storage()?.getItem(STORAGE_KEY);
        return THEMES.includes(stored) ? stored : null;
    } catch {
        return null;
    }
}

// Write the attribute without persisting. Unknown values fall back to the
// default. Returns the theme actually applied.
export function applyTheme(theme) {
    const applied = normalize(theme);
    root()?.setAttribute(ATTR, applied);
    return applied;
}

// The theme currently on <html>, or the default when none is set.
export function currentTheme() {
    return normalize(root()?.getAttribute?.(ATTR));
}

// Apply the stored theme (or the default) -- call once at startup, before
// the app mounts, so the first paint is already in the right theme.
export function initTheme() {
    return applyTheme(readStoredTheme() ?? DEFAULT_THEME);
}

// Apply and remember a theme. A storage failure is not an error: the theme
// still applies for this page, it just will not be remembered.
export function setTheme(theme) {
    const applied = applyTheme(theme);
    try {
        storage()?.setItem(STORAGE_KEY, applied);
    } catch {
        // Storage unavailable or full -- ignore.
    }
    return applied;
}

export function toggleTheme() {
    return setTheme(currentTheme() === 'dark' ? 'light' : 'dark');
}
