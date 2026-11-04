// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Light / dark theme. Bootstrap 5.3 and explorer.css both key off the
// `data-bs-theme` attribute on <html>, so switching is one attribute write.
// Light is the default. The choice lives in localStorage (it should outlive
// sign-out and the tab). Only the two known values are ever applied, so a
// tampered entry cannot inject an attribute value. Every function tolerates a
// missing document or localStorage, so the module runs under Node.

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
    // The access itself can throw (storage disabled).
    try {
        return globalThis.localStorage ?? null;
    } catch {
        return null;
    }
}

// The stored theme, or null when absent or not one of THEMES.
export function readStoredTheme() {
    try {
        const stored = storage()?.getItem(STORAGE_KEY);
        return THEMES.includes(stored) ? stored : null;
    } catch {
        return null;
    }
}

// Write the attribute without persisting; returns the theme applied.
export function applyTheme(theme) {
    const applied = normalize(theme);
    root()?.setAttribute(ATTR, applied);
    return applied;
}

// The theme on <html>, or the default.
export function currentTheme() {
    return normalize(root()?.getAttribute?.(ATTR));
}

// Call once before the app mounts, so the first paint is already themed.
export function initTheme() {
    return applyTheme(readStoredTheme() ?? DEFAULT_THEME);
}

// Apply and remember. A storage failure still applies the theme for this page.
export function setTheme(theme) {
    const applied = applyTheme(theme);
    try {
        storage()?.setItem(STORAGE_KEY, applied);
    } catch {
        // Storage unavailable or full.
    }
    return applied;
}

export function toggleTheme() {
    return setTheme(currentTheme() === 'dark' ? 'light' : 'dark');
}
