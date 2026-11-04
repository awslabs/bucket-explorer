// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0
//
// Date helpers on the built-in Date and Intl.RelativeTimeFormat; no library.

const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });

// Relative text in the largest unit that fits ("3 days ago", not "72 hours
// ago"). Future dates read as "now", never "in 2 hours".
const UNITS = [
    ['year', 60 * 60 * 24 * 365],
    ['month', 60 * 60 * 24 * 30],
    ['week', 60 * 60 * 24 * 7],
    ['day', 60 * 60 * 24],
    ['hour', 60 * 60],
    ['minute', 60],
    ['second', 1],
];

export function fromNow(input) {
    if (!input) return '';
    const date = (input instanceof Date) ? input : new Date(input);
    if (Number.isNaN(date.getTime())) return '';

    const now = Date.now();
    // Clamp future timestamps to now.
    const ts = Math.min(date.getTime(), now);
    const diffSeconds = Math.round((ts - now) / 1000); // negative => past

    if (Math.abs(diffSeconds) < 1) return 'a few seconds ago';

    for (const [unit, secondsInUnit] of UNITS) {
        if (Math.abs(diffSeconds) >= secondsInUnit || unit === 'second') {
            const value = Math.round(diffSeconds / secondsInUnit);
            return rtf.format(value, unit);
        }
    }
    return '';
}

// Local timestamp format: 'YYYY-MM-DD HH:mm:ss'.
export function formatTimestamp(input) {
    if (!input) return '';
    const date = (input instanceof Date) ? input : new Date(input);
    if (Number.isNaN(date.getTime())) return '';

    const pad = (n) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
        + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}
